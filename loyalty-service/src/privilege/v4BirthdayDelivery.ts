/**
 * THE ATHOOR PRIVILEGE V4.0 — complimentary standard UK delivery with the birthday reward.
 *
 * Offer (owner, 2026-12-16): 15% off (£6.75) one eligible full-price 50ml bottle
 * PLUS complimentary standard UK delivery, once a year, for the same 30-day window.
 * An eligible £45 bottle costs exactly £38.25 delivered.
 *
 * WHY THIS SHAPE (native Shopify only, no paid apps, no Plus):
 *   A native code cannot discount both a product and shipping, and a second code
 *   was ruled out. So the delivery half is ONE standing automatic free-shipping
 *   discount, targeted at ONE customer segment (`customer_tags CONTAINS
 *   'athoor-bday-delivery'`). The service adds the tag when it issues the birthday
 *   code and removes it after the first order that uses the birthday code or the
 *   birthday delivery, or when the 30-day window ends. A customer list was rejected
 *   because Shopify refuses an empty list; one automatic discount per member was
 *   rejected because Shopify allows 25 active automatic discounts.
 *
 *   The automatic discount: United Kingdom only; shipping rates up to the standard
 *   rate (£2.99, so express is never free); minimum subtotal £38.25 after discounts
 *   (an eligible £45 bottle with the birthday code); combines with product
 *   discounts only, so it stacks with the birthday code but never with an order
 *   discount or another shipping discount. WELCOME675 and ATHOOR15 do not combine
 *   with shipping discounts, so they never stack with it either.
 *
 *   The tag deliberately does NOT start with `athoor-birthday-`: the Shopify Flow
 *   birthday email fires only for that prefix, so adding or removing this tag can
 *   never send an email.
 *
 * Off unless BIRTHDAY_REWARD_ENABLED=true AND BIRTHDAY_DELIVERY_ENABLED=true.
 */
import { BIRTHDAY_AMOUNT_PENCE, BIRTHDAY_MIN_ELIGIBLE_PENCE, birthdayRewardEnabled } from "./v4Birthday.js";

export const BIRTHDAY_DELIVERY_TAG = "athoor-bday-delivery";
export const BIRTHDAY_DELIVERY_TITLE = "Athoor Privilege birthday · complimentary standard UK delivery";
export const BIRTHDAY_DELIVERY_SEGMENT_NAME = "Athoor Privilege · birthday complimentary delivery";
export const BIRTHDAY_DELIVERY_SEGMENT_QUERY = `customer_tags CONTAINS '${BIRTHDAY_DELIVERY_TAG}'`;
/** £38.25: an eligible £45 bottle after the £6.75 birthday discount. */
export const BIRTHDAY_DELIVERY_MIN_PENCE = BIRTHDAY_MIN_ELIGIBLE_PENCE - BIRTHDAY_AMOUNT_PENCE;
export const BIRTHDAY_DELIVERY_JOB = "v4BirthdayDeliveryRelease" as const;
const DEFAULT_MAX_SHIPPING_GBP = "2.99";

export function birthdayDeliveryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return birthdayRewardEnabled(env) && env.BIRTHDAY_DELIVERY_ENABLED === "true";
}

/** The standard UK rate the delivery covers (BIRTHDAY_DELIVERY_MAX_SHIPPING_GBP, default £2.99). */
export function birthdayDeliveryMaxShippingGbp(env: NodeJS.ProcessEnv = process.env): string {
  const v = (env.BIRTHDAY_DELIVERY_MAX_SHIPPING_GBP ?? "").trim();
  return /^\d{1,3}(\.\d{1,2})?$/.test(v) ? Number(v).toFixed(2) : DEFAULT_MAX_SHIPPING_GBP;
}

export function buildBirthdayDeliveryDiscountInput(i: { segmentId: string; maxShippingGbp: string; startsAt: Date }) {
  return {
    title: BIRTHDAY_DELIVERY_TITLE,
    startsAt: i.startsAt.toISOString(),
    endsAt: null,
    context: { customerSegments: { add: [i.segmentId] } },
    destination: { countries: { add: ["GB"], includeRestOfWorld: false } },
    maximumShippingPrice: i.maxShippingGbp,
    minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: (BIRTHDAY_DELIVERY_MIN_PENCE / 100).toFixed(2) } },
    combinesWith: { productDiscounts: true, orderDiscounts: false, shippingDiscounts: false },
    // No appliesOnOneTimePurchase / appliesOnSubscription: Shopify rejects both on a
    // shop without subscriptions (production, verified 2026-12-16); the store sells
    // no subscriptions, so every order is a one-time purchase.
  };
}

/** The birthday state the issuer stores in the customer metafield `loyalty.birthday_reward`. */
export interface BirthdayRewardState {
  code: string;
  starts_at: string;
  expires_at: string;
  last_valid_date: string;
  amount_pence: number;
  min_eligible_pence: number;
  delivery_included?: boolean;
  /**
   * Historical name: the account card hides the birthday CODE when this is "used" or "expired".
   * Written "used" only by v4BirthdayRedemption.ts (the code was redeemed) and "expired" at the window end.
   */
  delivery_status?: "active" | "used" | "expired";
  /** The complimentary delivery benefit on its own (independent of the code). */
  free_delivery_status?: "active" | "used" | "expired";
  /** Set by v4BirthdayRedemption.ts after a paid order used the code. */
  redeemed_at?: string;
  redeemed_order_id?: string;
}

export interface OrderEvidence { codes: string[]; automaticTitles: string[] }

/**
 * Pure: keep the member's complimentary delivery, or release it.
 * Two independent once-a-year benefits (owner wording, 23 Dec 2026): the 15% code and one
 * complimentary delivery. Only an order that RECEIVED the birthday delivery uses the delivery
 * up (cancelled orders included); using the code alone does not. No valid state, or the window
 * ended, expires it.
 */
export function deliveryDecision(state: BirthdayRewardState | null, orders: readonly OrderEvidence[], now: Date): "keep" | "used" | "expired" {
  if (!state || !state.code || !state.expires_at || Number.isNaN(Date.parse(state.expires_at))) return "expired";
  const used = orders.some((o) => o.automaticTitles.includes(BIRTHDAY_DELIVERY_TITLE));
  if (used) return "used";
  if (now.getTime() >= Date.parse(state.expires_at)) return "expired";
  return "keep";
}

type Requester = (query: string, variables: Record<string, unknown>) => Promise<{ data?: unknown; errors?: unknown }>;
type Obj = Record<string, unknown>;
const userErrors = (p: unknown): string[] => ((p as { userErrors?: Array<{ message: string; field?: string[] | null; code?: string | null }> } | null)?.userErrors ?? [])
  .map((e) => [e.message, e.field?.length ? `field ${e.field.join(".")}` : "", e.code ? `code ${e.code}` : ""].filter(Boolean).join(" · "));

export interface BirthdayDeliveryGateway {
  /** Creates the segment and the automatic discount once; adopts them afterwards. */
  ensure(): Promise<{ segmentId: string; discountId: string }>;
  addTag(shopifyCustomerId: string): Promise<void>;
  removeTag(shopifyCustomerId: string): Promise<void>;
  /** Members currently holding the delivery tag (optionally just one), with their birthday state. */
  taggedMembers(onlyShopifyCustomerId?: string): Promise<Array<{ shopifyCustomerId: string; state: BirthdayRewardState | null }>>;
  /** The member's orders created since an instant. */
  ordersSince(shopifyCustomerId: string, sinceIso: string): Promise<OrderEvidence[]>;
  writeState(shopifyCustomerId: string, state: BirthdayRewardState): Promise<void>;
}

export function shopifyBirthdayDeliveryGateway(request: Requester, maxShippingGbp = birthdayDeliveryMaxShippingGbp()): BirthdayDeliveryGateway {
  let ensured: { segmentId: string; discountId: string } | null = null;
  const must = async (query: string, variables: Record<string, unknown>) => {
    const r = await request(query, variables);
    if (r.errors) throw new Error("Shopify: " + JSON.stringify(r.errors).slice(0, 300));
    return (r.data ?? {}) as Obj;
  };
  return {
    async ensure() {
      if (ensured) return ensured;
      const segs = await must(`{ segments(first: 250) { nodes { id name query } } }`, {});
      const seg = ((segs.segments as { nodes?: Array<{ id: string; name: string; query: string }> })?.nodes ?? [])
        .find((s) => s.name === BIRTHDAY_DELIVERY_SEGMENT_NAME);
      let segmentId = seg?.id ?? null;
      if (seg && seg.query.trim() !== BIRTHDAY_DELIVERY_SEGMENT_QUERY) throw new Error(`segment "${BIRTHDAY_DELIVERY_SEGMENT_NAME}" exists with an unexpected query`);
      if (!segmentId) {
        const c = await must(`mutation($n: String!, $q: String!) { segmentCreate(name: $n, query: $q) { segment { id } userErrors { field message } } }`,
          { n: BIRTHDAY_DELIVERY_SEGMENT_NAME, q: BIRTHDAY_DELIVERY_SEGMENT_QUERY });
        const p = c.segmentCreate as { segment?: { id: string } | null };
        if (!p?.segment?.id) throw new Error("segmentCreate: " + userErrors(p).join("; "));
        segmentId = p.segment.id;
      }
      const ds = await must(`{ automaticDiscountNodes(first: 250) { nodes { id automaticDiscount { __typename ... on DiscountAutomaticFreeShipping { title } } } } }`, {});
      const node = ((ds.automaticDiscountNodes as { nodes?: Array<{ id: string; automaticDiscount: { __typename: string; title?: string } }> })?.nodes ?? [])
        .find((n) => n.automaticDiscount.__typename === "DiscountAutomaticFreeShipping" && n.automaticDiscount.title === BIRTHDAY_DELIVERY_TITLE);
      let discountId = node?.id ?? null;
      if (!discountId) {
        const c = await must(`mutation($d: DiscountAutomaticFreeShippingInput!) { discountAutomaticFreeShippingCreate(freeShippingAutomaticDiscount: $d) { automaticDiscountNode { id } userErrors { field message code } } }`,
          { d: buildBirthdayDeliveryDiscountInput({ segmentId, maxShippingGbp, startsAt: new Date() }) });
        const p = c.discountAutomaticFreeShippingCreate as { automaticDiscountNode?: { id: string } | null };
        if (!p?.automaticDiscountNode?.id) throw new Error("discountAutomaticFreeShippingCreate: " + (userErrors(p).join("; ") || JSON.stringify(c).slice(0, 400)));
        discountId = p.automaticDiscountNode.id;
      }
      ensured = { segmentId, discountId };
      return ensured;
    },
    async addTag(id) {
      const d = await must(`mutation($id: ID!, $t: [String!]!) { tagsAdd(id: $id, tags: $t) { userErrors { message } } }`, { id: `gid://shopify/Customer/${id}`, t: [BIRTHDAY_DELIVERY_TAG] });
      const e = userErrors(d.tagsAdd); if (e.length) throw new Error("tagsAdd: " + e.join("; "));
    },
    async removeTag(id) {
      const d = await must(`mutation($id: ID!, $t: [String!]!) { tagsRemove(id: $id, tags: $t) { userErrors { message } } }`, { id: `gid://shopify/Customer/${id}`, t: [BIRTHDAY_DELIVERY_TAG] });
      const e = userErrors(d.tagsRemove); if (e.length) throw new Error("tagsRemove: " + e.join("; "));
    },
    async taggedMembers(only) {
      if (only !== undefined && !/^\d+$/.test(only)) return [];
      const q = `tag:'${BIRTHDAY_DELIVERY_TAG}'` + (only ? ` AND id:${only}` : "");
      const d = await must(`query($q: String!) { customers(first: 100, query: $q) { nodes { id tags metafield(namespace: "loyalty", key: "birthday_reward") { value } } } }`, { q });
      const nodes = (d.customers as { nodes?: Array<{ id: string; tags: string[]; metafield: { value: string } | null }> })?.nodes ?? [];
      return nodes.filter((n) => n.tags.includes(BIRTHDAY_DELIVERY_TAG)).map((n) => {
        let state: BirthdayRewardState | null = null;
        try { state = n.metafield?.value ? (JSON.parse(n.metafield.value) as BirthdayRewardState) : null; } catch { state = null; }
        return { shopifyCustomerId: n.id.split("/").pop()!, state };
      });
    },
    async ordersSince(id, since) {
      const d = await must(`query($q: String!) { orders(first: 50, query: $q, sortKey: CREATED_AT, reverse: true) { nodes { discountCodes discountApplications(first: 20) { nodes { __typename ... on AutomaticDiscountApplication { title } } } } } }`,
        { q: `customer_id:${id} created_at:>='${since}'` });
      const nodes = (d.orders as { nodes?: Array<{ discountCodes: string[]; discountApplications: { nodes: Array<{ __typename: string; title?: string }> } }> })?.nodes ?? [];
      return nodes.map((o) => ({ codes: o.discountCodes ?? [], automaticTitles: (o.discountApplications?.nodes ?? []).filter((a) => a.__typename === "AutomaticDiscountApplication" && a.title).map((a) => a.title!) }));
    },
    async writeState(id, state) {
      const d = await must(`mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { message } } }`,
        { m: [{ ownerId: `gid://shopify/Customer/${id}`, namespace: "loyalty", key: "birthday_reward", type: "json", value: JSON.stringify(state) }] });
      const e = userErrors(d.metafieldsSet); if (e.length) throw new Error("metafieldsSet: " + e.join("; "));
    },
  };
}

/**
 * Releases every birthday delivery that has been used or whose window has ended
 * (or just one member's, after their paid order). Idempotent; a failure on one
 * member never blocks the others.
 */
export async function releaseBirthdayDelivery(gw: BirthdayDeliveryGateway, now: Date = new Date(), onlyShopifyCustomerId?: string): Promise<{ checked: number; used: number; expired: number; failed: number }> {
  const out = { checked: 0, used: 0, expired: 0, failed: 0 };
  for (const m of await gw.taggedMembers(onlyShopifyCustomerId)) {
    out.checked += 1;
    try {
      const orders = m.state?.starts_at ? await gw.ordersSince(m.shopifyCustomerId, m.state.starts_at) : [];
      const decision = deliveryDecision(m.state, orders, now);
      if (decision === "keep") continue;
      await gw.removeTag(m.shopifyCustomerId);
      // The delivery has its own status, so using it never hides a still-valid code on the account card.
      if (m.state) await gw.writeState(m.shopifyCustomerId, decision === "used"
        ? { ...m.state, free_delivery_status: "used" }
        : { ...m.state, free_delivery_status: "expired", delivery_status: m.state.delivery_status === "used" ? "used" : "expired" });
      out[decision] += 1;
    } catch {
      out.failed += 1;
    }
  }
  return out;
}

/** True when a paid order may have used a member's birthday delivery (cheap pre-filter for the webhook). */
export function orderMayUseBirthdayDelivery(payload: unknown): string | null {
  const p = (payload ?? {}) as Obj;
  const customer = (p.customer ?? {}) as Obj;
  const id = customer.id == null ? "" : String(customer.id);
  if (!/^\d+$/.test(id)) return null;
  const tags = String(customer.tags ?? "").split(",").map((t) => t.trim());
  const codes = Array.isArray(p.discount_codes) ? (p.discount_codes as Obj[]).map((d) => String(d?.code ?? "").toUpperCase()) : [];
  const titles = Array.isArray(p.discount_applications) ? (p.discount_applications as Obj[]).map((a) => String(a?.title ?? "")) : [];
  return tags.includes(BIRTHDAY_DELIVERY_TAG) || codes.some((c) => c.startsWith("BDAY-")) || titles.includes(BIRTHDAY_DELIVERY_TITLE) ? id : null;
}
