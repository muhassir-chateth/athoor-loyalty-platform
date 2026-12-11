/**
 * THE ATHOOR PRIVILEGE — Discovery Privilege: complimentary sample rules.
 *
 * INACTIVE BY DESIGN. Samples are out of stock, so this module is NOT wired into
 * any webhook, route, theme or email. It exists so the approved rules are
 * fixed and tested before stock arrives. Activation (owner decision) = call it
 * from the orders/paid path and surface the result to fulfilment, e.g. as an
 * order tag. That needs `write_orders`, which neither app holds today.
 *
 * Rules (owner-approved 2026-12-11):
 *   - bronze: one complimentary sample on a qualifying order of £60+ (subtotal
 *     after discounts, excluding delivery and tax)
 *   - silver: one complimentary sample with every qualifying order containing a
 *     full-size fragrance
 *   - gold:   enhanced selection (choice of sample) and eligible for discovery
 *     sets, on every qualifying order containing a full-size fragrance
 * Always: samples travel inside an existing PAID shipment (never a standalone
 * parcel); at most one sample entitlement per order; an order that is itself
 * only samples/discovery sets earns nothing; one decision per order id
 * (duplicate webhooks cannot double-gift); nothing for cancelled or fully
 * refunded orders at fulfilment time.
 */
export type Tier = "bronze" | "silver" | "gold";

export interface SampleOrderInput {
  orderId: string;
  tier: Tier;
  /** Subtotal after discounts, excluding delivery and tax (GBP). */
  eligibleSubtotalGbp: number;
  /** Count of full-size fragrance units in the order. */
  fullSizeUnits: number;
  /** True when the order ships physical goods (so a sample can travel with it). */
  hasPaidShipment: boolean;
  cancelledOrFullyRefunded: boolean;
}

export type SampleEntitlement =
  | { eligible: false; reason: "inactive" | "no_shipment" | "voided" | "below_threshold" | "no_full_size" | "already_decided" }
  | { eligible: true; kind: "sample" | "enhanced_sample"; discoverySetEligible: boolean };

export const SAMPLE_BRONZE_MIN_GBP = 60;

export function sampleEntitlement(o: SampleOrderInput, opts: { active: boolean; decided: ReadonlySet<string> }): SampleEntitlement {
  if (!opts.active) return { eligible: false, reason: "inactive" };
  if (opts.decided.has(o.orderId)) return { eligible: false, reason: "already_decided" };
  if (o.cancelledOrFullyRefunded) return { eligible: false, reason: "voided" };
  if (!o.hasPaidShipment) return { eligible: false, reason: "no_shipment" };
  if (o.tier === "bronze") {
    return Math.round(o.eligibleSubtotalGbp * 100) >= SAMPLE_BRONZE_MIN_GBP * 100
      ? { eligible: true, kind: "sample", discoverySetEligible: false }
      : { eligible: false, reason: "below_threshold" };
  }
  if (o.fullSizeUnits < 1) return { eligible: false, reason: "no_full_size" };
  return o.tier === "gold"
    ? { eligible: true, kind: "enhanced_sample", discoverySetEligible: true }
    : { eligible: true, kind: "sample", discoverySetEligible: false };
}
