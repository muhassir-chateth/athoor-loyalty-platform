/**
 * THE ATHOOR PRIVILEGE V4.0 — redemption (owner specification v4.0 §7).
 *
 *   £5  = 100 new points, on at least £45 of eligible single bottles
 *   £10 = 200 new points, on at least £90 of eligible single bottles
 *   one reward per order (cap £10); bundles, sale items, gift cards, samples,
 *   shipping and unconfigured products are excluded from the threshold and the
 *   discount; no stacking with ATHOOR15 or any other order/product discount.
 *
 * Enforcement is Shopify-native (no checkout customisation on Basic):
 *   - customerGets.items = the single-bottle variants only (bundles excluded),
 *     minus any variant currently marked down (compare-at above price)
 *   - minimumRequirement.subtotal = £45 / £90 — counted on those items
 *   - combinesWith = shipping only (the delivery privilege may still apply)
 *   - customer-bound, single use
 * A fixed amount is allocated by Shopify across the entitled lines in proportion
 * to their price. With the configured prices (£50 / £45 / £45) that allocation
 * can never take a line below its floor (£42 / £40): at the minimum subtotal the
 * largest share is £5.56 off £50 (floor allows £8) and exactly £5.00 off £45
 * (floor allows £5). verifyFloorSafety() re-proves this from the catalogue.
 *
 * Points are spent from V4 lots only, atomically and exactly once per
 * idempotency key. A Shopify failure restores the points once.
 */
import type { LedgerRepository, Queryable } from "../ledger/repository.js";
import { consumeLotsFifo, computeSpendableBalance } from "../ledger/balance.js";
import { generateCandidateCode } from "../redemption/discountCodeFormat.js";
import { catalogue, rewards } from "./policy.js";
import { V4_RULES } from "./ruleVersion.js";

export type V4RewardAmount = 500 | 1000;
export const V4_REWARD_IDS: Record<V4RewardAmount, string> = { 500: "v4_reward_5", 1000: "v4_reward_10" };
export const V4_SPEND_REASON = "v4_reward_redemption" as const;
export const V4_REDEMPTION_FAILED_REASON = "v4_redemption_failed_reversal" as const;

/** Single-bottle rules (those with a floor) — the only lines a V4 reward may discount. */
export const singleBottleRules = Object.values(catalogue).filter((r) => r.floor !== null);

/** Proves proportional allocation at the minimum subtotal cannot breach any floor. */
export function verifyFloorSafety(): boolean {
  for (const [amount, reward] of Object.entries(rewards)) {
    for (const rule of singleBottleRules) {
      const maxShare = (rule.price * Number(amount)) / reward.minimum;
      if (maxShare > rule.price - rule.floor! + 1e-9) return false;
    }
  }
  return true;
}

export class V4RedemptionError extends Error {
  constructor(readonly code: "invalid_amount" | "insufficient_points" | "no_eligible_products" | "customer_not_found" | "code_not_issued", message?: string) {
    super(message ?? code);
    this.name = "V4RedemptionError";
  }
}

export interface EligibleVariant { gid: string; sku: string }
export interface V4DiscountGateway {
  /** Current single-bottle variants by SKU (excluding any marked-down variant). */
  eligibleVariants(skus: readonly string[]): Promise<EligibleVariant[]>;
  /** Creates the native Shopify code. Returns the discount node id. */
  createCode(input: { code: string; customerGid: string; amountGbp: string; minimumGbp: string; variantGids: string[]; title: string }): Promise<string>;
}
export interface V4RedeemDeps {
  repo: LedgerRepository;
  transactor: { transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> };
  gateway: V4DiscountGateway;
  random?: (max: number) => number;
}
export interface V4RedeemResult {
  redemptionId: string; status: "issued" | "replayed"; code: string | null;
  amountPence: number; points: number; minimumPence: number;
}

export async function redeemV4(customerId: string, amount: number, idempotencyKey: string, deps: V4RedeemDeps): Promise<V4RedeemResult> {
  if (amount !== 500 && amount !== 1000) throw new V4RedemptionError("invalid_amount");
  const reward = rewards[amount];
  const rewardId = V4_REWARD_IDS[amount];
  const key = idempotencyKey.trim().slice(0, 200);
  if (!key) throw new V4RedemptionError("invalid_amount", "An idempotency key is required.");

  // (1) Spend atomically from V4 lots.
  const spent = await deps.transactor.transaction(async (tx) => {
    const c = await tx.query<{ shopify_customer_id: string }>(
      `SELECT shopify_customer_id::text FROM customers WHERE id = $1 FOR UPDATE`, [customerId]);
    const shopifyId = c.rows[0]?.shopify_customer_id;
    if (!shopifyId) throw new V4RedemptionError("customer_not_found");
    const existing = await tx.query<{ id: string; status: string; code: string | null }>(
      `SELECT r.id, r.status, d.code FROM redemptions r LEFT JOIN discount_codes d ON d.redemption_id = r.id
        WHERE r.customer_id = $1 AND r.idempotency_key = $2`, [customerId, key]);
    if (existing.rows[0]) return { replay: existing.rows[0], shopifyId };
    const available = await computeSpendableBalance(customerId, tx, new Date(), "v4");
    if (available < reward.points) throw new V4RedemptionError("insufficient_points");
    await consumeLotsFifo(customerId, reward.points, tx, new Date(), "v4");
    const ins = await tx.query<{ id: string }>(
      `INSERT INTO redemptions (customer_id, reward_id, points_spent, value_gbp, status, idempotency_key)
       VALUES ($1, $2, $3, $4, 'pending_code', $5) RETURNING id`,
      [customerId, rewardId, reward.points, (amount / 100).toFixed(2), key]);
    const redemptionId = ins.rows[0]!.id;
    await deps.repo.append({ customerId, entryType: "spend", points: -reward.points, reason: V4_SPEND_REASON, redemptionId, sourceEventId: null }, tx);
    return { redemptionId, shopifyId };
  });
  if ("replay" in spent && spent.replay) {
    return { redemptionId: spent.replay.id, status: "replayed", code: spent.replay.code, amountPence: amount, points: reward.points, minimumPence: reward.minimum };
  }
  const redemptionId = (spent as { redemptionId: string }).redemptionId;

  // (2) Mint the native Shopify code; restore the points exactly once on failure.
  try {
    const variants = await deps.gateway.eligibleVariants(singleBottleRules.map((r) => r.sku));
    if (variants.length === 0) throw new V4RedemptionError("no_eligible_products");
    const code = generateCandidateCode(deps.random);
    const discountId = await deps.gateway.createCode({
      code, customerGid: `gid://shopify/Customer/${spent.shopifyId}`,
      amountGbp: (amount / 100).toFixed(2), minimumGbp: (reward.minimum / 100).toFixed(2),
      variantGids: variants.map((v) => v.gid), title: `Athoor Privilege £${amount / 100} reward ${code}`,
    });
    await deps.transactor.transaction(async (tx) => {
      const d = await tx.query<{ id: string }>(
        `INSERT INTO discount_codes (redemption_id, code, shopify_discount_id, amount_off_gbp) VALUES ($1, $2, $3, $4) RETURNING id`,
        [redemptionId, code, Number(discountId.split("/").pop()) || null, (amount / 100).toFixed(2)]);
      await tx.query(`UPDATE redemptions SET status = 'issued', discount_code_id = $2 WHERE id = $1`, [redemptionId, d.rows[0]!.id]);
    });
    return { redemptionId, status: "issued", code, amountPence: amount, points: reward.points, minimumPence: reward.minimum };
  } catch (err) {
    await deps.transactor.transaction(async (tx) => {
      const r = await tx.query(`UPDATE redemptions SET status = 'failed' WHERE id = $1 AND status = 'pending_code' RETURNING id`, [redemptionId]);
      if ((r.rowCount ?? r.rows.length) === 0) return;
      const entry = await deps.repo.append({ customerId, entryType: "adjust", points: reward.points, reason: V4_REDEMPTION_FAILED_REASON, redemptionId, sourceEventId: null }, tx);
      await tx.query(
        `INSERT INTO point_lots (customer_id, ledger_entry_id, original_points, remaining_points, earned_at, expires_at, rule_version)
         VALUES ($1, $2, $3, $3, $4, NULL, $5)`, [customerId, entry.id, reward.points, entry.createdAt, V4_RULES]);
    });
    if (err instanceof V4RedemptionError) throw err;
    throw new V4RedemptionError("code_not_issued", err instanceof Error ? err.message : String(err));
  }
}

/** Shopify Admin GraphQL gateway for V4 codes. */
type Requester = (query: string, variables: Record<string, unknown>) => Promise<{ data?: unknown; errors?: unknown }>;
export function shopifyV4Gateway(request: Requester): V4DiscountGateway {
  return {
    async eligibleVariants(skus) {
      const q = skus.map((s) => `sku:${JSON.stringify(s)}`).join(" OR ");
      const r = await request(`query($q: String!) { productVariants(first: 20, query: $q) { nodes { id sku price compareAtPrice product { status } } } }`, { q });
      const nodes = ((r.data as { productVariants?: { nodes?: Array<{ id: string; sku: string | null; price: string; compareAtPrice: string | null; product: { status: string } }> } })?.productVariants?.nodes) ?? [];
      return nodes
        .filter((n) => n.sku && skus.includes(n.sku) && n.product.status === "ACTIVE")
        .filter((n) => !(n.compareAtPrice && Number(n.compareAtPrice) > Number(n.price)))
        .map((n) => ({ gid: n.id, sku: n.sku! }));
    },
    async createCode(input) {
      const r = await request(
        `mutation($d: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $d) { codeDiscountNode { id } userErrors { field message } } }`,
        { d: buildV4DiscountInput(input) });
      const p = (r.data as { discountCodeBasicCreate?: { codeDiscountNode?: { id: string } | null; userErrors?: Array<{ message: string }> } })?.discountCodeBasicCreate;
      if (!p?.codeDiscountNode || (p.userErrors?.length ?? 0) > 0) {
        throw new Error(`discountCodeBasicCreate: ${(p?.userErrors ?? []).map((e) => e.message).join("; ") || JSON.stringify(r.errors ?? r.data)}`);
      }
      return p.codeDiscountNode.id;
    },
  };
}

export function buildV4DiscountInput(input: { code: string; customerGid: string; amountGbp: string; minimumGbp: string; variantGids: string[]; title: string }) {
  return {
    title: input.title,
    code: input.code,
    startsAt: new Date().toISOString(),
    usageLimit: 1,
    appliesOncePerCustomer: true,
    context: { customers: { add: [input.customerGid] } },
    combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: true },
    minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: input.minimumGbp } },
    customerGets: {
      value: { discountAmount: { amount: input.amountGbp, appliesOnEachItem: false } },
      items: { products: { productVariantsToAdd: input.variantGids } },
    },
  };
}
