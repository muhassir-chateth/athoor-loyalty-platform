/**
 * THE ATHOOR PRIVILEGE — Delivery Privilege (introductory).
 *
 * Rule (owner-approved 2026-12-11): after a member's FIRST qualifying paid
 * purchase, unlock ONE complimentary standard UK delivery on a repeat order of
 * £35+ (subtotal after discounts) within 30 days. After it is redeemed or
 * expires, the store's normal threshold (£60) applies.
 *
 * HOW (reuses Shopify, no schema change, no paid functionality):
 *   - One Shopify FREE-SHIPPING discount code per customer: customer-locked,
 *     usage limit 1, once per customer, minimum subtotal £35, ends 30 days
 *     after issue. Shopify enforces eligibility at checkout.
 *   - State lives in ONE customer metafield `loyalty.delivery_privilege` (JSON),
 *     read directly by the storefront (cart + dashboard).
 *
 * ABUSE PROTECTION:
 *   - Issued only on the earning transaction that awarded the first-purchase
 *     bonus (`firstPurchase`, true at most once per customer), and the code is
 *     derived from the customer id, so a replay or a retry can never create a
 *     second privilege.
 *   - Cancelling, or fully refunding, the order that unlocked it revokes an
 *     unredeemed privilege (code deactivated). Each refund id counts once.
 *   - Redemption is recorded from the paid order that used the code. If that
 *     order shipped free anyway (every pre-discount shipping line £0, e.g. at
 *     £60+), the use is handed back (usage limit raised) and it stays active.
 *
 * Disabled unless DELIVERY_PRIVILEGE_ENABLED=true.
 */
import { isV4Active } from "./ruleVersion.js";
import { createHash } from "node:crypto";

export const DELIVERY_PRIVILEGE_JOB = "deliveryPrivilege";
export const DELIVERY_PRIVILEGE_NAMESPACE = "loyalty";
export const DELIVERY_PRIVILEGE_KEY = "delivery_privilege";
export const DELIVERY_PRIVILEGE_MIN_SUBTOTAL_GBP = 35;
export const DELIVERY_PRIVILEGE_DAYS = 30;
export const DELIVERY_PRIVILEGE_CODE_PREFIX = "ATH-DLV-";

export type PrivilegeStatus = "active" | "redeemed" | "revoked";

export interface DeliveryPrivilegeState {
  v: 1;
  code: string;
  discount_id: string | null;
  status: PrivilegeStatus;
  issued_at: string;
  expires_at: string;
  min_subtotal_gbp: number;
  source_order_id: string;
  source_eligible_gbp: number;
  refunded_gbp: number;
  refund_ids: string[];
  redeemed_order_id: string | null;
  revoked_reason: "cancelled" | "refunded" | null;
  /** Orders that carried the code but shipped free anyway; each restored one use. */
  waived_order_ids?: string[];
}

export type PrivilegeEvent =
  | { type: "first_purchase"; shopifyCustomerId: string; orderId: string; eligibleGbp: number; at: Date }
  | {
      type: "order_paid"; shopifyCustomerId: string; orderId: string; codes: string[];
      /**
       * False when every shipping line was already £0 BEFORE discounts (e.g. the
       * £60+ complimentary rate), so the privilege saved nothing. Absent on jobs
       * queued before this field existed; treated as true.
       */
      shippingCharged?: boolean;
    }
  | { type: "refund"; shopifyCustomerId: string; orderId: string; refundId: string; refundedEligibleGbp: number }
  | { type: "cancelled"; shopifyCustomerId: string; orderId: string };

/** The job payload: one event for one customer. */
export type DeliveryPrivilegeJob = PrivilegeEvent & { at?: string };

/** Deterministic, customer-specific code: a retry or replay maps to the same code. */
export function privilegeCodeFor(shopifyCustomerId: string): string {
  const h = createHash("sha256").update(`athoor-delivery-privilege:${shopifyCustomerId}`).digest("hex");
  return DELIVERY_PRIVILEGE_CODE_PREFIX + h.slice(0, 8).toUpperCase();
}

export type PrivilegeCommand =
  | { kind: "create_code"; state: DeliveryPrivilegeState }
  | { kind: "deactivate_code"; discountId: string | null; code: string }
  /** Give back the use Shopify counted: usage limit = waived orders + 1. */
  | { kind: "restore_use"; discountId: string | null; code: string; usageLimit: number };

export interface Decision {
  /** New metafield state, or null when nothing changes. */
  next: DeliveryPrivilegeState | null;
  commands: PrivilegeCommand[];
}

const NOTHING: Decision = { next: null, commands: [] };
const pence = (gbp: number) => Math.round(gbp * 100);

/**
 * Pure state transition. `current` is the customer's metafield state (or null).
 * Never throws; unknown or irrelevant events change nothing.
 */
export function decide(current: DeliveryPrivilegeState | null, ev: PrivilegeEvent, now: Date): Decision {
  switch (ev.type) {
    case "first_purchase": {
      if (current) return NOTHING; // one privilege per customer, ever
      const expires = new Date(ev.at.getTime() + DELIVERY_PRIVILEGE_DAYS * 86_400_000);
      const state: DeliveryPrivilegeState = {
        v: 1,
        code: privilegeCodeFor(ev.shopifyCustomerId),
        discount_id: null,
        status: "active",
        issued_at: ev.at.toISOString(),
        expires_at: expires.toISOString(),
        min_subtotal_gbp: DELIVERY_PRIVILEGE_MIN_SUBTOTAL_GBP,
        source_order_id: ev.orderId,
        source_eligible_gbp: ev.eligibleGbp,
        refunded_gbp: 0,
        refund_ids: [],
        redeemed_order_id: null,
        revoked_reason: null,
      };
      return { next: state, commands: [{ kind: "create_code", state }] };
    }
    case "order_paid": {
      if (!current || current.status !== "active") return NOTHING;
      if (ev.orderId === current.source_order_id) return NOTHING;
      const used = ev.codes.some((c) => c.trim().toUpperCase() === current.code);
      if (!used) return NOTHING;
      const waived = current.waived_order_ids ?? [];
      if (waived.includes(ev.orderId)) return NOTHING; // replay of a waived order
      if (ev.shippingCharged === false) {
        // Delivery was complimentary anyway (£60+): keep the privilege for a later order.
        const next = { ...current, waived_order_ids: [...waived, ev.orderId] };
        return { next, commands: [{ kind: "restore_use", discountId: current.discount_id, code: current.code, usageLimit: next.waived_order_ids.length + 1 }] };
      }
      return { next: { ...current, status: "redeemed", redeemed_order_id: ev.orderId }, commands: [] };
    }
    case "refund": {
      if (!current || ev.orderId !== current.source_order_id) return NOTHING;
      if (current.refund_ids.includes(ev.refundId)) return NOTHING; // each refund counts once
      const refunded = (pence(current.refunded_gbp) + pence(Math.max(0, ev.refundedEligibleGbp))) / 100;
      const base = { ...current, refunded_gbp: refunded, refund_ids: [...current.refund_ids, ev.refundId] };
      const fullyRefunded = pence(refunded) >= pence(current.source_eligible_gbp) && current.source_eligible_gbp > 0;
      if (fullyRefunded && current.status === "active") {
        return {
          next: { ...base, status: "revoked", revoked_reason: "refunded" },
          commands: [{ kind: "deactivate_code", discountId: current.discount_id, code: current.code }],
        };
      }
      return { next: base, commands: [] };
    }
    case "cancelled": {
      if (!current || ev.orderId !== current.source_order_id || current.status !== "active") return NOTHING;
      return {
        next: { ...current, status: "revoked", revoked_reason: "cancelled" },
        commands: [{ kind: "deactivate_code", discountId: current.discount_id, code: current.code }],
      };
    }
  }
  void now;
  return NOTHING;
}

/** Days remaining (ceil), 0 when expired. For display parity with the theme. */
export function daysRemaining(state: DeliveryPrivilegeState, now: Date): number {
  const ms = Date.parse(state.expires_at) - now.getTime();
  return ms <= 0 ? 0 : Math.ceil(ms / 86_400_000);
}

// ---------------------------------------------------------------------------
// I/O: Shopify Admin GraphQL (free-shipping code + customer metafield)
// ---------------------------------------------------------------------------

export interface GraphqlRequester {
  request<T>(query: string, variables: Record<string, unknown>): Promise<T>;
}

const READ_STATE = `query($id: ID!) { customer(id: $id) { metafield(namespace: "${DELIVERY_PRIVILEGE_NAMESPACE}", key: "${DELIVERY_PRIVILEGE_KEY}") { value } } }`;
const WRITE_STATE = `mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { field message } } }`;
// Exact lookup. (`codeDiscountNodes(query: "code:…")` is not a reliable filter: staging returned unrelated discounts.)
const FIND_CODE = `query($c: String!) { codeDiscountNodeByCode(code: $c) { id } }`;
const CREATE_CODE = `mutation($d: DiscountCodeFreeShippingInput!) { discountCodeFreeShippingCreate(freeShippingCodeDiscount: $d) { codeDiscountNode { id } userErrors { field message code } } }`;
const RESTORE_USE = `mutation($id: ID!, $d: DiscountCodeFreeShippingInput!) { discountCodeFreeShippingUpdate(id: $id, freeShippingCodeDiscount: $d) { userErrors { field message } } }`;
const DEACTIVATE_CODE = `mutation($id: ID!) { discountCodeDeactivate(id: $id) { userErrors { field message } } }`;

const gid = (shopifyCustomerId: string) => `gid://shopify/Customer/${shopifyCustomerId}`;

export async function readPrivilege(api: GraphqlRequester, shopifyCustomerId: string): Promise<DeliveryPrivilegeState | null> {
  const r = await api.request<{ customer: { metafield: { value: string } | null } | null }>(READ_STATE, { id: gid(shopifyCustomerId) });
  const raw = r.customer?.metafield?.value;
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as DeliveryPrivilegeState;
    return s && s.v === 1 && typeof s.code === "string" ? s : null;
  } catch {
    return null;
  }
}

async function writePrivilege(api: GraphqlRequester, shopifyCustomerId: string, state: DeliveryPrivilegeState): Promise<void> {
  const r = await api.request<{ metafieldsSet: { userErrors: Array<{ message: string }> } }>(WRITE_STATE, {
    m: [{ ownerId: gid(shopifyCustomerId), namespace: DELIVERY_PRIVILEGE_NAMESPACE, key: DELIVERY_PRIVILEGE_KEY, type: "json", value: JSON.stringify(state) }],
  });
  if (r.metafieldsSet.userErrors.length) throw new Error(`metafieldsSet: ${r.metafieldsSet.userErrors.map((e) => e.message).join("; ")}`);
}

async function findCodeId(api: GraphqlRequester, code: string): Promise<string | null> {
  const r = await api.request<{ codeDiscountNodeByCode: { id: string } | null }>(FIND_CODE, { c: code });
  return r.codeDiscountNodeByCode?.id ?? null;
}

export function freeShippingInput(state: DeliveryPrivilegeState, shopifyCustomerId: string): Record<string, unknown> {
  return {
    title: `Delivery privilege ${state.code}`,
    code: state.code,
    startsAt: state.issued_at,
    endsAt: state.expires_at,
    customerSelection: { customers: { add: [gid(shopifyCustomerId)] } },
    destination: { all: true },
    minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: state.min_subtotal_gbp.toFixed(2) } },
    // Customer-locked, so the usage limit alone makes it single-use; "once per
    // customer" is off so a waived £60+ order can hand its use back.
    usageLimit: 1,
    appliesOncePerCustomer: false,
    // Lets a points reward (order discount) be used on the same repeat order.
    combinesWith: { orderDiscounts: true, productDiscounts: true, shippingDiscounts: false },
  };
}

/** Creates the code, or adopts it if a previous attempt already created it. */
async function ensureCode(api: GraphqlRequester, state: DeliveryPrivilegeState, shopifyCustomerId: string): Promise<string> {
  const existing = await findCodeId(api, state.code);
  if (existing) return existing;
  const r = await api.request<{ discountCodeFreeShippingCreate: { codeDiscountNode: { id: string } | null; userErrors: Array<{ message: string }> } }>(
    CREATE_CODE,
    { d: freeShippingInput(state, shopifyCustomerId) },
  );
  const p = r.discountCodeFreeShippingCreate;
  if (p.codeDiscountNode?.id) return p.codeDiscountNode.id;
  const again = await findCodeId(api, state.code); // lost a race with a concurrent retry
  if (again) return again;
  throw new Error(`discountCodeFreeShippingCreate: ${p.userErrors.map((e) => e.message).join("; ")}`);
}

export interface DeliveryPrivilegeDeps {
  api: GraphqlRequester;
  /** Resolves the Shopify customer of an order (refund webhooks carry none). */
  db?: { query<R>(sql: string, values: unknown[]): Promise<{ rows: R[] }> };
  now?: () => Date;
}

const LEGACY_ORDER_CUSTOMER_SQL = `
  SELECT c.shopify_customer_id::text AS id FROM ledger_entries l
    JOIN customers c ON c.id = l.customer_id
   WHERE l.order_reference = $1 AND l.entry_type = 'earn_order'
   ORDER BY l.created_at ASC LIMIT 1`;
// V4 orders hold their earning pending until maturity, so they are resolved from
// v4_orders as well. Used only when the V4 rule version (and its migration) is active.
const V4_ORDER_CUSTOMER_SQL = `
  SELECT id FROM (
    SELECT c.shopify_customer_id::text AS id, l.created_at AS at FROM ledger_entries l
      JOIN customers c ON c.id = l.customer_id
     WHERE l.order_reference = $1 AND l.entry_type = 'earn_order'
    UNION ALL
    SELECT c.shopify_customer_id::text, o.created_at FROM v4_orders o
      JOIN customers c ON c.id = o.customer_id
     WHERE o.shopify_order_id = $1
  ) x ORDER BY at ASC LIMIT 1`;

/** Processes one event idempotently: read → decide → side effects → write. */
export async function processDeliveryPrivilegeJob(input: DeliveryPrivilegeJob, deps: DeliveryPrivilegeDeps): Promise<Decision> {
  const now = deps.now ? deps.now() : new Date();
  let job = input;
  if (!job.shopifyCustomerId) {
    if (!deps.db || !/^\d+$/.test(job.orderId)) return NOTHING;
    const r = await deps.db.query<{ id: string }>(isV4Active() ? V4_ORDER_CUSTOMER_SQL : LEGACY_ORDER_CUSTOMER_SQL, [job.orderId]);
    const id = r.rows[0]?.id;
    if (!id) return NOTHING; // an order with no earning cannot have unlocked a privilege
    job = { ...job, shopifyCustomerId: id };
  }
  const event: PrivilegeEvent = job.type === "first_purchase" ? { ...job, at: job.at ? new Date(job.at) : now } as PrivilegeEvent : job;
  const current = await readPrivilege(deps.api, job.shopifyCustomerId);
  // A previous attempt may have written state but crashed before the code: finish it.
  if (current && current.status === "active" && !current.discount_id && job.type === "first_purchase") {
    const id = await ensureCode(deps.api, current, job.shopifyCustomerId);
    await writePrivilege(deps.api, job.shopifyCustomerId, { ...current, discount_id: id });
    return { next: { ...current, discount_id: id }, commands: [] };
  }
  const decision = decide(current, event, now);
  if (!decision.next) return decision;
  let next = decision.next;
  for (const cmd of decision.commands) {
    if (cmd.kind === "create_code") {
      await writePrivilege(deps.api, job.shopifyCustomerId, next); // record intent first (idempotent)
      next = { ...next, discount_id: await ensureCode(deps.api, next, job.shopifyCustomerId) };
    } else if (cmd.kind === "restore_use") {
      const id = cmd.discountId ?? (await findCodeId(deps.api, cmd.code));
      if (!id) throw new Error(`restore_use: code ${cmd.code} not found`);
      const r = await deps.api.request<{ discountCodeFreeShippingUpdate: { userErrors: Array<{ message: string }> } }>(RESTORE_USE, {
        id,
        d: { usageLimit: cmd.usageLimit, appliesOncePerCustomer: false },
      });
      if (r.discountCodeFreeShippingUpdate.userErrors.length) throw new Error(`discountCodeFreeShippingUpdate: ${r.discountCodeFreeShippingUpdate.userErrors.map((e) => e.message).join("; ")}`);
    } else if (cmd.kind === "deactivate_code") {
      const id = cmd.discountId ?? (await findCodeId(deps.api, cmd.code));
      if (id) {
        const r = await deps.api.request<{ discountCodeDeactivate: { userErrors: Array<{ message: string }> } }>(DEACTIVATE_CODE, { id });
        if (r.discountCodeDeactivate.userErrors.length) throw new Error(`discountCodeDeactivate: ${r.discountCodeDeactivate.userErrors.map((e) => e.message).join("; ")}`);
      }
    }
  }
  await writePrivilege(deps.api, job.shopifyCustomerId, next);
  return { next, commands: decision.commands };
}

// ---------------------------------------------------------------------------
// Event extraction from webhook payloads (pure)
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "number" || typeof v === "string") && String(v).trim() !== "" ? String(v) : null;

export function orderPaidEvent(payload: unknown): { shopifyCustomerId: string; orderId: string; codes: string[]; shippingCharged: boolean } | null {
  const p = (payload ?? {}) as Obj;
  const customer = (p.customer ?? {}) as Obj;
  const shopifyCustomerId = str(customer.id), orderId = str(p.id);
  if (!shopifyCustomerId || !orderId) return null;
  const codes = Array.isArray(p.discount_codes) ? (p.discount_codes as Obj[]).map((d) => String(d?.code ?? "")).filter(Boolean) : [];
  // `shipping_lines[].price` is the rate price BEFORE discounts (the privilege
  // shows up in `discounted_price`). All zero (or none) => nothing was saved.
  const lines = Array.isArray(p.shipping_lines) ? (p.shipping_lines as Obj[]) : [];
  const shippingCharged = lines.some((l) => Number(l?.price ?? 0) > 0);
  return { shopifyCustomerId, orderId, codes, shippingCharged };
}

export function cancelledEvent(payload: unknown): { shopifyCustomerId: string; orderId: string } | null {
  const p = (payload ?? {}) as Obj;
  const shopifyCustomerId = str(((p.customer ?? {}) as Obj).id), orderId = str(p.id);
  return shopifyCustomerId && orderId ? { shopifyCustomerId, orderId } : null;
}

/** Job publisher (pg-boss `send`), declared structurally. */
export interface DeliveryPrivilegeEnqueuer {
  enqueue(job: DeliveryPrivilegeJob, key: string): Promise<void>;
}

export class PgBossDeliveryPrivilegeEnqueuer implements DeliveryPrivilegeEnqueuer {
  constructor(private readonly boss: { send(name: string, data: object, options: object): Promise<string | null> }) {}
  async enqueue(job: DeliveryPrivilegeJob, key: string): Promise<void> {
    await this.boss.send(DELIVERY_PRIVILEGE_JOB, { ...job }, { singletonKey: key, retryLimit: 6, retryDelay: 30, retryBackoff: true });
  }
}

export async function registerDeliveryPrivilegeWorker(
  consumer: { work(name: string, handler: (jobs: Array<{ data: DeliveryPrivilegeJob }>) => Promise<void>): Promise<string> },
  deps: DeliveryPrivilegeDeps,
): Promise<string> {
  return consumer.work(DELIVERY_PRIVILEGE_JOB, async (jobs) => {
    for (const job of jobs) await processDeliveryPrivilegeJob(job.data, deps);
  });
}
