/**
 * Management Suite — Customer 360: read-only Shopify reader (Increment 1).
 *
 * Shopify is the source of truth for commerce and contact data; this reader
 * never writes. It reuses the service's existing Admin GraphQL transport and
 * keeps a SHORT in-memory cache (default 60 s) so the console stays current
 * without a second copy of the data: there is no commerce table to drift, and
 * a manual "refresh" bypasses the cache. Missing scopes degrade to explicit
 * "unavailable" flags rather than zeros.
 */
export interface GraphqlRequester { request<T>(query: string, variables: Record<string, unknown>): Promise<T>; }

export interface ShopifyMoney { amount: number; currency: string }
export interface ShopifyCustomerSummary {
  shopifyId: string; firstName: string | null; lastName: string | null; displayName: string | null;
  email: string | null; phone: string | null; state: string; createdAt: string; updatedAt: string;
  numberOfOrders: number; amountSpent: ShopifyMoney | null; tags: string[];
  emailMarketing: string | null; smsMarketing: string | null;
  lastOrder: { name: string; createdAt: string; fulfillment: string | null; financial: string | null; delivery: DeliveryState } | null;
}
export interface ShopifyAddress { address1: string | null; address2: string | null; city: string | null; province: string | null; zip: string | null; country: string | null }
export interface ShopifyOrderLine { title: string; variantTitle: string | null; sku: string | null; quantity: number; unitPrice: number; total: number; discounted: number }
export interface ShopifyFulfillment { status: string; displayStatus: string | null; createdAt: string; inTransitAt: string | null; deliveredAt: string | null; estimatedDeliveryAt: string | null; tracking: Array<{ company: string | null; number: string | null; url: string | null }> }
export interface ShopifyOrder {
  id: string; name: string; createdAt: string; processedAt: string | null; cancelledAt: string | null; cancelReason: string | null; test: boolean;
  financial: string | null; fulfillment: string | null; currency: string;
  subtotal: number; discounts: number; shipping: number; tax: number; total: number; refunded: number; current: number;
  discountCodes: string[]; /** Shopify discount allocations summed per code (exact); null when Shopify returned none */ codeAllocations: Record<string, number> | null; lines: ShopifyOrderLine[]; fulfillments: ShopifyFulfillment[];
  refunds: Array<{ createdAt: string; amount: number; note: string | null }>;
  returns: Array<{ status: string; name: string | null }> | null; // null = unavailable (no read_returns)
  delivery: DeliveryState;
}
export interface ShopifyCustomerDetail extends ShopifyCustomerSummary { defaultAddress: ShopifyAddress | null; note: string | null; deliveryPrivilege: unknown | null; orders: ShopifyOrder[]; ordersTruncated: boolean; returnsAvailable: boolean }

/** Verified-delivery model: fulfilment/dispatch is NEVER treated as delivery. */
export type DeliveryState = "awaiting_fulfilment" | "partially_fulfilled" | "dispatched" | "in_transit" | "out_for_delivery" | "delivered_verified" | "exception" | "cancelled" | "return_in_progress" | "returned" | "not_applicable";

export function deliveryStateOf(o: { cancelledAt: string | null; fulfillment: string | null; fulfillments: Array<{ displayStatus: string | null; deliveredAt: string | null; inTransitAt: string | null }>; returns?: Array<{ status: string }> | null }): DeliveryState {
  if (o.cancelledAt) return "cancelled";
  // Open/requested returns are in progress; only CLOSED returns are completed (DECLINED/CANCELED returns are ignored).
  if (o.returns && o.returns.some((r) => /^(OPEN|REQUESTED|IN_PROGRESS)$/i.test(r.status))) return "return_in_progress";
  if (o.returns && o.returns.some((r) => /^CLOSED$/i.test(r.status))) return "returned";
  const f = o.fulfillments;
  if (f.some((x) => x.deliveredAt || x.displayStatus === "DELIVERED")) return "delivered_verified";
  if (f.some((x) => /FAILURE|ATTEMPTED_DELIVERY|CANCELED/.test(x.displayStatus ?? ""))) return "exception";
  if (f.some((x) => x.displayStatus === "OUT_FOR_DELIVERY")) return "out_for_delivery";
  if (f.some((x) => x.inTransitAt || x.displayStatus === "IN_TRANSIT")) return "in_transit";
  if (f.length > 0) return o.fulfillment === "PARTIALLY_FULFILLED" ? "partially_fulfilled" : "dispatched";
  if (o.fulfillment === "UNFULFILLED" || o.fulfillment === "PARTIALLY_FULFILLED" || o.fulfillment === "ON_HOLD" || o.fulfillment === "SCHEDULED" || o.fulfillment === "IN_PROGRESS" || o.fulfillment === "OPEN" || o.fulfillment === "PENDING_FULFILLMENT") return "awaiting_fulfilment";
  return "not_applicable";
}

const gidNum = (g: string) => g.split("/").pop() ?? g;
const money = (m: { shopMoney?: { amount: string; currencyCode?: string } } | null | undefined) => Number(m?.shopMoney?.amount ?? 0);

const CUSTOMER_FIELDS = `id firstName lastName displayName email phone state createdAt updatedAt numberOfOrders tags
  amountSpent { amount currencyCode }
  emailMarketingConsent { marketingState } smsMarketingConsent { marketingState }
  lastOrder { name createdAt cancelledAt displayFulfillmentStatus displayFinancialStatus fulfillments(first: 5) { displayStatus deliveredAt inTransitAt } }`;

function summary(n: any): ShopifyCustomerSummary {
  const lo = n.lastOrder;
  return {
    shopifyId: gidNum(n.id), firstName: n.firstName ?? null, lastName: n.lastName ?? null, displayName: n.displayName ?? null,
    email: n.email ?? null, phone: n.phone ?? null, state: n.state, createdAt: n.createdAt, updatedAt: n.updatedAt,
    numberOfOrders: Number(n.numberOfOrders ?? 0), amountSpent: n.amountSpent ? { amount: Number(n.amountSpent.amount), currency: n.amountSpent.currencyCode } : null,
    tags: n.tags ?? [], emailMarketing: n.emailMarketingConsent?.marketingState ?? null, smsMarketing: n.smsMarketingConsent?.marketingState ?? null,
    lastOrder: lo ? { name: lo.name, createdAt: lo.createdAt, fulfillment: lo.displayFulfillmentStatus ?? null, financial: lo.displayFinancialStatus ?? null,
      delivery: deliveryStateOf({ cancelledAt: lo.cancelledAt, fulfillment: lo.displayFulfillmentStatus, fulfillments: lo.fulfillments ?? [] }) } : null,
  };
}

function orderOf(n: any, withReturns: boolean): ShopifyOrder {
  const fulfillments: ShopifyFulfillment[] = (n.fulfillments ?? []).map((f: any) => ({
    status: f.status, displayStatus: f.displayStatus ?? null, createdAt: f.createdAt, inTransitAt: f.inTransitAt ?? null,
    deliveredAt: f.deliveredAt ?? null, estimatedDeliveryAt: f.estimatedDeliveryAt ?? null,
    tracking: (f.trackingInfo ?? []).map((t: any) => ({ company: t.company ?? null, number: t.number ?? null, url: t.url ?? null })),
  }));
  const returns = withReturns ? (n.returns?.nodes ?? []).map((r: any) => ({ status: r.status, name: r.name ?? null })) : null;
  const o: ShopifyOrder = {
    id: gidNum(n.id), name: n.name, createdAt: n.createdAt, processedAt: n.processedAt ?? null, cancelledAt: n.cancelledAt ?? null, cancelReason: n.cancelReason ?? null, test: Boolean(n.test),
    financial: n.displayFinancialStatus ?? null, fulfillment: n.displayFulfillmentStatus ?? null, currency: n.currencyCode,
    subtotal: money(n.subtotalPriceSet), discounts: money(n.totalDiscountsSet), shipping: money(n.totalShippingPriceSet), tax: money(n.totalTaxSet),
    total: money(n.totalPriceSet), refunded: money(n.totalRefundedSet), current: money(n.currentTotalPriceSet),
    discountCodes: n.discountCodes ?? [],
    codeAllocations: (() => { const m: Record<string, number> = {}; let any = false;
      const add = (a: any) => { const c = a?.discountApplication?.code; if (!c) return; any = true; const k = String(c).toUpperCase(); m[k] = Math.round(((m[k] ?? 0) + money(a.allocatedAmountSet)) * 100) / 100; };
      for (const l of n.lineItems?.nodes ?? []) for (const a of l.discountAllocations ?? []) add(a);
      for (const sl of n.shippingLines?.nodes ?? []) for (const a of sl.discountAllocations ?? []) add(a);
      return any ? m : null; })(),
    lines: (n.lineItems?.nodes ?? []).map((l: any) => ({ title: l.title, variantTitle: l.variantTitle ?? null, sku: l.sku ?? null, quantity: Number(l.quantity),
      unitPrice: money(l.originalUnitPriceSet), total: money(l.originalTotalSet), discounted: money(l.discountedTotalSet) })),
    fulfillments,
    refunds: (n.refunds ?? []).map((r: any) => ({ createdAt: r.createdAt, amount: money(r.totalRefundedSet), note: r.note ?? null })),
    returns, delivery: "not_applicable",
  };
  o.delivery = deliveryStateOf(o);
  return o;
}

const ORDER_FIELDS = (withReturns: boolean) => `id name createdAt processedAt cancelledAt cancelReason test displayFinancialStatus displayFulfillmentStatus currencyCode
  subtotalPriceSet { shopMoney { amount } } totalDiscountsSet { shopMoney { amount } } totalShippingPriceSet { shopMoney { amount } }
  totalTaxSet { shopMoney { amount } } totalPriceSet { shopMoney { amount } } totalRefundedSet { shopMoney { amount } } currentTotalPriceSet { shopMoney { amount } }
  discountCodes
  lineItems(first: 30) { nodes { title variantTitle sku quantity originalUnitPriceSet { shopMoney { amount } } originalTotalSet { shopMoney { amount } } discountedTotalSet { shopMoney { amount } } discountAllocations { allocatedAmountSet { shopMoney { amount } } discountApplication { ... on DiscountCodeApplication { code } } } } }
  shippingLines(first: 5) { nodes { discountAllocations { allocatedAmountSet { shopMoney { amount } } discountApplication { ... on DiscountCodeApplication { code } } } } }
  fulfillments(first: 10) { status displayStatus createdAt inTransitAt deliveredAt estimatedDeliveryAt trackingInfo { company number url } }
  refunds(first: 10) { createdAt note totalRefundedSet { shopMoney { amount } } }
  ${withReturns ? "returns(first: 5) { nodes { status name } }" : ""}`;


export class ShopifyCustomerReader {
  private cache = new Map<string, { at: number; value: unknown }>();
  private returnsAvailable: boolean | null = null;
  constructor(private readonly gql: GraphqlRequester, private readonly ttlMs = 60_000) {}

  private async cached<T>(key: string, fresh: boolean, load: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (!fresh && hit && Date.now() - hit.at < this.ttlMs) return hit.value as T;
    const value = await load();
    this.cache.set(key, { at: Date.now(), value });
    return value;
  }
  /** When the cached directory was loaded (ISO), for "last refreshed". */
  loadedAt(key = "all-customers"): string | null { const h = this.cache.get(key); return h ? new Date(h.at).toISOString() : null; }

  /** Every Shopify customer (paginated 250 per call). Suited to today's volumes; see the plan for the webhook-fed path. */
  allCustomers(fresh = false): Promise<ShopifyCustomerSummary[]> {
    return this.cached("all-customers", fresh, async () => {
      const out: ShopifyCustomerSummary[] = [];
      let after: string | null = null;
      for (let page = 0; page < 40; page++) {
        const r: any = await this.gql.request(`query($after: String) { customers(first: 250, after: $after, sortKey: CREATED_AT, reverse: true) { pageInfo { hasNextPage endCursor } nodes { ${CUSTOMER_FIELDS} } } }`, { after });
        for (const n of r.customers.nodes) out.push(summary(n));
        if (!r.customers.pageInfo.hasNextPage) break;
        after = r.customers.pageInfo.endCursor;
      }
      return out;
    });
  }

  /** Every visible order store-wide (Shopify's 60-day window applies without read_all_orders), 50 per page, cached 60 s.
   *  Orders tagged `qa-synthetic` are flagged `synthetic` (excluded from commercial figures, kept as order history). */
  allOrders(fresh = false): Promise<import("./executive.js").ExecOrder[]> {
    return this.cached("all-orders", fresh, async () => {
      const out: import("./executive.js").ExecOrder[] = [];
      let after: string | null = null;
      const withReturns = this.returnsAvailable !== false;
      for (let page = 0; page < 200; page++) {
        const r: any = await this.gql.request(`query($after: String) { orders(first: 50, after: $after, sortKey: CREATED_AT) { pageInfo { hasNextPage endCursor } nodes { ${ORDER_FIELDS(withReturns)} tags customer { id } } } }`, { after });
        for (const n of r.orders.nodes) {
          const o = orderOf(n, withReturns);
          out.push({ id: o.id, name: o.name, createdAt: o.createdAt, cancelledAt: o.cancelledAt, test: o.test, synthetic: (n.tags ?? []).includes("qa-synthetic"),
            customerId: n.customer?.id ? gidNum(n.customer.id) : null, subtotal: o.subtotal, discounts: o.discounts, shipping: o.shipping, tax: o.tax, total: o.total,
            refunds: o.refunds.map((x) => ({ createdAt: x.createdAt, amount: x.amount })), discountCodes: o.discountCodes, codeAllocations: o.codeAllocations,
            lines: o.lines.map((l) => ({ title: l.title, quantity: l.quantity, discounted: l.discounted })), delivery: o.delivery });
        }
        if (!r.orders.pageInfo.hasNextPage) break;
        after = r.orders.pageInfo.endCursor;
      }
      return out;
    });
  }
  /** Shopify's own deletability rule: only customers with no orders can be deleted (canDelete). */
  async canDelete(shopifyId: string): Promise<{ exists: boolean; canDelete: boolean; numberOfOrders: number | null }> {
    if (!/^\d{1,20}$/.test(shopifyId)) return { exists: false, canDelete: false, numberOfOrders: null };
    const r: any = await this.gql.request(`query($id: ID!) { customer(id: $id) { id canDelete numberOfOrders } }`, { id: `gid://shopify/Customer/${shopifyId}` });
    return r.customer ? { exists: true, canDelete: Boolean(r.customer.canDelete), numberOfOrders: Number(r.customer.numberOfOrders ?? 0) } : { exists: false, canDelete: false, numberOfOrders: null };
  }
  /** Shopify customerDelete (write_customers). Clears cached reads so every screen reflects it at once. */
  async deleteCustomer(shopifyId: string): Promise<{ deleted: boolean; errors: string[] }> {
    const r: any = await this.gql.request(`mutation($id: ID!) { customerDelete(input: { id: $id }) { deletedCustomerId userErrors { field message } } }`, { id: `gid://shopify/Customer/${shopifyId}` });
    const errors = (r.customerDelete?.userErrors ?? []).map((e: any) => String(e.message));
    this.cache.clear();
    return { deleted: Boolean(r.customerDelete?.deletedCustomerId) && errors.length === 0, errors };
  }
  /** Shopify customerRequestDataErasure (write_customer_data_erasure). Shopify completes it asynchronously and then sends customers/redact. */
  async requestDataErasure(shopifyId: string): Promise<{ accepted: boolean; errors: string[] }> {
    const r: any = await this.gql.request(`mutation($id: ID!) { customerRequestDataErasure(customerId: $id) { customerId userErrors { field message code } } }`, { id: `gid://shopify/Customer/${shopifyId}` });
    const errors = (r.customerRequestDataErasure?.userErrors ?? []).map((e: any) => String(e.code ? e.code + ": " + e.message : e.message));
    this.cache.clear();
    return { accepted: Boolean(r.customerRequestDataErasure?.customerId) && errors.length === 0, errors };
  }
  /** Order number (e.g. "#1013" or "1013") → Shopify customer id, or null. */
  async customerIdForOrder(orderName: string): Promise<string | null> {
    const name = orderName.startsWith("#") ? orderName : `#${orderName}`;
    const r: any = await this.gql.request(`query($q: String!) { orders(first: 1, query: $q) { nodes { name customer { id } } } }`, { q: `name:${JSON.stringify(name)}` });
    const n = r.orders.nodes[0];
    return n && n.name === name && n.customer ? gidNum(n.customer.id) : null;
  }

  async customer(shopifyId: string, fresh = false): Promise<ShopifyCustomerDetail | null> {
    if (!/^\d{1,20}$/.test(shopifyId)) return null;
    return this.cached(`customer:${shopifyId}`, fresh, async () => {
      const run = async (withReturns: boolean) => this.gql.request<any>(`query($id: ID!) { customer(id: $id) { ${CUSTOMER_FIELDS} note
          defaultAddress { address1 address2 city province zip country }
          metafield(namespace: "loyalty", key: "delivery_privilege") { value }
          orders(first: 100, sortKey: CREATED_AT, reverse: true) { pageInfo { hasNextPage } nodes { ${ORDER_FIELDS(withReturns)} } } } }`, { id: `gid://shopify/Customer/${shopifyId}` });
      let withReturns = this.returnsAvailable !== false;
      let r: any;
      try { r = await run(withReturns); }
      catch (e) {
        // The transport reports GraphQL errors generically, so any failure WITH returns is retried WITHOUT
        // them; if that succeeds, `read_returns` is missing and returns are shown as unavailable.
        if (!withReturns) throw e;
        r = await run(false); withReturns = false; this.returnsAvailable = false;
      }
      if (withReturns) this.returnsAvailable = true;
      const n = r.customer;
      if (!n) return null;
      let privilege: unknown = null;
      try { privilege = n.metafield?.value ? JSON.parse(n.metafield.value) : null; } catch { privilege = null; }
      return {
        ...summary(n), note: n.note ?? null, defaultAddress: n.defaultAddress ?? null, deliveryPrivilege: privilege,
        orders: (n.orders?.nodes ?? []).map((o: any) => orderOf(o, withReturns)), ordersTruncated: Boolean(n.orders?.pageInfo?.hasNextPage), returnsAvailable: withReturns,
      };
    });
  }
}
