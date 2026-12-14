import { describe, expect, it } from "vitest";
import { FinanceConfigSchema, financeReport, loadFinanceConfig, offerTable, orderEconomics, reviewDiscounts, type ShopifyDiscountSummary } from "./finance.js";

// Addendum 02 §3 assumptions: £3.99 delivery, free from £50, no reward provision (the table excludes future loyalty liabilities).
const addendum = FinanceConfigSchema.parse({ deliveryChargeGBP: 3.99, freeDeliveryFromGBP: 50, redemptionRate: 0 });
const c = (sku: string, paid: number) => orderEconomics(addendum, [{ sku, paidGBP: paid }], { promotional: true }).contributionGBP;

describe("Addendum 02 preliminary profitability model", () => {
  it.each([
    ["MAL-IDE-50ML", 50, 10.92], ["MAL-IDE-50ML", 45, 10.1], ["MAL-IDE-50ML", 42.5, 8.06], ["MAL-IDE-50ML", 43.5, 8.88],
    ["MAL-OLM-50ML", 45, 15.1], ["MAL-OLM-50ML", 40.5, 11.44], ["MAL-OLM-50ML", 38.25, 9.61],
    ["MAL-GDA-50ML", 45, 15.1], ["MAL-GDA-50ML", 40.5, 11.44], ["MAL-GDA-50ML", 38.25, 9.61],
  ])("%s at £%s contributes £%s", (sku, paid, want) => {
    expect(c(sku as string, paid as number)).toBeCloseTo(want as number, 2);
  });
  it("VAT is price ÷ 6 on VAT-inclusive totals, never on profit", () => {
    const e = orderEconomics(addendum, [{ sku: "MAL-IDE-50ML", paidGBP: 50 }], { promotional: false });
    expect(e.vatGBP).toBeCloseTo(50 / 6, 2);
    expect(e.revenueExVatGBP).toBeCloseTo(50 / 1.2, 2);
  });
  it("the conservative £3 packaging scenario is £1 per bottle lower", () => {
    const e = orderEconomics(addendum, [{ sku: "MAL-OLM-50ML-X3", paidGBP: 104.99 }], { promotional: false });
    expect(e.contributionGBP - e.contributionStressGBP).toBeCloseTo(3, 2);
  });
  it("worst-case reward provision uses the V4 points actually earned", () => {
    const worst = FinanceConfigSchema.parse({});
    const e = orderEconomics(worst, [{ sku: "MAL-IDE-50ML", paidGBP: 50 }], { promotional: false });
    expect(e.pointsEarned).toBe(50);
    expect(e.rewardProvisionGBP).toBeCloseTo(2.5, 2);
    expect(orderEconomics(worst, [{ sku: "MAL-IDE-50ML", paidGBP: 43.25 }], { promotional: true }).pointsEarned).toBe(0);
  });
});

describe("offers and warnings", () => {
  it("covers every approved offer and never flags an approved offer below its approved minimum", () => {
    const rows = offerTable(FinanceConfigSchema.parse({}));
    expect(rows.filter((r) => r.offer === "Full price")).toHaveLength(11);
    expect(rows.some((r) => r.warning === "below_minimum")).toBe(false);
    expect(rows.find((r) => r.sku === "MAL-OLM-50ML" && r.offer.startsWith("£5"))!.priceGBP).toBe(40);
  });
  it("invalid owner configuration falls back to defaults and says so", () => {
    expect(loadFinanceConfig("{bad").source).toBe("defaults");
    expect(loadFinanceConfig('{"landedCostGBP":{"identity":26,"oldMoney":20,"gissah":20}}').config.landedCostGBP.identity).toBe(26);
  });
});

describe("active Shopify discount review", () => {
  const base: ShopifyDiscountSummary = { code: "", title: "", status: "ACTIVE", percentage: null, amountGBP: null, appliesOnEachItem: false, skus: [], allCustomers: false, endsAt: "2027-01-12T00:00:00Z", usageLimit: 1, used: 0, combinesWithProduct: false, combinesWithOrder: false, minimumSubtotalGBP: null };
  const all9 = ["MAL-IDE-50ML", "MAL-IDE-50ML-X2", "MAL-IDE-50ML-X3", "MAL-OLM-50ML", "MAL-OLM-50ML-X2", "MAL-OLM-50ML-X3", "MAL-GDA-50ML", "MAL-GDA-50ML-X2", "MAL-GDA-50ML-X3"];
  it("flags an open 15% code on every variant (the BLACKFRIDAY26 pattern)", () => {
    const [r] = reviewDiscounts(FinanceConfigSchema.parse({}), [{ ...base, code: "BLACKFRIDAY26", percentage: 0.15, skus: all9, allCustomers: true, endsAt: null, usageLimit: null, combinesWithProduct: true }]);
    expect(r!.approved).toBe(false);
    expect(r!.flags).toEqual(expect.arrayContaining(["no end date", "any customer can use it", "no usage limit", "applies to sets and multi-bottle packs", "combines with other product or order discounts", "sells below the approved minimum price"]));
    expect(r!.lowestPrices.find((p) => p.sku === "MAL-OLM-50ML")!.priceGBP).toBe(38.25);
  });
  it("accepts the approved offers within their approved exceptions", () => {
    const out = reviewDiscounts(FinanceConfigSchema.parse({}), [
      { ...base, code: "WELCOME675", amountGBP: 6.75, skus: ["MAL-IDE-50ML", "MAL-OLM-50ML", "MAL-GDA-50ML"], usageLimit: null },
      { ...base, code: "ATHOOR15", percentage: 0.15, skus: ["MAL-IDE-50ML", "MAL-OLM-50ML", "MAL-GDA-50ML"], usageLimit: null },
      { ...base, code: "BDAY-ABCD-EFGH", amountGBP: 6.75, skus: ["MAL-IDE-50ML", "MAL-OLM-50ML", "MAL-GDA-50ML"] },
    ]);
    expect(out.every((r) => r.approved)).toBe(true);
    expect(out.flatMap((r) => r.flags)).toEqual([]);
  });
  it("reports Shopify being unavailable instead of failing", async () => {
    const r = await financeReport({ configRaw: () => undefined, discounts: async () => { throw new Error("down"); } });
    expect(r.discounts).toBeNull();
    expect(r.discountsError).toBe("Shopify discounts unavailable");
  });
});

import { isPermitted } from "./permissions.js";
describe("finance access", () => {
  it("is Owner-only", () => {
    expect(isPermitted("owner", "GET", "/v1/admin/console/finance")).toBe(true);
    expect(isPermitted("manager", "GET", "/v1/admin/console/finance")).toBe(false);
    expect(isPermitted("support", "GET", "/v1/admin/console/finance")).toBe(false);
  });
});
