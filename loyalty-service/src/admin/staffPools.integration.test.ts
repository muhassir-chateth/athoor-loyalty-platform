/**
 * Staff-issued points under V4 (owner decision 15 Dec 2026) and pool-correct reconciliation, on Postgres.
 *  - new manual points follow V4 (V4 lot, never expires);
 *  - corrections to an earlier-programme balance stay in the legacy pool and never expire;
 *  - debits consume only their own pool; reconciliation reproduces the live lot state exactly,
 *    including reward checkouts that were cancelled and returned their points.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { applyAdjustment, grantManualCredit, LegacyCorrectionError } from "./adjustments.js";
import { LedgerRepository, type Queryable } from "../ledger/repository.js";
import { PgAuditTrailRecorder } from "./auditTrail.js";
import { consumeLotsFifo } from "../ledger/balance.js";
import { reconstructLotRemainders } from "../reconciliation/reconcile.js";

const url = process.env.V4_TEST_DATABASE_URL;
const d = url ? describe : describe.skip;
const ADMIN = { adminUserId: "staff:pools-test", role: "manager" } as any;
const V4 = "GB-privilege-4.0";

d("staff points pools (Postgres)", () => {
  let pool: pg.Pool;
  const tx = async <T>(work: (q: Queryable) => Promise<T>): Promise<T> => {
    const c = await pool.connect();
    try { await c.query("BEGIN"); const r = await work(c); await c.query("COMMIT"); return r; }
    catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
  };
  const deps = (v4Active: boolean) => ({ repo: new LedgerRepository(pool), audit: new PgAuditTrailRecorder(pool), transactor: tx, v4Active });
  const customer = async () => (await pool.query(`INSERT INTO customers (shopify_customer_id, email, enrolled_at) VALUES ($1, $2, now()) RETURNING id::text`, [String(960000000000000 + Math.floor(Math.random() * 1e9)), `pools-${randomUUID().slice(0, 8)}@example.test`])).rows[0].id as string;
  const lots = async (id: string) => (await pool.query("SELECT original_points::int o, remaining_points::int r, rule_version v, expires_at e FROM point_lots WHERE customer_id = $1 ORDER BY earned_at, ctid", [id])).rows;
  const sum = (rows: any[], v4: boolean) => rows.filter((l) => (l.v !== null) === v4).reduce((a, l) => a + l.r, 0);
  const legacySeed = async (id: string, pts: number) => { // an earlier-programme lot, as migrated/frozen
    const e = await pool.query(`INSERT INTO ledger_entries (customer_id, entry_type, points, reason) VALUES ($1, 'adjust', $2, 'legacy seed') RETURNING id::text, created_at`, [id, pts]);
    await pool.query(`INSERT INTO point_lots (customer_id, ledger_entry_id, original_points, remaining_points, earned_at, expires_at) VALUES ($1, $2, $3, $3, $4, NULL)`, [id, e.rows[0].id, pts, e.rows[0].created_at]);
  };
  beforeAll(() => { pool = new pg.Pool({ connectionString: url, max: 4 }); });
  afterAll(async () => { await pool?.end(); });

  it("under V4 a manual adjustment and a manual credit become V4 points that never expire", async () => {
    const id = await customer();
    const a = await applyAdjustment({ customerId: id, points: 40, reason: "goodwill" }, ADMIN, deps(true));
    await grantManualCredit({ customerId: id, points: 10, action: "instagram_follow", reason: "followed" }, ADMIN, deps(true));
    const l = await lots(id);
    expect(l).toHaveLength(2);
    expect(l.every((x: any) => x.v === V4 && x.e === null)).toBe(true);
    expect(a.entry.reason).toBe("v4_staff_adjustment: goodwill");
  });

  it("a legacy correction keeps original benefits, never expires, and needs earlier-programme history", async () => {
    const withHistory = await customer();
    await legacySeed(withHistory, 100);
    await applyAdjustment({ customerId: withHistory, points: 25, reason: "restore missed points", pool: "legacy" }, ADMIN, deps(true));
    const l = await lots(withHistory);
    expect(l.filter((x: any) => x.v === null).map((x: any) => [x.r, x.e])).toEqual([[100, null], [25, null]]);
    const none = await customer();
    await expect(applyAdjustment({ customerId: none, points: 25, reason: "x", pool: "legacy" }, ADMIN, deps(true))).rejects.toBeInstanceOf(LegacyCorrectionError);
  });

  it("debits consume only their own pool", async () => {
    const id = await customer();
    await legacySeed(id, 100);
    await applyAdjustment({ customerId: id, points: 50, reason: "v4 grant" }, ADMIN, deps(true));
    await applyAdjustment({ customerId: id, points: -20, reason: "v4 correction" }, ADMIN, deps(true));
    await applyAdjustment({ customerId: id, points: -10, reason: "legacy correction", pool: "legacy" }, ADMIN, deps(true));
    const l = await lots(id);
    expect(sum(l, false)).toBe(90);
    expect(sum(l, true)).toBe(30);
  });

  it("legacy rules: behaviour unchanged (12-month lot, no prefix)", async () => {
    const id = await customer();
    const a = await applyAdjustment({ customerId: id, points: 10, reason: "legacy mode", pool: "v4" }, ADMIN, deps(false));
    const l = await lots(id);
    expect(l[0].v).toBeNull();
    expect(l[0].e).not.toBeNull();
    expect(a.entry.reason).toBe("legacy mode");
  });

  it("reconciliation reproduces live lots exactly across pools and a cancelled reward checkout", async () => {
    const id = await customer();
    await legacySeed(id, 120);
    await applyAdjustment({ customerId: id, points: 60, reason: "v4 grant" }, ADMIN, deps(true));
    // a reward checkout reserves 100 legacy points, then is cancelled (manualReservations.ts semantics)
    const draft = `gid://shopify/DraftOrder/${Math.floor(Math.random() * 1e12)}`;
    await tx(async (q) => {
      await q.query(`INSERT INTO manual_reward_reservations (draft_id, customer_id, reward_id, points, value_pence, cancellation_tag) VALUES ($1, $2, 'reward_5', 100, 500, $3)`, [draft, id, `t-${randomUUID()}`]);
      const plan = await consumeLotsFifo(id, 100, q, undefined, "legacy");
      for (const a of plan.allocations) await q.query("INSERT INTO manual_reward_reservation_lots (draft_id, lot_id, points) VALUES ($1, $2, $3)", [draft, a.lotId, a.take]);
      await q.query(`INSERT INTO ledger_entries (customer_id, entry_type, points, reason, source_event_id) VALUES ($1, 'spend', -100, 'manual_reward_reserved', $2)`, [id, draft]);
    });
    await tx(async (q) => {
      await q.query(`UPDATE point_lots AS lot SET remaining_points = lot.remaining_points + used.points FROM manual_reward_reservation_lots used WHERE used.draft_id = $1 AND lot.id = used.lot_id`, [draft]);
      await q.query(`INSERT INTO ledger_entries (customer_id, entry_type, points, reason, source_event_id) VALUES ($1, 'adjust', 100, 'manual_reward_cancelled', $2)`, [id, draft]);
      await q.query(`UPDATE manual_reward_reservations SET status = 'cancelled' WHERE draft_id = $1`, [draft]);
    });
    await applyAdjustment({ customerId: id, points: -15, reason: "v4 fix" }, ADMIN, deps(true));
    const rec = await reconstructLotRemainders(id, pool);
    expect(rec.every((l) => l.recomputedRemaining === l.cachedRemaining)).toBe(true);
    const l = await lots(id);
    expect([sum(l, false), sum(l, true)]).toEqual([120, 45]);
  });
});
