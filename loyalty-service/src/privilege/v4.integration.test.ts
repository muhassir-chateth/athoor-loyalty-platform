/**
 * THE ATHOOR PRIVILEGE V4.0 — end-to-end against a real Postgres with every
 * migration applied. Runs only when V4_TEST_DATABASE_URL points at a throwaway
 * database (never staging or production); otherwise skipped.
 *
 * Expected values come from the owner specification v4.0 §6–§10, not from the code.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { LedgerRepository, type Queryable } from "../ledger/repository.js";
import { dispatchWebhookJob } from "../worker.js";
import { confirmV4DeliveryManually, runV4Maturity, type DeliveryEvidence } from "./v4Earning.js";
import { readFileSync } from "node:fs";
import { runBirthdayRewards, type BirthdayGateway } from "./v4Birthday.js";
import { redeemV4, type V4DiscountGateway } from "./v4Redemption.js";
import { ensureCustomerEnrollment } from "../enrollment/ensureCustomerEnrollment.js";
import { privilegePosition } from "../routes/privilege.js";
import { consumeLotsFifo } from "../ledger/balance.js";
import { redeem, RedemptionInsufficientPointsError } from "../redemption/redeem.js";

const URL = process.env.V4_TEST_DATABASE_URL;
const d = URL ? describe : describe.skip;
const DAY = 86_400_000;

let pool: pg.Pool;
let repo: LedgerRepository;
const transactor = {
  async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try { await c.query("BEGIN"); const r = await fn(c as unknown as Queryable); await c.query("COMMIT"); return r; }
    catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
  },
};
const deps = () => ({ repo, transactor } as never);
let seq = Date.now() * 1000;
const line = (sku: string, price: string, quantity = 1, allocations: Array<[number, string]> = []) => ({
  id: ++seq, variant_id: ++seq, sku, quantity, price, gift_card: false,
  discount_allocations: allocations.map(([i, a]) => ({ amount: a, discount_application_index: i })),
});
async function paid(customer: number, lines: unknown[], apps: unknown[] = [], subtotal?: string) {
  const id = ++seq;
  const total = (lines as Array<{ price: string; quantity: number }>).reduce((s, l) => s + Number(l.price) * l.quantity, 0);
  await dispatchWebhookJob({ webhookId: `w${id}`, topic: "orders/paid", shopDomain: "t", payload: {
    id, customer: { id: customer }, currency: "GBP", presentment_currency: "GBP",
    current_subtotal_price: subtotal ?? total.toFixed(2), line_items: lines, discount_applications: apps,
    processed_at: new Date(Date.now() - 60 * DAY).toISOString(),
  } }, deps());
  return id;
}
const q = async <R extends pg.QueryResultRow>(sql: string, v: unknown[] = []) => (await pool.query<R>(sql, v)).rows;
const local = async (shopifyId: number) => (await q<{ id: string }>("SELECT id FROM customers WHERE shopify_customer_id = $1", [shopifyId]))[0]!.id;
const v4Points = async (id: string) => Number((await q<{ s: string }>("SELECT COALESCE(sum(remaining_points),0)::text s FROM point_lots WHERE customer_id=$1 AND rule_version='GB-privilege-4.0'", [id]))[0]!.s);
const legacyPoints = async (id: string) => Number((await q<{ s: string }>("SELECT COALESCE(sum(remaining_points),0)::text s FROM point_lots WHERE customer_id=$1 AND rule_version IS NULL", [id]))[0]!.s);
const target = async (order: number) => (await q<{ target_points: number; status: string }>("SELECT target_points, status FROM v4_orders WHERE shopify_order_id=$1", [order]))[0]!;
const delivered = (daysAgo: number | null): ((id: string) => Promise<DeliveryEvidence>) =>
  async () => ({ deliveredAt: daysAgo === null ? null : new Date(Date.now() - daysAgo * DAY), cancelled: false });

d("THE ATHOOR PRIVILEGE V4.0 — live lifecycle on Postgres", () => {
  beforeAll(async () => {
    process.env.PRIVILEGE_RULE_VERSION = "GB-privilege-4.0";
    pool = new pg.Pool({ connectionString: URL });
    repo = new LedgerRepository(pool);
  });
  afterAll(async () => { delete process.env.PRIVILEGE_RULE_VERSION; await pool?.end(); });
  beforeEach(() => { seq += 1000; });

  it("signup earns no points under V4 (§8) but the member is enrolled", async () => {
    const out = await transactor.transaction((tx) => ensureCustomerEnrollment({ repo }, { shopifyCustomerId: ++seq, trigger: "webhook_customers_create" }, tx));
    expect(out.signupAward).toBe("skipped_v4_no_signup_points");
    expect(out.pointsAwarded).toBe(0);
  });

  it("Bronze single Identity: 50 pending, no first-purchase bonus, spend counts (§6, §8)", async () => {
    const c = ++seq;
    const order = await paid(c, [line("MAL-IDE-50ML", "50.00")]);
    const id = await local(c);
    expect(await target(order)).toEqual({ target_points: 50, status: "pending" });
    expect(await q("SELECT 1 FROM ledger_entries WHERE customer_id=$1", [id])).toHaveLength(0);
    expect(Number((await q<{ s: string }>("SELECT lifetime_spend_gbp::text s FROM customers WHERE id=$1", [id]))[0]!.s)).toBe(50);
  });

  it("bundles earn their fixed points once; the House Collection and The Collection each earn 60", async () => {
    const c = ++seq;
    expect((await target(await paid(c, [line("MAL-IDE-50ML-X3", "114.99")]))).target_points).toBe(80);
    expect((await target(await paid(c, [line("MAL-OLM-50ML-X2", "72.50")]))).target_points).toBe(50);
    expect((await target(await paid(c, [line("MAL-HOUSE-3X50ML", "109.99")]))).target_points).toBe(60);
    expect((await target(await paid(c, [line("MAL-COMBO-3X50ML", "110.00")]))).target_points).toBe(60);
  });

  it("tier multiplier applies to purchase points, rounded once per order (§6, §9)", async () => {
    const c = ++seq;
    await paid(c, [line("MAL-IDE-50ML", "50.00", 16)]); // £800 → Gold for the NEXT order
    const order = await paid(c, [line("MAL-IDE-50ML", "50.00"), line("MAL-OLM-50ML", "45.00")]);
    expect((await target(order)).target_points).toBe(126); // (50 + 40) × 1.4
  });

  it("ATHOOR15 order: zero purchase points, tier spend still counts (§8, §9)", async () => {
    const c = ++seq;
    const order = await paid(c, [line("MAL-IDE-50ML", "50.00", 1, [[0, "7.50"]])], [{ type: "discount_code", code: "ATHOOR15", target_type: "line_item" }], "42.50");
    expect((await target(order)).target_points).toBe(0);
    expect(Number((await q<{ s: string }>("SELECT lifetime_spend_gbp::text s FROM customers WHERE id=$1", [await local(c)]))[0]!.s)).toBe(42.5);
  });

  it("free-shipping discounts (delivery privilege) are not a promotion", async () => {
    const c = ++seq;
    const order = await paid(c, [line("MAL-GDA-50ML", "45.00")], [{ type: "discount_code", code: "ATH-DLV-ABCDEFGH", target_type: "shipping_line" }]);
    expect((await target(order)).target_points).toBe(40);
  });

  it("matures only after verified delivery + 30 days; credits a non-expiring V4 lot once", async () => {
    const c = ++seq;
    const order = await paid(c, [line("MAL-IDE-50ML", "50.00")]);
    const id = await local(c);
    await runV4Maturity({ repo, transactor, delivery: delivered(null) });
    expect((await target(order)).status).toBe("pending");
    await q("UPDATE v4_orders SET delivered_at = NULL WHERE shopify_order_id = $1", [order]);
    await runV4Maturity({ repo, transactor, delivery: delivered(10) });
    expect((await target(order)).status).toBe("pending");
    await q("UPDATE v4_orders SET delivered_at = now() - interval '31 days' WHERE shopify_order_id = $1", [order]);
    await runV4Maturity({ repo, transactor, delivery: delivered(31) });
    await runV4Maturity({ repo, transactor, delivery: delivered(31) });
    expect((await target(order)).status).toBe("matured");
    expect(await v4Points(id)).toBe(50);
    expect(await q("SELECT expires_at FROM point_lots WHERE customer_id=$1", [id])).toEqual([{ expires_at: null }]);
  });

  it("referral: 50 points after the friend's first order of £38+ matures; below £38 is ineligible (§8)", async () => {
    const referrer = ++seq; await paid(referrer, [line("MAL-OLM-50ML", "45.00")]);
    const rid = await local(referrer);
    for (const [price, expected] of [["50.00", "credited"], ["30.00", "ineligible"]] as const) {
      const friend = ++seq;
      await transactor.transaction((tx) => ensureCustomerEnrollment({ repo }, { shopifyCustomerId: friend, trigger: "webhook_customers_create" }, tx));
      await q("UPDATE customers SET referred_by = $2 WHERE shopify_customer_id = $1", [friend, rid]);
      const sku = price === "50.00" ? "MAL-IDE-50ML" : "MAL-SAMPLE-3SET";
      const order = await paid(friend, [line(sku, price)]);
      await q("UPDATE v4_orders SET delivered_at = now() - interval '31 days' WHERE shopify_order_id = $1", [order]);
      await runV4Maturity({ repo, transactor, delivery: delivered(31) });
      expect((await q<{ decision: string }>("SELECT decision FROM v4_referral_reviews WHERE referred_customer_id = $1", [await local(friend)]))[0]!.decision).toBe(expected);
    }
    expect((await q<{ points: number }>("SELECT points FROM v4_referral_reviews WHERE referrer_id=$1 AND decision='credited'", [rid])).length).toBe(1);
  });

  it("redemption spends V4 points only, mints a single-bottle code with the £45 minimum, and is idempotent", async () => {
    const c = ++seq; const order = await paid(c, [line("MAL-IDE-50ML", "50.00", 3)]); // 150 points
    const id = await local(c);
    await q("UPDATE v4_orders SET delivered_at = now() - interval '31 days' WHERE shopify_order_id = $1", [order]);
    await runV4Maturity({ repo, transactor, delivery: delivered(31) });
    // a protected legacy balance, which V4 rewards must never touch
    const legacy = await repo.append({ customerId: id, entryType: "adjust", points: 300, reason: "legacy_fixture" }, pool);
    await q("INSERT INTO point_lots (customer_id, ledger_entry_id, original_points, remaining_points) VALUES ($1,$2,300,300)", [id, legacy.id]);
    const calls: unknown[] = [];
    const gateway: V4DiscountGateway = {
      eligibleVariants: async (skus) => skus.map((s, i) => ({ gid: `gid://shopify/ProductVariant/${i + 1}`, sku: s })),
      createCode: async (input) => { calls.push(input); return "gid://shopify/DiscountCodeNode/77"; },
    };
    await expect(redeemV4(id, 1000, "k-10", { repo, transactor, gateway })).rejects.toMatchObject({ code: "insufficient_points" });
    const r = await redeemV4(id, 500, "k-5", { repo, transactor, gateway });
    expect(r).toMatchObject({ status: "issued", points: 100, minimumPence: 4500 });
    expect(calls[0]).toMatchObject({ amountGbp: "5.00", minimumGbp: "45.00" });
    expect((calls[0] as { variantGids: string[] }).variantGids).toHaveLength(3); // the three single bottles, no bundles
    expect(await redeemV4(id, 500, "k-5", { repo, transactor, gateway })).toMatchObject({ status: "replayed", code: r.code });
    expect(await v4Points(id)).toBe(50);
    expect(await legacyPoints(id)).toBe(300);
    // Shopify failure → points restored exactly once
    const failing: V4DiscountGateway = { ...gateway, createCode: async () => { throw new Error("shopify down"); } };
    await paid(c, [line("MAL-IDE-50ML", "50.00", 2)]);
    await q("UPDATE v4_orders SET delivered_at = now() - interval '31 days' WHERE customer_id = $1 AND status='pending'", [id]);
    await runV4Maturity({ repo, transactor, delivery: delivered(31) });
    const before = await v4Points(id);
    await expect(redeemV4(id, 500, "k-fail", { repo, transactor, gateway: failing })).rejects.toMatchObject({ code: "code_not_issued" });
    expect(await v4Points(id)).toBe(before);
    // and legacy redemption under V4 draws on legacy lots only
    await transactor.transaction((tx) => consumeLotsFifo(id, 250, tx, new Date(), "legacy"));
    expect(await legacyPoints(id)).toBe(50);
    expect(await v4Points(id)).toBe(before);
    const position = await privilegePosition(pool, id);
    expect(position?.points.available).toBe(before);
    expect(position?.legacy.points).toBe(50);
  });

  it("loyalty-discounted order earns on paid value; partial refund restores reward points and shrinks the earning", async () => {
    const c = ++seq;
    const order = await paid(c, [line("MAL-IDE-50ML", "50.00"), line("MAL-OLM-50ML", "45.00")],
      [{ type: "discount_code", code: "ATH-ABCD-EFGH", target_type: "line_item" }]);
    // no allocation shown above, so re-record with the reward split 5.26 / 4.74
    await q("DELETE FROM v4_orders WHERE shopify_order_id=$1", [order]);
    const o2 = await paid(c, [line("MAL-IDE-50ML", "50.00", 1, [[0, "5.26"]]), line("MAL-OLM-50ML", "45.00", 1, [[0, "4.74"]])],
      [{ type: "discount_code", code: "ATH-ABCD-EFGH", target_type: "line_item" }], "85.00");
    const before = await target(o2);
    expect(before.target_points).toBe(Math.floor(50 * 4474 / 5000 + 40 * 4026 / 4500)); // 44 + 35 = 80 → 80
    const row = (await q<{ basket: { lines: Array<{ lineItemId: string }> } }>("SELECT basket FROM v4_orders WHERE shopify_order_id=$1", [o2]))[0]!;
    await dispatchWebhookJob({ webhookId: `r${o2}`, topic: "refunds/create", shopDomain: "t", payload: {
      id: o2 + 1, order_id: o2, refund_line_items: [{ line_item_id: row.basket.lines[1]!.lineItemId, quantity: 1, subtotal: "40.26" }],
    } }, deps());
    const after = await target(o2);
    expect(after.target_points).toBe(44); // Identity only
    const restored = await q<{ points: string }>("SELECT points::text FROM ledger_entries WHERE customer_id=$1 AND reason='v4_reward_restored'", [await local(c)]);
    expect(restored.map((r) => Number(r.points))).toEqual([94]); // floor(474 / 5)
    // replay of the same refund changes nothing
    await dispatchWebhookJob({ webhookId: `r2${o2}`, topic: "refunds/create", shopDomain: "t", payload: {
      id: o2 + 1, order_id: o2, refund_line_items: [{ line_item_id: row.basket.lines[1]!.lineItemId, quantity: 1, subtotal: "40.26" }],
    } }, deps());
    expect((await q("SELECT 1 FROM ledger_entries WHERE customer_id=$1 AND reason='v4_reward_restored'", [await local(c)]))).toHaveLength(1);
  });

  it("cancellation voids a pending earning and removes the spend from tier qualification", async () => {
    const c = ++seq;
    const order = await paid(c, [line("MAL-IDE-50ML", "50.00")]);
    await dispatchWebhookJob({ webhookId: `c${order}`, topic: "orders/cancelled", shopDomain: "t", payload: { id: order } }, deps());
    expect(await target(order)).toEqual({ target_points: 0, status: "void" });
    expect(Number((await q<{ s: string }>("SELECT lifetime_spend_gbp::text s FROM customers WHERE shopify_customer_id=$1", [c]))[0]!.s)).toBe(0);
  });
  it("D-4: a legacy-recorded referral keeps its +250 at payment; no V4 50 is added", async () => {
    const referrer = ++seq; await paid(referrer, [line("MAL-OLM-50ML", "45.00")]);
    const rid = await local(referrer);
    const friend = ++seq;
    await transactor.transaction((tx) => ensureCustomerEnrollment({ repo }, { shopifyCustomerId: friend, trigger: "webhook_customers_create" }, tx));
    const fid = await local(friend);
    await q("UPDATE customers SET referred_by = $2 WHERE id = $1", [fid, rid]);
    await q("INSERT INTO referrals (referrer_id, referred_id, signup_rewarded, purchase_rewarded) VALUES ($1, $2, true, false)", [rid, fid]);
    const repoDeps = { repo, transactor, advanceReferralStage: async (args: { referredCustomerId: string; isFirstPaidPurchase: boolean; sourceEventId: string | null }, tx: Queryable) => {
      const { awardReferralFirstPurchase } = await import("../referral/referral.js");
      const o = await awardReferralFirstPurchase(repo, args, tx); return o.status === "rewarded" ? { referrerId: o.referrerId } : null; } };
    const id = ++seq;
    await dispatchWebhookJob({ webhookId: `w${id}`, topic: "orders/paid", shopDomain: "t", payload: { id, customer: { id: friend }, currency: "GBP", current_subtotal_price: "50.00", line_items: [line("MAL-IDE-50ML", "50.00")], discount_applications: [] } }, repoDeps as never);
    const r = await q<{ points: string }>("SELECT points::text FROM ledger_entries WHERE customer_id=$1 AND entry_type='earn_referral'", [rid]);
    expect(r.map((x) => Number(x.points))).toEqual([250]);
    await q("UPDATE v4_orders SET delivered_at = now() - interval '31 days' WHERE shopify_order_id = $1", [id]);
    await runV4Maturity({ repo, transactor, delivery: delivered(31) });
    expect(await q("SELECT 1 FROM v4_referral_reviews WHERE referred_customer_id=$1", [fid])).toHaveLength(0);
  });

  it("D-10: manual delivery confirmation sets the source and still waits 30 days; rejects future dates", async () => {
    const c = ++seq; const order = await paid(c, [line("MAL-IDE-50ML", "50.00")]);
    expect(await confirmV4DeliveryManually(pool, String(order), new Date(Date.now() + 864e5), "admin: test")).toBe("invalid_date");
    expect(await confirmV4DeliveryManually(pool, String(order), new Date(Date.now() - 2 * 864e5), "admin: signed delivery note")).toBe("confirmed");
    expect(await confirmV4DeliveryManually(pool, String(order), new Date(Date.now() - 864e5), "admin: again")).toBe("already_delivered");
    const row = (await q<{ delivery_source: string; delivery_confirmed_by: string }>("SELECT delivery_source, delivery_confirmed_by FROM v4_orders WHERE shopify_order_id=$1", [order]))[0]!;
    expect(row).toEqual({ delivery_source: "manual", delivery_confirmed_by: "admin: signed delivery note" });
    await runV4Maturity({ repo, transactor, delivery: delivered(null) });
    expect((await target(order)).status).toBe("pending");
  });

  it("D-2: after the switch, earlier-programme rewards redeem automatically from legacy points only; V4 points are never spent at legacy rates", async () => {
    const c = ++seq; await paid(c, [line("MAL-OLM-50ML", "45.00")]); const id = await local(c);
    const leg = await repo.append({ customerId: id, entryType: "adjust", points: 150, reason: "legacy_balance" }, pool);
    const v4e = await repo.append({ customerId: id, entryType: "adjust", points: 400, reason: "v4_balance" }, pool);
    await q("INSERT INTO point_lots (customer_id, ledger_entry_id, original_points, remaining_points, expires_at, rule_version) VALUES ($1,$2,150,150,NULL,NULL), ($1,$3,400,400,NULL,'GB-privilege-4.0')", [id, leg.id, v4e.id]);
    const jobs: string[] = [];
    const rdeps = { repo, transactor, enqueuer: { enqueueDiscountCode: async (j: { redemptionId: string }) => { jobs.push(j.redemptionId); } } } as never;
    const out = await redeem(id, "reward_5", `d2-${c}-a`, rdeps);
    expect(out).toBeTruthy();
    expect(await legacyPoints(id)).toBe(50);
    expect(await v4Points(id)).toBe(400);
    expect(jobs).toHaveLength(1); // the £5 code is minted automatically (no email request)
    await expect(redeem(id, "reward_35", `d2-${c}-b`, rdeps)).rejects.toBeInstanceOf(RedemptionInsufficientPointsError);
    expect(await v4Points(id)).toBe(400);
    expect(await legacyPoints(id)).toBe(50);
  });
  it("D-5: the freeze script keeps valid legacy points forever, moves no point, and leaves expired lots expired", async () => {
    const c = ++seq; await paid(c, [line("MAL-OLM-50ML", "45.00")]); const id = await local(c);
    const e1 = await repo.append({ customerId: id, entryType: "adjust", points: 40, reason: "legacy_valid" }, pool);
    const e2 = await repo.append({ customerId: id, entryType: "adjust", points: 30, reason: "legacy_expired" }, pool);
    await q("INSERT INTO point_lots (customer_id, ledger_entry_id, original_points, remaining_points, expires_at) VALUES ($1,$2,40,40, now() + interval '20 days'), ($1,$3,30,30, now() - interval '2 days')", [id, e1.id, e2.id]);
    const before = (await q<{ s: string }>("SELECT sum(remaining_points)::text s FROM point_lots"))[0]!.s;
    await pool.query(readFileSync(new globalThis.URL("../../scripts/v4/freeze-legacy-expiry.sql", import.meta.url), "utf8"));
    await pool.query(readFileSync(new globalThis.URL("../../scripts/v4/freeze-legacy-expiry.sql", import.meta.url), "utf8"));
    const lots = await q<{ original_points: string; expires_at: Date | null }>("SELECT original_points::text, expires_at FROM point_lots WHERE customer_id=$1 AND rule_version IS NULL ORDER BY original_points", [id]);
    expect(lots[0]!.expires_at).not.toBeNull(); // 30: already expired, not reinstated
    expect(lots[1]!.expires_at).toBeNull();     // 40: frozen
    expect((await q<{ s: string }>("SELECT sum(remaining_points)::text s FROM point_lots"))[0]!.s).toBe(before);
    expect((await q("SELECT 1 FROM v4_legacy_expiry_freeze f JOIN point_lots p ON p.id=f.lot_id WHERE p.customer_id=$1", [id]))).toHaveLength(1);
  });
  it("refunds: proportional reversal, unknown lines ignored, amount-only refunds, duplicates applied once", async () => {
    const c = ++seq;
    const order = await paid(c, [line("MAL-IDE-50ML", "50.00", 3), line("MAL-OLM-50ML", "45.00", 1)]);
    const id = await local(c);
    await q("UPDATE v4_orders SET delivered_at = now() - interval '31 days' WHERE shopify_order_id = $1", [order]);
    await runV4Maturity({ repo, transactor, delivery: delivered(31) });
    expect(await v4Points(id)).toBe(190);
    const spend = async () => Number((await q<{ s: string }>("SELECT lifetime_spend_gbp::text s FROM customers WHERE id=$1", [id]))[0]!.s);
    const rows = (await q<{ basket: { lines: Array<{ lineItemId: string }> } }>("SELECT basket FROM v4_orders WHERE shopify_order_id=$1", [order]))[0]!.basket.lines;
    const send = (rid: number, body: object) => dispatchWebhookJob({ webhookId: `rf${rid}-${Math.random()}`, topic: "refunds/create", shopDomain: "t", payload: { id: rid, order_id: order, ...body } }, deps());
    // unknown line item: nothing changes
    await send(order + 1, { refund_line_items: [{ line_item_id: 1, quantity: 1, subtotal: "50.00" }] });
    expect([await v4Points(id), await spend(), (await target(order)).target_points]).toEqual([190, 195, 190]);
    // one Identity bottle: -50 points, -£50 spend; replay applies once
    await send(order + 2, { refund_line_items: [{ line_item_id: rows[0]!.lineItemId, quantity: 1, subtotal: "50.00" }] });
    await send(order + 2, { refund_line_items: [{ line_item_id: rows[0]!.lineItemId, quantity: 1, subtotal: "50.00" }] });
    expect([await v4Points(id), await spend()]).toEqual([140, 145]);
    // amount-only £27 (shipping excluded): spread over the remaining £145 paid merchandise
    await send(order + 3, { refund_line_items: [], transactions: [{ kind: "refund", status: "success", amount: "29.99" }], refund_shipping_lines: [{ subtotal_amount_set: { shop_money: { amount: "2.99" } } }] });
    expect(await spend()).toBe(118);
    expect((await target(order)).target_points).toBe(Math.floor(50 * 8138 / 5000 + 40 * 3662 / 4500));
  });
  it("D-9 birthday: one customer-bound £6.75 one-bottle code per year inside the 30-day window; failure claims nothing", async () => {
    const c = ++seq; await paid(c, [line("MAL-OLM-50ML", "45.00")]); const id = await local(c);
    const now = new Date("2027-03-10T12:00:00Z");
    await q("INSERT INTO customer_birthdays (customer_id, birth_month, birth_day) VALUES ($1, 3, 1)", [id]);
    const made: Array<Record<string, unknown>> = [];
    const shopCodes = new Map<string, string>();
    const tags: Array<[string, string]> = [];
    const gw = (fail: "none" | "create" | "afterCreate" = "none"): BirthdayGateway => ({
      eligibleVariants: async (skus) => skus.map((s, i) => ({ gid: `gid://shopify/ProductVariant/${i + 1}`, sku: s })),
      findBirthdayCode: async (code) => shopCodes.get(code) ?? null,
      createBirthdayCode: async (input) => { if (fail === "create") throw new Error("shopify down"); made.push(input as never); shopCodes.set(input.code, `gid://shopify/DiscountCodeNode/${shopCodes.size + 1}`); return shopCodes.get(input.code)!; },
      writeState: async () => { if (fail === "afterCreate") throw new Error("metafield write failed"); },
      tagBirthday: async (cid, tag) => { tags.push([cid, tag]); },
    });
    expect((await runBirthdayRewards({ transactor, gateway: gw("create"), now: () => now })).failed).toBeGreaterThanOrEqual(1);
    expect(await q("SELECT 1 FROM birthday_grants WHERE customer_id=$1", [id])).toHaveLength(0);
    // Crash AFTER Shopify created the code: nothing is claimed, no tag, and the retry adopts the same code.
    expect((await runBirthdayRewards({ transactor, gateway: gw("afterCreate"), now: () => now })).failed).toBeGreaterThanOrEqual(1);
    expect(await q("SELECT 1 FROM birthday_grants WHERE customer_id=$1", [id])).toHaveLength(0);
    expect(tags.filter(([cid]) => cid === String(c))).toHaveLength(0);
    expect((await runBirthdayRewards({ transactor, gateway: gw(), now: () => now })).issued).toBeGreaterThanOrEqual(1);
    // exactly one code ever created for this member and year, and one notification tag
    expect(tags.filter(([cid]) => cid === String(c))).toEqual([[String(c), "athoor-birthday-2027"]]);
    expect((await runBirthdayRewards({ transactor, gateway: gw(), now: () => now })).issued).toBe(0);
    const mine = made.filter((m) => JSON.stringify(m).includes(`Customer/${c}"`));
    expect(mine).toHaveLength(1);
    const d = mine[0] as { usageLimit: number; appliesOncePerCustomer: boolean; startsAt: string; endsAt: string; combinesWith: object; minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: string } }; customerGets: { value: { discountAmount: { amount: string; appliesOnEachItem: boolean } }; items: { products: { productVariantsToAdd: string[] } } }; customerBuys?: unknown };
    // £6.75 once per order (not per item), single bottles only, £45 minimum eligible spend
    expect([d.usageLimit, d.appliesOncePerCustomer, d.customerGets.value.discountAmount.amount, d.customerGets.value.discountAmount.appliesOnEachItem, d.minimumRequirement.subtotal.greaterThanOrEqualToSubtotal]).toEqual([1, true, "6.75", false, "45.00"]);
    expect(d.customerBuys).toBeUndefined();
    expect(d.customerGets.items.products.productVariantsToAdd).toHaveLength(3);
    expect(d.startsAt).toBe("2027-03-01T00:00:00.000Z");
    expect(d.endsAt).toBe("2027-03-30T23:00:00.000Z"); // London midnight 31 Mar (BST): exactly 30 calendar days
    expect(d.combinesWith).toEqual({ orderDiscounts: false, productDiscounts: false, shippingDiscounts: true });
    // outside the window: nothing
    const c2 = ++seq; await paid(c2, [line("MAL-OLM-50ML", "45.00")]); const id2 = await local(c2);
    await q("INSERT INTO customer_birthdays (customer_id, birth_month, birth_day) VALUES ($1, 7, 20)", [id2]);
    await runBirthdayRewards({ transactor, gateway: gw(), now: () => now });
    expect(await q("SELECT 1 FROM birthday_grants WHERE customer_id=$1", [id2])).toHaveLength(0);
  });
});
