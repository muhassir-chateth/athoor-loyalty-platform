/**
 * Delivery evidence for V4 maturity, read from Shopify (Admin API, read_orders).
 *
 * An order counts as delivered only when it has at least one fulfilment, every
 * non-cancelled fulfilment carries a delivery timestamp, and the order is not
 * cancelled. The latest delivery time starts the 30-day return window. Anything
 * else (unfulfilled, in transit, no carrier delivery event) stays pending — the
 * owner decides any fallback (decision register D-11).
 */
import type { DeliveryEvidence } from "./v4Earning.js";

export const V4_MATURITY_JOB = "v4PrivilegeMaturity" as const;
/** Daily at 03:15 UTC (after the 02:00 expiry scan). */
export const V4_MATURITY_CRON = "15 3 * * *" as const;

interface Requester { request<T>(query: string, variables: Record<string, unknown>): Promise<T> }
interface OrderDelivery {
  order: {
    cancelledAt: string | null;
    fulfillments: Array<{ status: string; deliveredAt: string | null }>;
  } | null;
}

const QUERY = `query($id: ID!) { order(id: $id) { cancelledAt fulfillments { status deliveredAt } } }`;

export function deliveryFrom(data: OrderDelivery): DeliveryEvidence {
  const order = data.order;
  if (!order) return { deliveredAt: null, cancelled: false };
  if (order.cancelledAt) return { deliveredAt: null, cancelled: true };
  const live = order.fulfillments.filter((f) => f.status !== "CANCELLED" && f.status !== "ERROR" && f.status !== "FAILURE");
  if (live.length === 0 || live.some((f) => !f.deliveredAt)) return { deliveredAt: null, cancelled: false };
  const latest = Math.max(...live.map((f) => new Date(f.deliveredAt!).getTime()));
  return { deliveredAt: new Date(latest), cancelled: false };
}

export function shopifyDeliveryEvidence(transport: Requester) {
  return async (shopifyOrderId: string): Promise<DeliveryEvidence> =>
    deliveryFrom(await transport.request<OrderDelivery>(QUERY, { id: `gid://shopify/Order/${shopifyOrderId}` }));
}
