import { describe, expect, it } from "vitest";
import { isPermitted } from "./permissions.js";
import { retentionOf, buckets, computeCommerce, londonDay, resolveRange, type ExecCustomer, type ExecOrder } from "./executive.js";

const now = new Date("2026-12-13T10:00:00Z");
const o = (p: Partial<ExecOrder>): ExecOrder => ({ id: p.name ?? "1", name: "#1", createdAt: "2026-12-10T12:00:00Z", cancelledAt: null, test: false, synthetic: false, customerId: "c1",
  subtotal: 90, discounts: 10, shipping: 5, tax: 15, total: 110, refunds: [], discountCodes: [], lines: [{ title: "Oud", quantity: 1, discounted: 90 }], delivery: "awaiting_fulfilment", ...p });

describe("Europe/London business dates and periods", () => {
  it("uses London dates across the BST boundary", () => {
    expect(londonDay("2026-06-30T23:30:00Z")).toBe("2026-07-01"); // BST: 00:30 next day
    expect(londonDay("2026-12-31T23:30:00Z")).toBe("2026-12-31"); // GMT
  });
  it("previous period has equal length and ends the day before", () => {
    const { range, previous } = resolveRange("7d", now);
    expect(range).toEqual({ from: "2026-12-07", to: "2026-12-13" });
    expect(previous).toEqual({ from: "2026-11-30", to: "2026-12-06" });
    expect(resolveRange("custom", now, { from: "2026-12-01", to: "2026-12-10" }).previous).toEqual({ from: "2026-11-21", to: "2026-11-30" });
    expect(resolveRange("all", now, undefined, "2026-07-01").previous).toBeNull();
    expect(buckets({ from: "2026-01-01", to: "2026-12-13" }).unit).toBe("month");
  });
});

describe("commercial figures", () => {
  const customers: ExecCustomer[] = [{ shopifyId: "c1", createdAt: "2026-12-01T10:00:00Z", numberOfOrders: 2 }, { shopifyId: "c2", createdAt: "2026-07-01T10:00:00Z", numberOfOrders: 2 }];
  const orders = [
    o({ name: "#1", customerId: "c1", createdAt: "2026-12-08T12:00:00Z", refunds: [{ createdAt: "2026-12-11T09:00:00Z", amount: 20 }], discountCodes: ["WELCOME675"] }),
    o({ name: "#2", customerId: "c1", createdAt: "2026-12-12T12:00:00Z", cancelledAt: "2026-12-12T13:00:00Z", refunds: [{ createdAt: "2026-12-12T13:00:00Z", amount: 110 }] }),
    o({ name: "#3", customerId: "c2", createdAt: "2026-12-09T12:00:00Z" }),
    o({ name: "#T", customerId: "c1", createdAt: "2026-12-09T12:00:00Z", test: true, subtotal: 999 }),
  ];
  const r = resolveRange("7d", now);
  const c = computeCommerce(orders, customers, r.range, r.previous, now);
  it("separates gross, discounts, refunds, net, delivery and tax; excludes test and cancelled orders", () => {
    expect(c.kpis.grossSales.value).toBe(200); // (90+10) × 2 kept orders
    expect(c.kpis.discounts.value).toBe(20);
    expect(c.kpis.refunds.value).toBe(20); // refund on the cancelled order excluded
    expect(c.kpis.netSales.value).toBe(160);
    expect(c.kpis.delivery.value).toBe(10);
    expect(c.kpis.tax.value).toBe(30);
    expect(c.kpis.orders.value).toBe(3); // placed, non-test (incl. cancelled)
    expect(c.kpis.cancelled.value).toBe(1);
    expect(c.kpis.aov.value).toBe(90);
    expect(c.coverage.testOrdersExcluded).toBe(1);
    expect(c.series.points.reduce((a, p) => a + p.netSales, 0)).toBe(160);
    expect(c.discountCodes[0]).toMatchObject({ code: "WELCOME675", orders: 1, amountGBP: 10 });
  });
  it("counts a customer with older hidden orders as returning, never new", () => {
    // c2 has 2 lifetime orders but only 1 visible → returning; c1's first order is in range → new
    expect(c.kpis.newCustomers.value).toBe(1);
    expect(c.kpis.returningCustomers.value).toBe(1);
    expect(c.coverage.hiddenOrders).toBe(1);
  });
  it("marks ranges before the visible window incomplete and withholds comparisons", () => {
    const y = resolveRange("90d", now);
    const c2 = computeCommerce(orders, customers, y.range, y.previous, now);
    expect(c2.coverage.complete).toBe(false);
    expect(c2.coverage.note).toContain("read_all_orders");
    expect(c2.kpis.netSales.previous).toBeNull();
    expect(c2.kpis.netSales.change).toBeNull();
    expect(c.coverage.complete).toBe(true); // 7 days is inside the window
  });
  it("is complete when Shopify's lifetime totals match the visible orders", () => {
    const all = resolveRange("all", now, undefined, "2026-07-01");
    const c3 = computeCommerce(orders, [{ shopifyId: "c1", createdAt: "2026-12-01T10:00:00Z", numberOfOrders: 2 }, { shopifyId: "c2", createdAt: "2026-07-01T10:00:00Z", numberOfOrders: 1 }], all.range, all.previous, now);
    expect(c3.coverage.complete).toBe(true);
    expect(c3.coverage.hiddenOrders).toBe(0);
  });
  it("excludes qa-synthetic orders from sales but keeps them as order history", () => {
    const syn = [...orders, o({ name: "#S", customerId: "c2", createdAt: "2026-12-10T12:00:00Z", synthetic: true, subtotal: 500 })];
    const cs = [customers[0]!, { ...customers[1]!, numberOfOrders: 2 }];
    const c4 = computeCommerce(syn, cs, r.range, r.previous, now);
    expect(c4.kpis.netSales.value).toBe(160);
    expect(c4.coverage.syntheticOrdersExcluded).toBe(1);
    expect(c4.coverage.hiddenOrders).toBe(0); // the synthetic order is visible history
    expect(c4.kpis.newCustomers.value).toBe(2); // nothing hidden now: both first orders fall in the range
    expect(c4.kpis.returningCustomers.value).toBe(0);
  });
});

describe("executive analytics permissions (server-side)", () => {
  it("allows Owner and Manager; denies Support", () => {
    expect(isPermitted("owner", "GET", "/v1/admin/console/executive")).toBe(true);
    expect(isPermitted("manager", "GET", "/v1/admin/console/executive")).toBe(true);
    expect(isPermitted("support", "GET", "/v1/admin/console/executive")).toBe(false);
    expect(isPermitted("support", "GET", "/v1/admin/analytics")).toBe(false);
  });
});

describe("retention", () => {
  const ord = (id: string, c: string | null, day: string, extra: Partial<ExecOrder> = {}): ExecOrder => ({ id, name: id, createdAt: day + "T12:00:00Z", cancelledAt: null, test: false, synthetic: false, customerId: c,
    subtotal: 10, discounts: 0, shipping: 0, tax: 0, total: 10, refunds: [], discountCodes: [], lines: [], delivery: "awaiting_fulfilment", ...extra });
  const range = { from: "2026-10-01", to: "2026-12-13" }; const keyOf = (iso: string) => londonDay(iso).slice(0, 7);
  it("frequency, repeat rate, cohorts and trend from visible orders; hidden history is separate", () => {
    const orders = [ord("1", "a", "2026-10-05"), ord("2", "a", "2026-11-06"), ord("3", "b", "2026-10-20"), ord("4", "c", "2026-11-01"), ord("5", "c", "2026-11-20", { cancelledAt: "x" }), ord("6", "h", "2026-12-01")];
    const r = retentionOf(orders, new Map([["h", 3]]), range, keyOf, ["2026-10", "2026-11", "2026-12"]);
    expect(r.frequency).toEqual({ one: 2, two: 1, threePlus: 0, unknownHistory: 1 }); // cancelled #5 ignored
    expect(r.repeatRate).toBe(33.3);
    expect(r.medianDaysBetween).toBe(32); // 5 Oct → 6 Nov
    expect(r.cohorts.find((x) => x.month === "2026-10")).toMatchObject({ size: 2, retained: [{ m: 1, pct: 50 }, { m: 2, pct: 0 }, { m: 3, pct: 0 }] });
    expect(r.trend.find((x) => x.key === "2026-11")).toMatchObject({ buyers: 2, returning: 1, rate: 50 }); // a returns, c is new
    expect(r.trend.find((x) => x.key === "2026-12")).toMatchObject({ buyers: 1, returning: 1 }); // h has hidden history
  });
  it("uses Shopify discount allocations when present", () => {
    const now = new Date("2026-12-13T10:00:00Z"); const rr = resolveRange("7d", now);
    const o = ord("9", "a", "2026-12-10", { discounts: 10, discountCodes: ["A", "B"], codeAllocations: { A: 7.5, B: 2.5 } });
    const c = computeCommerce([o], [{ shopifyId: "a", createdAt: "2026-12-01T00:00:00Z", numberOfOrders: 1 }], rr.range, rr.previous, now);
    expect(c.discountCodes.map((x) => [x.code, x.amountGBP, x.estimated])).toEqual([["A", 7.5, false], ["B", 2.5, false]]);
    expect(c.estimatedCodeOrders).toBe(0);
  });
});
