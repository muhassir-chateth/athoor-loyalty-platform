/**
 * THE ATHOOR PRIVILEGE V4.0 — mark the birthday reward as redeemed after a paid order.
 *
 * The account card (`sections/athoor-privilege-v4.liquid`, already live) hides the
 * birthday code once `loyalty.birthday_reward.delivery_status` is "used". Until now
 * only the complimentary-delivery release (off) wrote that status, so a member who
 * had used their code still saw it until the 30-day window ended.
 *
 * WHEN IT IS MARKED (confirmed eligible order only):
 *   - the topic is `orders/paid` (HMAC-verified and deduplicated upstream), never
 *     `orders/create`, so an unpaid or abandoned checkout changes nothing;
 *   - the order's customer is the member who owns the stored reward;
 *   - one of the order's applied discount codes is EXACTLY that member's stored code.
 *     Shopify only accepts the code on an eligible basket (one full-price 50ml single,
 *     £45 minimum, this customer only), so an accepted code on a paid order is the
 *     confirmation. A different member's code, or another BDAY- string, changes nothing.
 *
 * DUPLICATES: a replayed webhook finds the state already "used" for the same order
 * and writes nothing. A second order cannot redeem again (Shopify refuses the code).
 *
 * CANCELLATIONS AND REFUNDS (approved rule, as `deliveryDecision`): an order that used
 * the code uses it up, even if later cancelled or refunded, because Shopify does not
 * hand a used single-use code back. The card therefore stays hidden. Points and circle
 * spend are still settled by the existing V4 refund/cancellation handlers.
 *
 * A NEW YEAR'S GRANT overwrites the state with a fresh one, so next year's card shows.
 */
import type { BirthdayRewardState } from "./v4BirthdayDelivery.js";

export interface PaidOrderEvidence {
  shopifyCustomerId: string;
  orderId: string;
  codes: string[];
}

/** Cheap pre-filter on the `orders/paid` payload: a numeric customer and at least one BDAY- code. */
export function birthdayCodeOnPaidOrder(payload: unknown): PaidOrderEvidence | null {
  const p = (payload ?? {}) as Record<string, unknown>;
  const customer = (p.customer ?? {}) as Record<string, unknown>;
  const shopifyCustomerId = customer.id == null ? "" : String(customer.id);
  const orderId = p.id == null ? "" : String(p.id);
  if (!/^\d+$/.test(shopifyCustomerId) || !/^\d+$/.test(orderId)) return null;
  const codes = Array.isArray(p.discount_codes)
    ? (p.discount_codes as Array<Record<string, unknown> | null>).map((d) => String(d?.code ?? "").trim()).filter(Boolean)
    : [];
  return codes.some((c) => c.toUpperCase().startsWith("BDAY-")) ? { shopifyCustomerId, orderId, codes } : null;
}

export type RedemptionDecision = "redeem" | "already" | "not_theirs";

/** Pure: does this paid order redeem the member's own stored birthday code? */
export function redemptionDecision(state: BirthdayRewardState | null, order: PaidOrderEvidence): RedemptionDecision {
  if (!state || typeof state.code !== "string" || state.code.trim() === "") return "not_theirs";
  const code = state.code.trim().toUpperCase();
  if (!order.codes.some((c) => c.trim().toUpperCase() === code)) return "not_theirs";
  return state.delivery_status === "used" ? "already" : "redeem";
}

export interface BirthdayRedemptionGateway {
  readState(shopifyCustomerId: string): Promise<BirthdayRewardState | null>;
  writeState(shopifyCustomerId: string, state: BirthdayRewardState): Promise<void>;
}

export async function markBirthdayRedeemed(
  gw: BirthdayRedemptionGateway,
  order: PaidOrderEvidence,
  now: Date = new Date(),
): Promise<RedemptionDecision> {
  const state = await gw.readState(order.shopifyCustomerId);
  const decision = redemptionDecision(state, order);
  if (decision === "redeem" && state) {
    await gw.writeState(order.shopifyCustomerId, {
      ...state,
      delivery_status: "used",
      redeemed_at: now.toISOString(),
      redeemed_order_id: order.orderId,
    });
  }
  return decision;
}

type Requester = (query: string, variables: Record<string, unknown>) => Promise<{ data?: unknown; errors?: unknown }>;

export function shopifyBirthdayRedemptionGateway(request: Requester): BirthdayRedemptionGateway {
  return {
    async readState(id) {
      if (!/^\d+$/.test(id)) return null;
      const r = await request(`query($id: ID!){ customer(id: $id){ metafield(namespace: "loyalty", key: "birthday_reward"){ value } } }`, { id: `gid://shopify/Customer/${id}` });
      if (r.errors) throw new Error("Shopify: " + JSON.stringify(r.errors).slice(0, 300));
      const value = (r.data as { customer?: { metafield?: { value?: string } | null } | null })?.customer?.metafield?.value;
      if (!value) return null;
      try { return JSON.parse(value) as BirthdayRewardState; } catch { return null; }
    },
    async writeState(id, state) {
      const r = await request(`mutation($m:[MetafieldsSetInput!]!){ metafieldsSet(metafields:$m){ userErrors{ message } } }`,
        { m: [{ ownerId: `gid://shopify/Customer/${id}`, namespace: "loyalty", key: "birthday_reward", type: "json", value: JSON.stringify(state) }] });
      if (r.errors) throw new Error("Shopify: " + JSON.stringify(r.errors).slice(0, 300));
      const errs = (r.data as { metafieldsSet?: { userErrors?: Array<{ message: string }> } })?.metafieldsSet?.userErrors ?? [];
      if (errs.length) throw new Error("metafieldsSet: " + errs.map((e) => e.message).join("; "));
    },
  };
}
