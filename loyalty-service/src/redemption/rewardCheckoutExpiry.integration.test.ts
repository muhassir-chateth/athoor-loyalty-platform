/**
 * Abandoned reward checkout release on real Postgres (V4_TEST_DATABASE_URL).
 * The gateway is a fake Shopify: it records deletions and reports each draft's outcome.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { releaseExpiredRewardCheckouts, rewardCheckoutHoldHours, type RewardCheckoutGateway } from "./rewardCheckout.js";

const url = process.env.V4_TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

d("reward checkout expiry (Postgres)", () => {
  let pool: pg.Pool;
  const db = {
    transaction: async <T>(work: (q: any) => Promise<T>): Promise<T> => {
      const c = await pool.connect();
      try { await c.query("BEGIN"); const r = await work(c); await c.query("COMMIT"); return r; }
      catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
    },
  };
  const outcomes = new Map<string, "paid" | "open" | "unknown">();
  const removed: string[] = [];
  const gateway: RewardCheckoutGateway = {
    create: async () => { throw new Error("not used"); },
    read: async () => null,
    remove: async (id) => { removed.push(id); },
    outcome: async (id) => outcomes.get(id) ?? "unknown",
  };
  const audit: unknown[] = [];
  let seq = 0;
  async function reservation(hoursAgo: number, outcome: "paid" | "open" | "unknown") {
    const shop = String(970000000000000 + Math.floor(Math.random() * 1e9));
    const customerId = (await pool.query(`INSERT INTO customers (shopify_customer_id, email, enrolled_at) VALUES ($1, $2, now()) RETURNING id::text`, [shop, `exp-${randomUUID().slice(0, 8)}@example.test`])).rows[0].id as string;
    const draftId = `gid://shopify/DraftOrder/${9000000 + ++seq}${Math.floor(Math.random() * 1000)}`;
    await pool.query(
      `INSERT INTO manual_reward_reservations (draft_id, customer_id, reward_id, points, value_pence, cancellation_tag, created_at)
       VALUES ($1, $2, 'reward_5', 100, 500, $3, now() - ($4 || ' hours')::interval)`,
      [draftId, customerId, `athoor-reward-test-${randomUUID()}`, String(hoursAgo)]);
    outcomes.set(draftId, outcome);
    return { draftId, customerId };
  }
  const status = async (id: string) => (await pool.query("SELECT status FROM manual_reward_reservations WHERE draft_id = $1", [id])).rows[0].status;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 6 });
    // The throwaway DB persists across runs: retire earlier runs' fixtures so each sweep sees only this run.
    await pool.query("UPDATE manual_reward_reservations SET status = 'cancelled' WHERE status = 'reserved' AND cancellation_tag LIKE 'athoor-reward-test-%'");
  });
  afterAll(async () => { await pool?.end(); });

  it("revokes an unpaid checkout past the hold, leaves points to the verified deletion event", async () => {
    const r = await reservation(49, "open");
    const res = await releaseExpiredRewardCheckouts(db, gateway, 48, { record: async (e) => { audit.push(e); } });
    expect(res.find((x) => x.draftId === r.draftId)?.outcome).toBe("released");
    expect(removed).toContain(r.draftId);
    expect(await status(r.draftId)).toBe("reserved"); // released only by the signed draft_orders/delete handler
    expect(audit.some((a: any) => a.draftId === r.draftId && a.outcome === "released")).toBe(true);
  });

  it("never touches a checkout inside the hold period", async () => {
    const r = await reservation(2, "open");
    await releaseExpiredRewardCheckouts(db, gateway, 48);
    expect(removed).not.toContain(r.draftId);
    expect(await status(r.draftId)).toBe("reserved");
  });

  it("settles a paid checkout as paid and never deletes it", async () => {
    const r = await reservation(72, "paid");
    await releaseExpiredRewardCheckouts(db, gateway, 48);
    expect(removed).not.toContain(r.draftId);
    expect(await status(r.draftId)).toBe("paid");
  });

  it("leaves an unconfirmed (completed/missing) checkout reserved for review", async () => {
    const r = await reservation(72, "unknown");
    const res = await releaseExpiredRewardCheckouts(db, gateway, 48);
    expect(res.find((x) => x.draftId === r.draftId)?.outcome).toBe("skipped");
    expect(removed).not.toContain(r.draftId);
    expect(await status(r.draftId)).toBe("reserved");
  });

  it("concurrent sweeps (two instances) revoke each draft once per state check and never double-settle", async () => {
    const r = await reservation(80, "paid");
    await Promise.all([releaseExpiredRewardCheckouts(db, gateway, 48), releaseExpiredRewardCheckouts(db, gateway, 48)]);
    expect(await status(r.draftId)).toBe("paid");
    expect(removed.filter((x) => x === r.draftId)).toHaveLength(0);
  });

  it("a Shopify failure leaves the reservation untouched", async () => {
    const r = await reservation(60, "open");
    const failing = { ...gateway, remove: async () => { throw new Error("shopify down"); } };
    const res = await releaseExpiredRewardCheckouts(db, failing, 48);
    expect(res.find((x) => x.draftId === r.draftId)?.reason).toMatch(/^error:/);
    expect(await status(r.draftId)).toBe("reserved");
  });

  it("missed deletion webhook: a draft already gone from Shopify is released through the verified handler", async () => {
    const gone = await reservation(90, "unknown");
    const kept = await reservation(90, "unknown");
    const confirmed: string[] = [];
    const gw = { ...gateway, read: async (id: string) => (id === gone.draftId ? null : ({ id } as any)) };
    const res = await releaseExpiredRewardCheckouts(db, gw, 48, undefined, new Date(), async (id) => { confirmed.push(id); return true; });
    expect(res.find((x) => x.draftId === gone.draftId)?.outcome).toBe("released");
    expect(confirmed).toEqual([gone.draftId]); // a draft that still exists is never force-released
    expect(res.find((x) => x.draftId === kept.draftId)?.outcome).toBe("skipped");
  });

  it("if Shopify cannot confirm the deletion, the reservation stays reserved", async () => {
    const r = await reservation(90, "unknown");
    const gw = { ...gateway, read: async () => null };
    const res = await releaseExpiredRewardCheckouts(db, gw, 48, undefined, new Date(), async () => false);
    expect(res.find((x) => x.draftId === r.draftId)?.outcome).toBe("skipped");
    expect(await status(r.draftId)).toBe("reserved");
  });

  it("hold hours default to 48 and accept a sane override only", () => {
    expect(rewardCheckoutHoldHours({})).toBe(48);
    expect(rewardCheckoutHoldHours({ REWARD_CHECKOUT_HOLD_HOURS: "24" })).toBe(24);
    expect(rewardCheckoutHoldHours({ REWARD_CHECKOUT_HOLD_HOURS: "0" })).toBe(48);
    expect(rewardCheckoutHoldHours({ REWARD_CHECKOUT_HOLD_HOURS: "abc" })).toBe(48);
  });
});
