import { describe, expect, it } from "vitest";
import {
  DELIVERY_PRIVILEGE_CODE_PREFIX,
  daysRemaining,
  decide,
  freeShippingInput,
  orderPaidEvent,
  privilegeCodeFor,
  processDeliveryPrivilegeJob,
  type DeliveryPrivilegeState,
  type GraphqlRequester,
} from "./deliveryPrivilege.js";
import { dispatchWebhookJob } from "../worker.js";

const T0 = new Date("2026-12-11T10:00:00Z");
const first = (over = {}) => ({ type: "first_purchase" as const, shopifyCustomerId: "9001", orderId: "5001", eligibleGbp: 42.5, at: T0, ...over });
const issued = () => decide(null, first(), T0).next as DeliveryPrivilegeState;

describe("delivery privilege rules", () => {
  it("first purchase issues ONE privilege: £35 minimum, 30 days, customer-specific code", () => {
    const d = decide(null, first(), T0);
    expect(d.commands.map((c) => c.kind)).toEqual(["create_code"]);
    expect(d.next).toMatchObject({ status: "active", min_subtotal_gbp: 35, source_order_id: "5001", expires_at: "2027-01-10T10:00:00.000Z" });
    expect(d.next!.code).toBe(privilegeCodeFor("9001"));
    expect(d.next!.code.startsWith(DELIVERY_PRIVILEGE_CODE_PREFIX)).toBe(true);
    expect(privilegeCodeFor("9001")).not.toBe(privilegeCodeFor("9002"));
  });
  it("never issues a second privilege (replay, retry, or a later 'first purchase')", () => {
    expect(decide(issued(), first({ orderId: "5999" }), T0)).toEqual({ next: null, commands: [] });
    expect(decide({ ...issued(), status: "redeemed" }, first(), T0).next).toBeNull();
  });
  it("redeemed only by a DIFFERENT paid order that used the code", () => {
    const s = issued();
    expect(decide(s, { type: "order_paid", shopifyCustomerId: "9001", orderId: "5001", codes: [s.code] }, T0).next).toBeNull();
    expect(decide(s, { type: "order_paid", shopifyCustomerId: "9001", orderId: "5002", codes: ["ATHOOR15"] }, T0).next).toBeNull();
    expect(decide(s, { type: "order_paid", shopifyCustomerId: "9001", orderId: "5002", codes: [s.code.toLowerCase()] }, T0).next).toMatchObject({ status: "redeemed", redeemed_order_id: "5002" });
  });
  it("cancelling the unlocking order revokes an unredeemed privilege and deactivates the code", () => {
    const d = decide(issued(), { type: "cancelled", shopifyCustomerId: "9001", orderId: "5001" }, T0);
    expect(d.next).toMatchObject({ status: "revoked", revoked_reason: "cancelled" });
    expect(d.commands[0]).toMatchObject({ kind: "deactivate_code" });
    expect(decide(issued(), { type: "cancelled", shopifyCustomerId: "9001", orderId: "7777" }, T0).next).toBeNull();
    expect(decide({ ...issued(), status: "redeemed" }, { type: "cancelled", shopifyCustomerId: "9001", orderId: "5001" }, T0).next).toBeNull();
  });
  it("partial refunds accumulate once each; a FULL refund revokes", () => {
    let s = issued();
    let d = decide(s, { type: "refund", shopifyCustomerId: "9001", orderId: "5001", refundId: "r1", refundedEligibleGbp: 20 }, T0);
    expect(d.next).toMatchObject({ status: "active", refunded_gbp: 20 });
    s = d.next!;
    expect(decide(s, { type: "refund", shopifyCustomerId: "9001", orderId: "5001", refundId: "r1", refundedEligibleGbp: 20 }, T0).next).toBeNull(); // replay
    d = decide(s, { type: "refund", shopifyCustomerId: "9001", orderId: "5001", refundId: "r2", refundedEligibleGbp: 22.5 }, T0);
    expect(d.next).toMatchObject({ status: "revoked", revoked_reason: "refunded", refunded_gbp: 42.5 });
    expect(d.commands[0]).toMatchObject({ kind: "deactivate_code" });
  });
  it("a delivery-only refund (0 eligible) never revokes", () => {
    expect(decide(issued(), { type: "refund", shopifyCustomerId: "9001", orderId: "5001", refundId: "r9", refundedEligibleGbp: 0 }, T0).next).toMatchObject({ status: "active" });
  });
  it("days remaining counts down and reaches 0 at expiry", () => {
    expect(daysRemaining(issued(), T0)).toBe(30);
    expect(daysRemaining(issued(), new Date("2027-01-10T09:00:00Z"))).toBe(1);
    expect(daysRemaining(issued(), new Date("2027-01-10T10:00:00Z"))).toBe(0);
  });
  it("Shopify code: customer-locked, single use, £35 minimum, ends at expiry, combines with a points reward only", () => {
    expect(freeShippingInput(issued(), "9001")).toMatchObject({
      code: privilegeCodeFor("9001"),
      endsAt: "2027-01-10T10:00:00.000Z",
      usageLimit: 1,
      appliesOncePerCustomer: false,
      customerSelection: { customers: { add: ["gid://shopify/Customer/9001"] } },
      minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: "35.00" } },
      combinesWith: { orderDiscounts: true, productDiscounts: true, shippingDiscounts: false },
    });
  });
  it("extracts paid-order events", () => {
    expect(orderPaidEvent({ id: 5002, customer: { id: 9001 }, discount_codes: [{ code: "X" }] })).toEqual({ shopifyCustomerId: "9001", orderId: "5002", codes: ["X"], shippingCharged: false });
    // privilege applied to a £2.99 rate: price is pre-discount, so delivery WAS charged
    expect(orderPaidEvent({ id: 5003, customer: { id: 9001 }, shipping_lines: [{ price: "2.99", discounted_price: "0.00" }] })?.shippingCharged).toBe(true);
    // £60+ complimentary rate
    expect(orderPaidEvent({ id: 5004, customer: { id: 9001 }, shipping_lines: [{ price: "0.00", discounted_price: "0.00" }] })?.shippingCharged).toBe(false);
    expect(orderPaidEvent({ id: 5002 })).toBeNull(); // guest checkout
  });
  it("an order that shipped free anyway (£60+) does not consume the privilege", () => {
    const s = issued();
    const paid = (orderId: string, shippingCharged?: boolean) => ({ type: "order_paid" as const, shopifyCustomerId: "9001", orderId, codes: [s.code], shippingCharged });
    const w1 = decide(s, paid("6001", false), T0);
    expect(w1.next).toMatchObject({ status: "active", waived_order_ids: ["6001"] });
    expect(w1.commands).toEqual([{ kind: "restore_use", discountId: null, code: s.code, usageLimit: 2 }]);
    expect(decide(w1.next, paid("6001", false), T0)).toEqual({ next: null, commands: [] }); // replay
    const w2 = decide(w1.next, paid("6002", false), T0);
    expect(w2.commands[0]).toMatchObject({ kind: "restore_use", usageLimit: 3 });
    // a later order where delivery was charged redeems it
    expect(decide(w2.next, paid("6003", true), T0).next).toMatchObject({ status: "redeemed", redeemed_order_id: "6003" });
    // jobs queued before the field existed keep the old behaviour
    expect(decide(s, paid("6004"), T0).next).toMatchObject({ status: "redeemed" });
  });
});

/** Fake Shopify: one metafield, a code table, and call log. */
function fakeShopify(opts: { createFails?: boolean } = {}) {
  const meta = new Map<string, string>();
  const codes = new Map<string, { id: string; active: boolean }>();
  const calls: string[] = [];
  const api: GraphqlRequester = {
    async request<T>(q: string, v: Record<string, unknown>): Promise<T> {
      const op = /metafieldsSet/.test(q) ? "write" : /discountCodeFreeShippingCreate/.test(q) ? "create" : /discountCodeFreeShippingUpdate/.test(q) ? "restore" : /discountCodeDeactivate/.test(q) ? "deactivate" : /codeDiscountNodes/.test(q) ? "find" : "read";
      calls.push(op);
      if (op === "read") { const raw = meta.get(String(v.id)); return { customer: { metafield: raw ? { value: raw } : null } } as T; }
      if (op === "write") { const m = (v.m as Array<{ ownerId: string; value: string }>)[0]!; meta.set(m.ownerId, m.value); return { metafieldsSet: { userErrors: [] } } as T; }
      if (op === "find") { const code = String(v.q).replace("code:", ""); const c = codes.get(code); return { codeDiscountNodes: { nodes: c ? [{ id: c.id, codeDiscount: { codes: { nodes: [{ code }] } } }] : [] } } as T; }
      if (op === "restore") { for (const c of codes.values()) if (c.id === v.id) (c as { limit?: number }).limit = (v.d as { usageLimit: number }).usageLimit; return { discountCodeFreeShippingUpdate: { userErrors: [] } } as T; }
      if (op === "create") {
        if (opts.createFails) throw new Error("network");
        const d = v.d as { code: string }; const id = `gid://shopify/DiscountCodeNode/${codes.size + 1}`; codes.set(d.code, { id, active: true });
        return { discountCodeFreeShippingCreate: { codeDiscountNode: { id }, userErrors: [] } } as T;
      }
      for (const c of codes.values()) if (c.id === v.id) c.active = false;
      return { discountCodeDeactivate: { userErrors: [] } } as T;
    },
  };
  const state = () => { const raw = meta.get("gid://shopify/Customer/9001"); return raw ? (JSON.parse(raw) as DeliveryPrivilegeState) : null; };
  return { api, codes, calls, state };
}

describe("processing (idempotent Shopify side effects)", () => {
  const job = { type: "first_purchase" as const, shopifyCustomerId: "9001", orderId: "5001", eligibleGbp: 42.5, at: T0.toISOString() };
  it("issues once; a replay creates nothing", async () => {
    const f = fakeShopify();
    await processDeliveryPrivilegeJob(job as never, { api: f.api, now: () => T0 });
    await processDeliveryPrivilegeJob(job as never, { api: f.api, now: () => T0 });
    expect(f.codes.size).toBe(1);
    expect(f.state()).toMatchObject({ status: "active", discount_id: "gid://shopify/DiscountCodeNode/1" });
  });
  it("a crash after recording intent is completed by the retry (no lost or duplicate code)", async () => {
    const broken = fakeShopify({ createFails: true });
    await expect(processDeliveryPrivilegeJob(job as never, { api: broken.api, now: () => T0 })).rejects.toThrow("network");
    expect(broken.state()).toMatchObject({ status: "active", discount_id: null });
    // Same store, Shopify healthy again: the retry finishes the job.
    const healthy = fakeShopify();
    for (const [k, v] of [["gid://shopify/Customer/9001", JSON.stringify(broken.state())]] as const) await healthy.api.request("mutation metafieldsSet", { m: [{ ownerId: k, value: v }] });
    await processDeliveryPrivilegeJob(job as never, { api: healthy.api, now: () => T0 });
    expect(healthy.codes.size).toBe(1);
    expect(healthy.state()?.discount_id).toBe("gid://shopify/DiscountCodeNode/1");
  });
  it("adopts a code that already exists in Shopify instead of failing", async () => {
    const f = fakeShopify();
    f.codes.set(privilegeCodeFor("9001"), { id: "gid://shopify/DiscountCodeNode/77", active: true });
    await processDeliveryPrivilegeJob(job as never, { api: f.api, now: () => T0 });
    expect(f.codes.size).toBe(1);
    expect(f.state()?.discount_id).toBe("gid://shopify/DiscountCodeNode/77");
  });
  it("a waived £60+ order raises the Shopify usage limit and keeps the privilege active", async () => {
    const f = fakeShopify();
    await processDeliveryPrivilegeJob(job as never, { api: f.api, now: () => T0 });
    const code = privilegeCodeFor("9001");
    const paid = { type: "order_paid" as const, shopifyCustomerId: "9001", orderId: "6001", codes: [code], shippingCharged: false };
    await processDeliveryPrivilegeJob(paid, { api: f.api, now: () => T0 });
    await processDeliveryPrivilegeJob(paid, { api: f.api, now: () => T0 }); // replay
    expect((f.codes.get(code) as { limit?: number }).limit).toBe(2);
    expect(f.calls.filter((c) => c === "restore")).toHaveLength(1);
    expect(f.state()).toMatchObject({ status: "active", waived_order_ids: ["6001"] });
  });
  it("cancellation deactivates the Shopify code", async () => {
    const f = fakeShopify();
    await processDeliveryPrivilegeJob(job as never, { api: f.api, now: () => T0 });
    await processDeliveryPrivilegeJob({ type: "cancelled", shopifyCustomerId: "9001", orderId: "5001" }, { api: f.api, now: () => T0 });
    expect([...f.codes.values()][0]!.active).toBe(false);
    expect(f.state()).toMatchObject({ status: "revoked" });
  });
  it("refund without a customer id resolves the customer from the order's earning", async () => {
    const f = fakeShopify();
    await processDeliveryPrivilegeJob(job as never, { api: f.api, now: () => T0 });
    const db = { query: async () => ({ rows: [{ id: "9001" }] as never[] }) };
    await processDeliveryPrivilegeJob({ type: "refund", shopifyCustomerId: "", orderId: "5001", refundId: "r1", refundedEligibleGbp: 42.5 }, { api: f.api, db, now: () => T0 });
    expect(f.state()).toMatchObject({ status: "revoked", revoked_reason: "refunded" });
  });
});

describe("webhook dispatch wiring", () => {
  function deps(outcome: unknown) {
    const enqueued: Array<{ type: string; key: string }> = [];
    return {
      enqueued,
      d: {
        repo: {} as never,
        transactor: { transaction: async () => outcome } as never,
        deliveryPrivilege: { enqueue: async (j: { type: string }, key: string) => { enqueued.push({ type: j.type, key }); } },
      },
    };
  }
  const paid = (codes: string[] = []) => ({ webhookId: "w1", topic: "orders/paid", payload: { id: 5001, customer: { id: 9001 }, current_subtotal_price: "42.50", discount_codes: codes.map((code) => ({ code })) } }) as never;
  it("enqueues issue ONLY when this transaction awarded the first purchase", async () => {
    for (const [o, n] of [
      [{ status: "earned", customerId: "c", firstPurchase: true }, 1],
      [{ status: "earned", customerId: "c", firstPurchase: false }, 0],
      [{ status: "already_earned", customerId: "c" }, 0],
    ] as const) {
      const { d, enqueued } = deps(o);
      await dispatchWebhookJob(paid(), d as never);
      expect(enqueued.filter((e) => e.type === "first_purchase").length).toBe(n);
    }
  });
  it("enqueues a redemption check when a paid order carries a privilege code", async () => {
    const { d, enqueued } = deps({ status: "earned", customerId: "c", firstPurchase: false });
    await dispatchWebhookJob(paid([privilegeCodeFor("9001")]), d as never);
    expect(enqueued.map((e) => e.type)).toEqual(["order_paid"]);
  });
  it("is fully inert when the feature is off (no enqueuer)", async () => {
    const { d } = deps({ status: "earned", customerId: "c", firstPurchase: true });
    const off = { ...d, deliveryPrivilege: undefined };
    await expect(dispatchWebhookJob(paid(), off as never)).resolves.toBeUndefined();
  });
});
