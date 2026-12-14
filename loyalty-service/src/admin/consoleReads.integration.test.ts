/**
 * Management Console read model against real Postgres (throwaway DB with all
 * migrations applied). Runs only when CONSOLE_TEST_DATABASE_URL points at a DEDICATED throwaway database (it truncates).
 * Proves: legacy / V4 / pending / voucher buckets are separate and nothing is
 * counted twice; expired lots and failed redemptions are excluded.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { PgConsoleReadSource, V4_RULE } from "./consoleReads.js";

const URL = process.env.CONSOLE_TEST_DATABASE_URL;
const d = URL ? describe : describe.skip;

d("PgConsoleReadSource (synthetic data)", () => {
  const pool = new pg.Pool({ connectionString: URL });
  const reads = new PgConsoleReadSource(pool);
  const A = "aaaaaaaa-0000-4000-8000-00000000000a", B = "bbbbbbbb-0000-4000-8000-00000000000b";
  const q = (sql: string, p: unknown[] = []) => pool.query(sql, p);

  beforeAll(async () => {
    await q(`TRUNCATE customers, staff_members, admin_audit_log RESTART IDENTITY CASCADE`);
    await q(`INSERT INTO customers (id, shopify_customer_id, email, tier, enrolled_at) VALUES ($1, 9000001, 'synthetic.a@example.test', 'silver', now()), ($2, 9000002, 'synthetic.b@example.test', 'bronze', now() - interval '90 days')`, [A, B]);
    const lot = async (cid: string, pts: number, remaining: number, exp: string | null, rule: string | null) => {
      const le = await q(`INSERT INTO ledger_entries (customer_id, entry_type, points, reason) VALUES ($1, 'adjust', $2, 'synthetic') RETURNING id`, [cid, pts]);
      await q(`INSERT INTO point_lots (customer_id, ledger_entry_id, original_points, remaining_points, earned_at, expires_at, rule_version) VALUES ($1, $2, $3, $4, now(), $5, $6)`, [cid, le.rows[0].id, pts, remaining, exp, rule]);
    };
    await lot(A, 300, 250, "2099-01-01", null);            // legacy live: 250
    await lot(A, 100, 100, new Date(Date.now() - 864e5).toISOString(), null); // legacy EXPIRED: excluded
    await lot(B, 80, 80, new Date(Date.now() + 10 * 864e5).toISOString(), null); // legacy live, expiring ≤30d: 80
    await lot(A, 150, 150, "2999-01-01", V4_RULE);         // V4 live: 150
    // Issued vouchers: points already debited (not in any lot) → counted once in £.
    await q(`INSERT INTO redemptions (customer_id, reward_id, points_spent, value_gbp, status, idempotency_key) VALUES
      ($1, 'reward_5', 100, 5.00, 'issued', 'k1'), ($1, 'v4_reward_10', 200, 10.00, 'issued', 'k2'), ($2, 'reward_15', 250, 15.00, 'failed', 'k3')`, [A, B]);
    await q(`INSERT INTO v4_orders (shopify_order_id, customer_id, tier, basket, original_paid, net_pence, first_order, target_points, credited_points, status, paid_at)
      VALUES (777001, $1, 'Silver', '[]', '{}', 4500, false, 40, 0, 'pending', now()), (777002, $1, 'Silver', '[]', '{}', 4500, false, 40, 40, 'matured', now())`, [A]);
    await q(`INSERT INTO staff_members (auth_user_id, email, display_name, role, created_by) VALUES ('11111111-1111-4111-8111-111111111111', 'owner@example.test', 'Owner', 'owner', 'test')`);
    const s = await q(`SELECT id FROM staff_members`);
    await q(`INSERT INTO admin_audit_log (admin_user_id, operation_type, affected_customer_id, detail) VALUES ($1, 'adjustment', $2, '{"points":5}')`, [`staff:${s.rows[0].id}`, A]);
  });
  afterAll(async () => { await pool.end(); });

  it("separates legacy, V4, pending and vouchers without double counting", async () => {
    const L = await reads.liabilities();
    expect(L.legacy).toMatchObject({ points: 330, customers: 2, redeemableCustomers: 1, expiringIn30Days: 80 });
    expect(L.legacy.valueGBP).toEqual({ low: 16.5, high: 24.75 });          // 330 × 5p / 7.5p
    expect(L.v4).toMatchObject({ points: 150, customers: 1, valueGBP: 7.5 });  // 150 × 5p
    expect(L.v4Pending).toMatchObject({ points: 40, orders: 1, potentialGBP: 2 }); // matured order not pending
    expect(L.vouchersIssued).toEqual({ legacy: { count: 1, valueGBP: 5 }, v4: { count: 1, valueGBP: 10 } }); // failed excluded
    expect(L.totals.currentLiabilityGBP).toEqual({ low: 39, high: 47.25 });  // 16.5/24.75 + 7.5 + 15 — pending NOT included
    expect(L.totals.potentialAdditionalGBP).toBe(2);
  });

  it("customer detail, search, overview and audit (with staff display name)", async () => {
    const c = await reads.customer(A);
    expect(c?.points).toEqual({ legacyAvailable: 250, v4Available: 150, v4Pending: 40, legacyExpiringIn30Days: 0 });
    expect(c?.v4Circle).toBe("Silver");
    expect(c?.redemptions.map((r) => r.scheme).sort()).toEqual(["legacy", "v4"]);
    expect((await reads.searchCustomers("synthetic.b", 10)).map((x) => x.email)).toEqual(["synthetic.b@example.test"]);
    expect((await reads.searchCustomers("9000001", 10))[0]?.legacyPoints).toBe(250);
    const o = await reads.overview();
    expect(o.members.total).toBe(2);
    expect(o.tiers.map((t) => t.v4Circle).sort()).toEqual(["Bronze", "Silver"]);
    const a = await reads.audit({ limit: 10 });
    expect(a[0]).toMatchObject({ type: "adjustment", actorName: "Owner", customerId: A });
    expect(await reads.customer("not-a-uuid")).toBeNull();
  });
});
