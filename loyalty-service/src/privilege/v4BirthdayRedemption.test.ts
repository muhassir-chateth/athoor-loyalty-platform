import { describe, expect, it } from "vitest";
import type { QueryResult, QueryResultRow } from "pg";
import type { Queryable } from "../ledger/repository.js";
import { LedgerRepository } from "../ledger/repository.js";
import { ORDERS_PAID_TOPIC } from "../earning/order.js";
import { dispatchWebhookJob, type Transactor } from "../worker.js";
import type { WebhookJob } from "../webhooks/enqueue.js";
import type { BirthdayRewardState } from "./v4BirthdayDelivery.js";
import {
  birthdayCodeOnPaidOrder,
  markBirthdayRedeemed,
  redemptionDecision,
  type BirthdayRedemptionGateway,
  type PaidOrderEvidence,
} from "./v4BirthdayRedemption.js";

const CODE = "BDAY-ABCD-EFGH";
const state = (over: Partial<BirthdayRewardState> = {}): BirthdayRewardState => ({
  code: CODE,
  starts_at: "2026-03-15T00:00:00.000Z",
  expires_at: "2026-04-13T23:00:00.000Z",
  last_valid_date: "2026-04-13",
  amount_pence: 675,
  min_eligible_pence: 4500,
  ...over,
});
const paid = (codes: string[], customer = "111", id = "555"): PaidOrderEvidence => ({ shopifyCustomerId: customer, orderId: id, codes });

function memoryGateway(initial: Record<string, BirthdayRewardState | null>) {
  const store = { ...initial };
  const writes: Array<[string, BirthdayRewardState]> = [];
  const gw: BirthdayRedemptionGateway = {
    readState: async (id) => store[id] ?? null,
    writeState: async (id, s) => { writes.push([id, s]); store[id] = s; },
  };
  return { gw, store, writes };
}

describe("birthdayCodeOnPaidOrder (orders/paid pre-filter)", () => {
  it("picks up a paid order that applied a BDAY- code", () => {
    expect(birthdayCodeOnPaidOrder({ id: 555, customer: { id: 111 }, discount_codes: [{ code: CODE }] }))
      .toEqual({ shopifyCustomerId: "111", orderId: "555", codes: [CODE] });
  });
  it("ignores orders without a birthday code, guests and malformed payloads", () => {
    expect(birthdayCodeOnPaidOrder({ id: 555, customer: { id: 111 }, discount_codes: [{ code: "ATHOOR15" }] })).toBeNull();
    expect(birthdayCodeOnPaidOrder({ id: 555, discount_codes: [{ code: CODE }] })).toBeNull();
    expect(birthdayCodeOnPaidOrder({ customer: { id: 111 }, discount_codes: [{ code: CODE }] })).toBeNull();
    expect(birthdayCodeOnPaidOrder(null)).toBeNull();
  });
});

describe("redemptionDecision", () => {
  it("redeems only the member's own stored code, case-insensitively", () => {
    expect(redemptionDecision(state(), paid([CODE.toLowerCase()]))).toBe("redeem");
    expect(redemptionDecision(state(), paid(["BDAY-ZZZZ-ZZZZ"]))).toBe("not_theirs");
    expect(redemptionDecision(null, paid([CODE]))).toBe("not_theirs");
    expect(redemptionDecision(state({ code: "" }), paid([CODE]))).toBe("not_theirs");
  });
  it("reports an already-redeemed reward without redeeming again", () => {
    expect(redemptionDecision(state({ delivery_status: "used" }), paid([CODE]))).toBe("already");
  });
});

describe("markBirthdayRedeemed", () => {
  it("marks the reward used with the order and time, keeping the rest of the state", async () => {
    const m = memoryGateway({ "111": state() });
    const r = await markBirthdayRedeemed(m.gw, paid([CODE]), new Date("2026-03-20T10:00:00Z"));
    expect(r).toBe("redeem");
    expect(m.writes).toEqual([["111", { ...state(), delivery_status: "used", redeemed_at: "2026-03-20T10:00:00.000Z", redeemed_order_id: "555" }]]);
  });
  it("writes nothing for a duplicate webhook of the same order", async () => {
    const m = memoryGateway({ "111": state() });
    await markBirthdayRedeemed(m.gw, paid([CODE]));
    await markBirthdayRedeemed(m.gw, paid([CODE]));
    expect(m.writes).toHaveLength(1);
  });
  it("never touches another member's reward", async () => {
    const m = memoryGateway({ "111": state(), "222": state({ code: "BDAY-OTHR-CODE" }) });
    expect(await markBirthdayRedeemed(m.gw, paid([CODE], "222"))).toBe("not_theirs");
    expect(m.writes).toEqual([]);
  });
  it("does nothing for a member with no birthday reward", async () => {
    const m = memoryGateway({});
    expect(await markBirthdayRedeemed(m.gw, paid([CODE]))).toBe("not_theirs");
    expect(m.writes).toEqual([]);
  });
});

/* orders/paid dispatch: the hook runs after the earning and can never fail it. */
class OrderFakeDb implements Queryable, Transactor {
  async query<R extends QueryResultRow = QueryResultRow>(text: string, values: unknown[] = []): Promise<QueryResult<R>> {
    const ok = (rows: QueryResultRow[]): QueryResult<R> => ({ rows: rows as R[], rowCount: rows.length, command: "SELECT", oid: 0, fields: [] });
    if (text.includes("INSERT INTO customers") || text.includes("FOR UPDATE")) return ok([{ id: "buyer-uuid", tier: "bronze", lifetime_spend_gbp: "0.00" }]);
    if (text.includes("FROM ledger_entries")) return ok([]);
    if (text.includes("INSERT INTO ledger_entries")) {
      return ok([{ id: "ledg-1", customer_id: values[0], entry_type: values[1], points: String(values[2]), reason: values[3], order_reference: null, point_lot_id: null, redemption_id: null, source_event_id: null, created_at: new Date() }]);
    }
    return ok([]);
  }
  async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> { return fn(this); }
}
const job = (codes: string[]): WebhookJob => ({
  webhookId: "wh-bday-1",
  topic: ORDERS_PAID_TOPIC,
  shopDomain: "myathoorlondon.myshopify.com",
  payload: { id: 555, current_subtotal_price: "45.00", customer: { id: 111 }, discount_codes: codes.map((code) => ({ code })) },
}) as unknown as WebhookJob;

describe("orders/paid dispatch", () => {
  it("passes a paid birthday-code order to the redemption hook", async () => {
    const db = new OrderFakeDb();
    const seen: PaidOrderEvidence[] = [];
    await dispatchWebhookJob(job([CODE]), { repo: new LedgerRepository(db), transactor: db, birthdayRedemption: async (o) => { seen.push(o); } });
    expect(seen).toEqual([{ shopifyCustomerId: "111", orderId: "555", codes: [CODE] }]);
  });
  it("does not call the hook for an order without a birthday code", async () => {
    const db = new OrderFakeDb();
    const seen: PaidOrderEvidence[] = [];
    await dispatchWebhookJob(job(["ATHOOR15"]), { repo: new LedgerRepository(db), transactor: db, birthdayRedemption: async (o) => { seen.push(o); } });
    expect(seen).toEqual([]);
  });
  it("does not fail the committed order when the hook throws", async () => {
    const db = new OrderFakeDb();
    await expect(dispatchWebhookJob(job([CODE]), { repo: new LedgerRepository(db), transactor: db, birthdayRedemption: async () => { throw new Error("Shopify 502"); } })).resolves.toBeUndefined();
  });
});
