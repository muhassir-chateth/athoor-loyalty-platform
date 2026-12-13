/**
 * Management Suite — Increment 2: order ↔ points reconciliation (pure, no I/O).
 * Shopify decides what happened to the order; the ledger decides what happened
 * to the points. Each order gets the points it earned/reversed and any flag
 * where the two disagree, so staff see exceptions instead of silent drift.
 */
import type { DeliveryState } from "./consoleShopify.js";

export interface OrderFacts {
  id: string; cancelledAt: string | null; total: number; refunded: number; delivery: DeliveryState;
  v4?: { status: string; points: number; credited: number; maturesAt: string | null } | null;
}
export interface LedgerFact { type: string; points: number }
export type ReconFlag =
  | "refunded_points_not_reversed" | "cancelled_points_not_reversed" | "v4_pending_past_maturity"
  | "points_reversed_without_shopify_refund" | "v4_matured_without_verified_delivery" | "points_on_cancelled_order" | "delivery_exception" | "return_open";

export interface OrderReconciliation { earned: number; reversed: number; net: number; scheme: "legacy" | "v4" | "none"; status: string; flags: ReconFlag[] }

const EARN = new Set(["earn_order", "earn_first_purchase"]);

export function reconcileOrder(o: OrderFacts, ledger: LedgerFact[], now: Date = new Date()): OrderReconciliation {
  const earned = ledger.filter((l) => EARN.has(l.type)).reduce((a, l) => a + l.points, 0);
  const reversed = 0 - ledger.filter((l) => l.type === "clawback").reduce((a, l) => a + l.points, 0) || 0;
  const flags: ReconFlag[] = [];
  const fullyRefunded = o.total > 0 && o.refunded >= o.total - 0.005;
  if (o.cancelledAt && earned - reversed > 0) flags.push("cancelled_points_not_reversed");
  else if (fullyRefunded && earned - reversed > 0) flags.push("refunded_points_not_reversed");
  else if (o.refunded > 0 && earned > 0 && reversed === 0) flags.push("refunded_points_not_reversed");
  if (reversed > 0 && o.refunded === 0 && !o.cancelledAt) flags.push("points_reversed_without_shopify_refund");
  if (o.v4) {
    if (o.v4.status === "pending" && o.v4.maturesAt && new Date(o.v4.maturesAt) < now) flags.push("v4_pending_past_maturity");
    if (o.v4.status === "matured" && o.delivery !== "delivered_verified") flags.push("v4_matured_without_verified_delivery");
    if (o.cancelledAt && o.v4.credited > 0) flags.push("points_on_cancelled_order");
  }
  if (o.delivery === "exception") flags.push("delivery_exception");
  if (o.delivery === "return_in_progress") flags.push("return_open");
  const scheme = o.v4 ? "v4" : earned > 0 ? "legacy" : "none";
  const status = o.v4 ? (o.v4.status === "pending" ? "pending_maturity" : o.v4.status) : earned > 0 ? (reversed >= earned ? "reversed" : reversed > 0 ? "partly_reversed" : "credited") : "no_points";
  return { earned, reversed, net: earned - reversed, scheme, status, flags: [...new Set(flags)] };
}

/** Purchase statistics that never overstate: computed figures carry their coverage. */
export function purchaseCoverage(totalOrders: number | null, visible: number) {
  const complete = totalOrders !== null && visible >= totalOrders;
  return { totalOrders, visibleOrders: visible, complete,
    note: complete ? null : `Showing ${visible} of ${totalOrders ?? "?"} orders. Shopify only returns orders from the last 60 days until read_all_orders is approved; totals marked "visible orders" exclude older orders.` };
}
