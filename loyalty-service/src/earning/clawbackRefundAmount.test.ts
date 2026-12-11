import { describe, expect, it } from "vitest";
import { computeRefundRawClawback, deriveRefundedEligibleAmount, resolveOrderEarnRate } from "./clawback.js";

const tx = (amount: string, status = "success", kind = "refund") => ({ kind, status, amount });

describe("refunded eligible amount (refunds/create)", () => {
  it.each([
    ["amount-only £20 (real staging #1010 shape)", { order_id: 1, refund_line_items: [], transactions: [tx("20.00")], order_adjustments: [{ kind: "refund_discrepancy", amount: "-20.00", tax_amount: "0.00" }] }, 20],
    ["one of two lines (real staging #1011 shape)", { order_id: 1, refund_line_items: [{ subtotal: 25, total_tax: 0 }], transactions: [tx("25.00")] }, 25],
    ["line refund with tax returns only the pre-tax subtotal", { refund_line_items: [{ subtotal: 25, total_tax: 5 }], transactions: [tx("30.00")] }, 25],
    ["delivery-only refund (refund_shipping_lines) earns no points back", { refund_line_items: [], transactions: [tx("3.95")], refund_shipping_lines: [{ subtotal_amount_set: { shop_money: { amount: "3.95" } } }] }, 0],
    ["delivery-only refund (shipping_refund adjustment)", { refund_line_items: [], transactions: [tx("3.95")], order_adjustments: [{ kind: "shipping_refund", amount: "-3.95", tax_amount: "0.00" }] }, 0],
    ["item plus delivery counts only the item", { refund_line_items: [{ subtotal: 45, total_tax: 0 }], transactions: [tx("48.95")], refund_shipping_lines: [{ subtotal_amount_set: { shop_money: { amount: "3.95" } } }] }, 45],
    ["item refunded with less money still counts the item", { refund_line_items: [{ subtotal: 25 }], transactions: [tx("20.00")] }, 25],
    ["item plus an extra goodwill amount counts both", { refund_line_items: [{ subtotal: 25 }], transactions: [tx("30.00")] }, 30],
    ["failed and non-refund transactions are ignored", { refund_line_items: [], transactions: [tx("20.00", "failure"), tx("5.00", "success", "sale")] }, 0],
    ["no transactions keeps the line-item behaviour", { refund_line_items: [{ subtotal_set: { shop_money: { amount: "12.50" } } }] }, 12.5],
    ["pence are exact", { refund_line_items: [], transactions: [tx("0.10"), tx("0.20")] }, 0.3],
    ["malformed payload", "nonsense", 0],
  ])("%s", (_name, payload, expected) => {
    expect(deriveRefundedEligibleAmount(payload)).toBe(expected);
  });
});

describe("refund clawback uses the order's own multiplier", () => {
  it("silver x1.5: a £20 amount-only refund claws back 30 points", () => {
    expect(computeRefundRawClawback({ refundedEligibleAmount: 20, earnRate: 1.5, totalEarned: 108 })).toBe(30);
  });
  it("bronze x1: a £25 line refund claws back 25 points", () => {
    expect(computeRefundRawClawback({ refundedEligibleAmount: 25, earnRate: 1, totalEarned: 50 })).toBe(25);
  });

  function fakeDb(rows: { earn?: { customer_id: string; created_at: Date } | null; change?: string | null | undefined; current?: string }) {
    return {
      async query(sql: string) {
        if (sql.includes("entry_type = 'earn_order'")) return { rows: rows.earn ? [rows.earn] : [] } as never;
        if (sql.includes("tier_change_history")) return { rows: rows.change !== undefined ? [{ from_tier: rows.change }] : [] } as never;
        if (sql.includes("FROM customers")) return { rows: [{ tier: rows.current ?? "bronze" }] } as never;
        throw new Error("unexpected " + sql);
      },
    };
  }
  const earn = { customer_id: "c1", created_at: new Date("2026-12-10T18:49:16Z") };

  it("no tier change since the order: current tier (silver) -> 1.5", async () => {
    expect(await resolveOrderEarnRate(fakeDb({ earn, current: "silver" }), 1)).toBe(1.5);
  });
  it("customer moved up after the order: the tier BEFORE the order applies", async () => {
    expect(await resolveOrderEarnRate(fakeDb({ earn, change: "bronze", current: "silver" }), 1)).toBe(1);
  });
  it("first change has no from_tier (initial assignment): bronze", async () => {
    expect(await resolveOrderEarnRate(fakeDb({ earn, change: null, current: "gold" }), 1)).toBe(1);
  });
  it("order earned nothing: rate 1 and the clawback no-ops elsewhere", async () => {
    expect(await resolveOrderEarnRate(fakeDb({ earn: null }), 1)).toBe(1);
  });
});

describe("handleRefundJob applies the order's earn rate end to end", () => {
  // Real staging #1012: silver member, earned 108 on £72.50, nothing clawed yet.
  function harness(tier: string) {
    const appended: Array<{ points: number }> = [];
    const db = {
      async query(sql: string) {
        if (/entry_type = 'earn_order'\s+ORDER BY/.test(sql)) return { rows: [{ customer_id: "c1", created_at: new Date("2026-12-10T18:49:17Z") }] } as never;
        if (sql.includes("tier_change_history")) return { rows: [] } as never;
        if (sql.includes("FROM customers")) return { rows: [{ tier, lifetime_spend_gbp: "422.50" }] } as never;
        if (sql.includes("source_event_id = $3")) return { rows: [] } as never;
        if (/SUM\(points\)/.test(sql) && /entry_type = 'clawback'/.test(sql)) return { rows: [{ total: "0" }] } as never;
        if (/SUM\(points\)/.test(sql) && /earn_first_purchase/.test(sql)) return { rows: [{ total: "108" }] } as never;
        if (/SELECT customer_id\s+FROM ledger_entries/.test(sql)) return { rows: [{ customer_id: "c1" }] } as never;
        return { rows: [] } as never;
      },
    };
    const repo = { append: async (e: { points: number }) => (appended.push(e), { ...e, id: "x" }) } as never;
    const transactor = { transaction: <T,>(fn: (tx: typeof db) => Promise<T>) => fn(db) } as never;
    return { appended, deps: { repo, transactor, policy: { allowNegative: true, allowTierDowngradeOnClawback: false } } };
  }
  const job = (amount: string) => ({
    webhookId: "wh-1",
    topic: "refunds/create",
    payload: { order_id: 19074848260295, refund_line_items: [], transactions: [{ kind: "refund", status: "success", amount }], order_adjustments: [{ kind: "refund_discrepancy", amount: "-" + amount }] },
  }) as never;

  it("silver: £30 amount-only refund claws back 45 (not 30)", async () => {
    const { appended, deps } = harness("silver");
    const { handleRefundJob } = await import("./clawback.js");
    await handleRefundJob(job("30.00"), deps);
    expect(appended.map((e) => e.points)).toEqual([-45]);
  });
  it("bronze: £30 amount-only refund claws back 30", async () => {
    const { appended, deps } = harness("bronze");
    const { handleRefundJob } = await import("./clawback.js");
    await handleRefundJob(job("30.00"), deps);
    expect(appended.map((e) => e.points)).toEqual([-30]);
  });
});
