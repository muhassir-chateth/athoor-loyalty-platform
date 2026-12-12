/**
 * THE ATHOOR PRIVILEGE V4.0 — earning lifecycle (owner specification v4.0 §6, §8, §9, §10).
 *
 *  orders/paid  → recordV4PaidOrder: compute the product-specific earning with the
 *                 tier multiplier held before the order, store it as PENDING.
 *                 Tier spend counts immediately (lifetime, never lowered).
 *  maturity     → runV4Maturity: once Shopify shows the order delivered and the
 *                 30-day return window after delivery has passed, credit the
 *                 refund-adjusted target exactly once as a non-expiring V4 lot,
 *                 then decide the referral (50 points, no multiplier).
 *  refunds      → settleV4Refund: cumulative targets from refunds.ts; pending
 *                 earnings shrink, matured earnings are reversed only from the
 *                 customer's available V4 points (never a debt), and loyalty
 *                 points spent on refunded merchandise are restored once.
 *  cancellation → settleV4Cancellation: pending earning voided; matured earning
 *                 reversed as above; the full reward restored once.
 *
 * Every step is idempotent: replays converge on the same stored targets.
 */
import type { LedgerRepository, Queryable } from "../ledger/repository.js";
import { pendingPoints, tierFromLegacy, type Tier } from "./policy.js";
import { refundTargets, type RefundLine } from "./refunds.js";
import { referralReview } from "./communications.js";
import { V4_RULES } from "./ruleVersion.js";
import type { V4OrderInputs } from "./v4Order.js";

export const V4_EARN_REASON = "v4_paid_order" as const;
export const V4_REFERRAL_REASON = "v4_referral_first_order" as const;
export const V4_REVERSAL_REASON = "v4_refund_reversal" as const;
export const V4_RESTORE_REASON = "v4_reward_restored" as const;
export const V4_REFERRAL_POINTS = 50 as const;
/** Days after verified delivery before points become available (30-day returns). */
export const V4_RETURN_WINDOW_DAYS = 30 as const;
const DAY_MS = 86_400_000;

/** Earning target for an order; 0 for non-GBP, promotional or unconfigured baskets. */
export function v4OrderTarget(inputs: V4OrderInputs, legacyTier: string): number {
  if (inputs.basket.currency !== "GBP") return 0;
  const tier: Tier = tierFromLegacy[legacyTier] ?? "Bronze";
  return pendingPoints(inputs.basket, tier, inputs.paid);
}

export interface RecordV4Input {
  customerId: string;
  shopifyOrderId: number;
  legacyTier: string;
  inputs: V4OrderInputs;
}

/** Inserts the pending V4 order. Returns null when it was already recorded (replay). */
export async function recordV4PaidOrder(tx: Queryable, input: RecordV4Input): Promise<{ target: number; firstOrder: boolean } | null> {
  const prior = await tx.query<{ n: string }>(
    `SELECT (SELECT count(*) FROM v4_orders WHERE customer_id = $1)
          + (SELECT count(*) FROM ledger_entries WHERE customer_id = $1 AND entry_type = 'earn_order') AS n`,
    [input.customerId],
  );
  const firstOrder = Number(prior.rows[0]?.n ?? 0) === 0;
  const target = v4OrderTarget(input.inputs, input.legacyTier);
  const { basket, paid } = input.inputs;
  // Only V4 rewards (£5 / £10 from new points) are restored by this module. A
  // legacy reward code used after cutover keeps its legacy terms; the order still
  // earns on its actual paid value.
  const v4Reward = input.inputs.rewardPence === 500 || input.inputs.rewardPence === 1000;
  const reward = v4Reward ? input.inputs.reward : paid.map(() => 0);
  const rewardPence = v4Reward ? input.inputs.rewardPence : 0;
  const allocations: RefundLine[] = paid.map((p, i) => ({ paid: p, reward: reward[i]!, refundedPaid: 0, refundedReward: 0 }));
  const inserted = await tx.query(
    `INSERT INTO v4_orders
       (shopify_order_id, customer_id, tier, basket, original_paid, reward_pence, net_pence,
        first_order, target_points, allocations, paid_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (shopify_order_id) DO NOTHING
     RETURNING shopify_order_id`,
    [
      input.shopifyOrderId, input.customerId, tierFromLegacy[input.legacyTier] ?? "Bronze",
      JSON.stringify(basket), JSON.stringify(paid), rewardPence, input.inputs.netPence,
      firstOrder, target, JSON.stringify({ lines: allocations, refunds: [] }), input.inputs.paidAt,
    ],
  );
  if ((inserted.rowCount ?? inserted.rows.length) === 0) return null;
  return { target, firstOrder };
}

/** Appends a positive V4 credit and its non-expiring V4 lot (V4 §3: no expiry without an approved policy). */
async function creditV4(repo: LedgerRepository, tx: Queryable, customerId: string, points: number, entryType: "earn_order" | "earn_referral" | "adjust", reason: string, orderReference: number | null) {
  const entry = await repo.append({ customerId, entryType, points, reason, orderReference, sourceEventId: null }, tx);
  await tx.query(
    `INSERT INTO point_lots (customer_id, ledger_entry_id, original_points, remaining_points, earned_at, expires_at, rule_version)
     VALUES ($1, $2, $3, $3, $4, NULL, $5)`,
    [customerId, entry.id, points, entry.createdAt, V4_RULES],
  );
  return entry;
}

/** Removes up to `points` from the customer's available V4 lots (FIFO); returns the amount removed. */
async function reverseV4(repo: LedgerRepository, tx: Queryable, customerId: string, points: number, orderReference: number): Promise<number> {
  const lots = await tx.query<{ id: string; remaining_points: string }>(
    `SELECT id, remaining_points FROM point_lots
      WHERE customer_id = $1 AND rule_version = $2 AND remaining_points > 0
      ORDER BY earned_at ASC, ctid ASC FOR UPDATE`,
    [customerId, V4_RULES],
  );
  let outstanding = points;
  for (const lot of lots.rows) {
    if (outstanding <= 0) break;
    const take = Math.min(Number(lot.remaining_points), outstanding);
    await tx.query(`UPDATE point_lots SET remaining_points = remaining_points - $1 WHERE id = $2`, [take, lot.id]);
    outstanding -= take;
  }
  const removed = points - outstanding;
  if (removed > 0) {
    await repo.append({ customerId, entryType: "clawback", points: -removed, reason: V4_REVERSAL_REASON, orderReference, sourceEventId: null }, tx);
  }
  return removed;
}

interface V4OrderRow {
  shopify_order_id: string; customer_id: string; tier: Tier; basket: V4OrderInputs["basket"];
  original_paid: number[]; reward_pence: number; net_pence: number; first_order: boolean;
  target_points: number; restore_target: number; credited_points: number; restored_points: number;
  unrecovered_points: number; allocations: { lines: RefundLine[]; refunds: string[] };
  status: "pending" | "matured" | "void"; delivered_at: Date | null; matures_at: Date | null;
  returned_or_disputed: boolean;
}

/** Brings ledger effects in line with the stored targets (credits/reversals/restores), once. */
async function applyTargets(repo: LedgerRepository, tx: Queryable, row: V4OrderRow): Promise<void> {
  const orderId = Number(row.shopify_order_id);
  // Restore points spent on refunded merchandise (pending or matured).
  const restoreDelta = row.restore_target - row.restored_points;
  if (restoreDelta > 0) {
    await creditV4(repo, tx, row.customer_id, restoreDelta, "adjust", V4_RESTORE_REASON, orderId);
    row.restored_points += restoreDelta;
  }
  if (row.status === "matured") {
    const over = row.credited_points - row.target_points - row.unrecovered_points;
    if (over > 0) {
      const removed = await reverseV4(repo, tx, row.customer_id, over, orderId);
      row.credited_points -= removed;
      row.unrecovered_points += over - removed;
    }
  }
  await tx.query(
    `UPDATE v4_orders SET credited_points = $2, restored_points = $3, unrecovered_points = $4,
            target_points = $5, restore_target = $6, allocations = $7, status = $8,
            returned_or_disputed = $9, updated_at = now()
      WHERE shopify_order_id = $1`,
    [orderId, row.credited_points, row.restored_points, row.unrecovered_points, row.target_points,
      row.restore_target, JSON.stringify(row.allocations), row.status, row.returned_or_disputed],
  );
}

/**
 * Refunded or cancelled merchandise no longer counts as qualifying spend (V4 §9).
 * The achieved tier is NOT lowered (owner direction: lifetime qualification, no
 * downgrades) — see the decision register for the refund/fraud exception.
 */
async function reduceQualifyingSpend(tx: Queryable, customerId: string, pence: number): Promise<void> {
  if (pence <= 0) return;
  await tx.query(
    `UPDATE customers SET lifetime_spend_gbp = GREATEST(0, lifetime_spend_gbp - $2), updated_at = now() WHERE id = $1`,
    [customerId, pence / 100]);
}

async function lockOrder(tx: Queryable, orderId: number): Promise<V4OrderRow | undefined> {
  const r = await tx.query<V4OrderRow>(`SELECT * FROM v4_orders WHERE shopify_order_id = $1 FOR UPDATE`, [orderId]);
  return r.rows[0];
}

export interface RefundPayloadLike {
  id?: number | string;
  order_id?: number | string;
  transactions?: Array<{ kind?: string; status?: string; amount?: string | number }> | null;
  refund_shipping_lines?: Array<{ subtotal_amount_set?: { shop_money?: { amount?: string | number } } }> | null;
  order_adjustments?: Array<{ kind?: string; amount?: string | number; tax_amount?: string | number }> | null;
  refund_line_items?: Array<{ line_item_id?: number | string; quantity?: number; subtotal?: string | number; subtotal_set?: { presentment_money?: { amount?: string | number } } }> | null;
}

/** Applies one refunds/create to a V4 order. Returns null when the order is not a V4 order. */
export async function settleV4Refund(repo: LedgerRepository, tx: Queryable, refund: RefundPayloadLike): Promise<{ customerId: string; unknownLines?: number } | null> {
  const orderId = Number(refund.order_id);
  if (!Number.isSafeInteger(orderId)) return null;
  const row = await lockOrder(tx, orderId);
  if (!row) return null;
  const refundId = String(refund.id ?? "");
  if (refundId && row.allocations.refunds.includes(refundId)) return { customerId: row.customer_id };
  const lines = row.allocations.lines.map((l) => ({ ...l }));
  let touched = false;
  let unknownLines = 0;
  for (const r of refund.refund_line_items ?? []) {
    const index = row.basket.lines.findIndex((l) => l.lineItemId === String(r.line_item_id));
    if (index < 0) { unknownLines += 1; continue; }
    const line = lines[index]!;
    const item = row.basket.lines[index]!;
    const qty = Math.max(0, Math.min(Number(r.quantity ?? 0), item.quantity));
    const amount = Math.round(Number(r.subtotal_set?.presentment_money?.amount ?? r.subtotal ?? 0) * 100);
    line.refundedPaid = Math.min(line.paid, line.refundedPaid + Math.max(0, amount));
    line.refundedReward = Math.min(line.reward, line.refundedReward + Math.floor((line.reward * qty) / item.quantity));
    touched = true;
  }
  // Money refunded beyond the listed line items and shipping (an amount-only
  // refund) is spread over the remaining paid merchandise in proportion.
  const pence = (v: unknown) => { const n = Math.round(Number(v ?? 0) * 100); return Number.isFinite(n) ? Math.abs(n) : 0; };
  const money = (refund.transactions ?? []).filter((t) => (t.kind ?? "").toLowerCase() === "refund" && (t.status ?? "success").toLowerCase() === "success").reduce((a, t) => a + pence(t.amount), 0);
  const listed = (refund.refund_line_items ?? []).reduce((a, r) => a + pence(r.subtotal_set?.presentment_money?.amount ?? r.subtotal), 0);
  const shipping = (refund.refund_shipping_lines ?? []).reduce((a, l) => a + pence(l.subtotal_amount_set?.shop_money?.amount), 0)
    + (refund.order_adjustments ?? []).filter((a) => (a.kind ?? "").toLowerCase() === "shipping_refund").reduce((a, x) => a + pence(x.amount) + pence(x.tax_amount), 0);
  let extra = Math.max(0, money - listed - shipping);
  const open = lines.map((l) => Math.max(0, l.paid - l.refundedPaid));
  const openTotal = open.reduce((a, b) => a + b, 0);
  if (extra > 0 && openTotal > 0) {
    extra = Math.min(extra, openTotal);
    let given = 0;
    lines.forEach((l, i) => {
      const share = i === lines.length - 1 ? extra - given : Math.floor((extra * open[i]!) / openTotal);
      const take = Math.min(open[i]!, share); l.refundedPaid += take; given += take;
    });
    touched = true;
  }
  if (refundId) row.allocations.refunds.push(refundId);
  const before = row.allocations.lines.reduce((a, l) => a + l.refundedPaid, 0);
  const after = lines.reduce((a, l) => a + l.refundedPaid, 0);
  if (touched) await reduceQualifyingSpend(tx, row.customer_id, after - before);
  if (touched) {
    const basket = { ...row.basket, otherPromotion: row.basket.otherPromotion };
    const targets = refundTargets(basket, row.tier, lines);
    row.allocations.lines = lines;
    row.target_points = row.basket.currency === "GBP" ? targets.retainedEarned : 0;
    row.restore_target = Math.max(row.restore_target, targets.spentToRestore);
    row.returned_or_disputed = true;
  }
  await applyTargets(repo, tx, row);
  return { customerId: row.customer_id, unknownLines };
}

/** Applies orders/cancelled to a V4 order: earning voided, the order's reward restored once. */
export async function settleV4Cancellation(repo: LedgerRepository, tx: Queryable, orderIdRaw: unknown): Promise<{ customerId: string } | null> {
  const orderId = Number(orderIdRaw);
  if (!Number.isSafeInteger(orderId)) return null;
  const row = await lockOrder(tx, orderId);
  if (!row) return null;
  if (row.status === "void") return { customerId: row.customer_id };
  const refunded = row.allocations.lines.reduce((a, l) => a + l.refundedPaid, 0);
  await reduceQualifyingSpend(tx, row.customer_id, row.net_pence - refunded);
  row.allocations.lines = row.allocations.lines.map((l) => ({ ...l, refundedPaid: l.paid, refundedReward: l.reward }));
  row.target_points = 0;
  row.restore_target = Math.max(row.restore_target, Math.floor(row.reward_pence / 5));
  row.returned_or_disputed = true;
  if (row.status === "pending") row.status = "void";
  await applyTargets(repo, tx, row);
  return { customerId: row.customer_id };
}

/** Delivery evidence from Shopify for one order. */
export interface DeliveryEvidence { deliveredAt: Date | null; cancelled: boolean }
export interface MaturityDeps {
  repo: LedgerRepository;
  transactor: { transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> };
  /** Reads the order's fulfilment state from Shopify (Admin API, read_orders). */
  delivery: (shopifyOrderId: string) => Promise<DeliveryEvidence>;
  now?: () => Date;
}
export interface MaturityResult { checked: number; delivered: number; matured: number; referrals: Record<string, number>; credited: string[] }

/** London calendar month key, e.g. "2026-12". */
function londonMonth(d: Date): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit" })
    .format(d).split("/").reverse().join("-");
}

export async function runV4Maturity(deps: MaturityDeps, limit = 200): Promise<MaturityResult> {
  const now = deps.now ? deps.now() : new Date();
  const result: MaturityResult = { checked: 0, delivered: 0, matured: 0, referrals: {}, credited: [] };
  const pending = await deps.transactor.transaction((tx) =>
    tx.query<{ shopify_order_id: string; delivered_at: Date | null }>(
      `SELECT shopify_order_id, delivered_at FROM v4_orders WHERE status = 'pending' ORDER BY paid_at ASC LIMIT $1`, [limit]));
  for (const p of pending.rows) {
    result.checked += 1;
    let deliveredAt = p.delivered_at;
    if (!deliveredAt) {
      const ev = await deps.delivery(p.shopify_order_id);
      if (ev.cancelled || !ev.deliveredAt) continue; // no verified delivery: stays pending
      deliveredAt = ev.deliveredAt;
      await deps.transactor.transaction((tx) => tx.query(
        `UPDATE v4_orders SET delivered_at = $2, matures_at = $3, delivery_source = 'shopify', updated_at = now()
          WHERE shopify_order_id = $1 AND status = 'pending' AND delivered_at IS NULL`,
        [p.shopify_order_id, deliveredAt, new Date(deliveredAt!.getTime() + V4_RETURN_WINDOW_DAYS * DAY_MS)]));
      result.delivered += 1;
    }
    if (deliveredAt.getTime() + V4_RETURN_WINDOW_DAYS * DAY_MS > now.getTime()) continue;
    await deps.transactor.transaction(async (tx) => {
      const row = await lockOrder(tx, Number(p.shopify_order_id));
      if (!row || row.status !== "pending") return;
      row.status = "matured";
      if (row.target_points > 0) {
        await creditV4(deps.repo, tx, row.customer_id, row.target_points, "earn_order", V4_EARN_REASON, Number(row.shopify_order_id));
        row.credited_points = row.target_points;
        result.credited.push(row.customer_id);
      }
      await applyTargets(deps.repo, tx, row);
      result.matured += 1;
      if (row.first_order) {
        const decision = await decideReferral(deps.repo, tx, row, deliveredAt!, now);
        if (decision) {
          result.referrals[decision.decision] = (result.referrals[decision.decision] ?? 0) + 1;
          if (decision.decision === "credited") result.credited.push(decision.referrerId);
        }
      }
    });
  }
  return result;
}

async function decideReferral(repo: LedgerRepository, tx: Queryable, row: V4OrderRow, deliveredAt: Date, now: Date) {
  const ref = await tx.query<{ referred_by: string | null }>(`SELECT referred_by FROM customers WHERE id = $1`, [row.customer_id]);
  const referrerId = ref.rows[0]?.referred_by;
  if (!referrerId) return null;
  // A legacy-recorded referral is settled under its original terms at payment (D-4).
  const kind = await tx.query<{ signup_rewarded: boolean }>(
    `SELECT signup_rewarded FROM referrals WHERE referred_id = $1 ORDER BY created_at ASC, id ASC LIMIT 1`, [row.customer_id]);
  if (kind.rows[0]?.signup_rewarded === true) return null;
  const previously = await tx.query(`SELECT 1 FROM v4_referral_reviews WHERE referred_customer_id = $1`, [row.customer_id]);
  if ((previously.rowCount ?? previously.rows.length) > 0) return null;
  const month = londonMonth(now);
  const credited = await tx.query<{ decided_at: Date }>(
    `SELECT decided_at FROM v4_referral_reviews WHERE referrer_id = $1 AND decision = 'credited' AND decided_at > now() - interval '40 days'`,
    [referrerId]);
  const thisMonth = credited.rows.filter((r) => londonMonth(new Date(r.decided_at)) === month).length;
  const review = referralReview({
    netPence: row.net_pence - row.allocations.lines.reduce((s, l) => s + l.refundedPaid, 0),
    deliveredAt: deliveredAt.getTime(), now: now.getTime(), paid: true,
    returnedOrDisputed: row.returned_or_disputed, firstEligibleOrder: row.first_order,
    independentCustomer: referrerId !== row.customer_id, previouslyCredited: false,
    successfulThisCalendarMonth: thisMonth,
  });
  if (review === "pending") return null;
  const decision = review === "eligible_for_50_points" ? "credited" : review === "manual_review" ? "manual_review" : "ineligible";
  if (decision === "credited") {
    await creditV4(repo, tx, referrerId, V4_REFERRAL_POINTS, "earn_referral", V4_REFERRAL_REASON, Number(row.shopify_order_id));
  }
  await tx.query(
    `INSERT INTO v4_referral_reviews (referred_customer_id, referrer_id, shopify_order_id, decision, points)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (referred_customer_id) DO NOTHING`,
    [row.customer_id, referrerId, row.shopify_order_id, decision, decision === "credited" ? V4_REFERRAL_POINTS : 0]);
  return { decision, referrerId };
}

/** Member-facing V4 summary: available new points, pending, legacy entitlement. */
export interface V4Summary {
  ruleVersion: typeof V4_RULES;
  availableNewPoints: number;
  pendingPoints: number;
  legacyPoints: number;
}
export async function v4Summary(db: Queryable, customerId: string, asOf: Date = new Date()): Promise<V4Summary> {
  const r = await db.query<{ v4: string; legacy: string; pending: string }>(
    `SELECT
       COALESCE((SELECT sum(remaining_points) FROM point_lots WHERE customer_id = $1 AND rule_version = $2 AND remaining_points > 0), 0)::text AS v4,
       COALESCE((SELECT sum(remaining_points) FROM point_lots WHERE customer_id = $1 AND rule_version IS NULL AND remaining_points > 0
                   AND (expires_at IS NULL OR expires_at > $3)), 0)::text AS legacy,
       COALESCE((SELECT sum(target_points) FROM v4_orders WHERE customer_id = $1 AND status = 'pending'), 0)::text AS pending`,
    [customerId, V4_RULES, asOf]);
  const row = r.rows[0];
  return { ruleVersion: V4_RULES, availableNewPoints: Number(row?.v4 ?? 0), pendingPoints: Number(row?.pending ?? 0), legacyPoints: Number(row?.legacy ?? 0) };
}

/**
 * Authorised manual delivery confirmation (owner decision D-10). Used only when
 * neither the carrier nor Shopify reports delivery. Never assumes delivery from
 * dispatch time. Points still mature only after the 30-day return window.
 */
export async function confirmV4DeliveryManually(
  db: Queryable, shopifyOrderId: string, deliveredAt: Date, confirmedBy: string, now: Date = new Date(),
): Promise<"confirmed" | "not_found" | "already_delivered" | "invalid_date"> {
  if (!/^\d{1,20}$/.test(shopifyOrderId)) return "not_found";
  if (Number.isNaN(deliveredAt.getTime()) || deliveredAt.getTime() > now.getTime()) return "invalid_date";
  const r = await db.query<{ status: string; delivered_at: Date | null; paid_at: Date }>(
    `SELECT status, delivered_at, paid_at FROM v4_orders WHERE shopify_order_id = $1`, [shopifyOrderId]);
  const row = r.rows[0];
  if (!row || row.status === "void") return "not_found";
  if (row.delivered_at) return "already_delivered";
  if (deliveredAt.getTime() < new Date(row.paid_at).getTime()) return "invalid_date";
  const u = await db.query(
    `UPDATE v4_orders SET delivered_at = $2, matures_at = $3, delivery_source = 'manual', delivery_confirmed_by = $4, updated_at = now()
      WHERE shopify_order_id = $1 AND status = 'pending' AND delivered_at IS NULL RETURNING 1`,
    [shopifyOrderId, deliveredAt, new Date(deliveredAt.getTime() + V4_RETURN_WINDOW_DAYS * DAY_MS), confirmedBy.slice(0, 120)]);
  return (u.rowCount ?? u.rows.length) > 0 ? "confirmed" : "already_delivered";
}
