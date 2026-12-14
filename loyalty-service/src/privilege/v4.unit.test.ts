import { describe, expect, it } from "vitest";
import { classifyApplication, v4InputsFromOrder } from "./v4Order.js";
import { v4OrderTarget } from "./v4Earning.js";
import { buildV4DiscountInput, singleBottleRules, verifyFloorSafety } from "./v4Redemption.js";
import { deliveryFrom } from "./v4Delivery.js";
import { parseRuleVersion } from "./ruleVersion.js";
import { catalogue, ruleFor } from "./policy.js";

describe("rule version switch", () => {
  it("defaults to legacy and refuses unknown values", () => {
    expect(parseRuleVersion(undefined)).toBe("legacy");
    expect(parseRuleVersion("GB-privilege-4.0")).toBe("GB-privilege-4.0");
    expect(() => parseRuleVersion("v4")).toThrow();
  });
});

describe("catalogue identity", () => {
  it("matches production variant ids and the same SKUs on any store", () => {
    expect(ruleFor("51365109432659")?.points).toBe(50);
    expect(ruleFor("69073000169671", "MAL-IDE-50ML")?.points).toBe(50); // staging variant, same SKU
    expect(ruleFor("1", "MAL-COMBO-3X50ML")?.points).toBe(60); // The Collection £110 (approved)
    expect(ruleFor("1", "MAL-COMBO-3X50ML")?.floor).toBeNull(); // never redeemable
    expect(Object.keys(catalogue)).toHaveLength(11);
  });
});

describe("future reward value per bottle (V4 §6: 20 points = £1)", () => {
  // The owner's "£1–£2 savings per bottle" = the future redeemable value of the
  // product-specific points, at Bronze: singles £2–£2.50, packs £1–£1.50.
  const perBottle = (sku: string, bottles: number) => (Object.values(catalogue).find((r) => r.sku === sku)!.points / 20) / bottles;
  it("singles", () => {
    expect(perBottle("MAL-IDE-50ML", 1)).toBe(2.5);
    expect(perBottle("MAL-OLM-50ML", 1)).toBe(2);
    expect(perBottle("MAL-GDA-50ML", 1)).toBe(2);
  });
  it("packs and the House Collection", () => {
    expect(perBottle("MAL-IDE-50ML-X2", 2)).toBe(1.5);
    expect(perBottle("MAL-IDE-50ML-X3", 3)).toBeCloseTo(1.333, 3);
    expect(perBottle("MAL-OLM-50ML-X2", 2)).toBe(1.25);
    expect(perBottle("MAL-OLM-50ML-X3", 3)).toBe(1);
    expect(perBottle("MAL-HOUSE-3X50ML", 3)).toBe(1);
  });
});

describe("order payload → basket", () => {
  it("classifies discounts", () => {
    expect(classifyApplication({ type: "discount_code", code: "ATH-ABCD-EFGH", target_type: "line_item" })).toBe("reward");
    expect(classifyApplication({ type: "discount_code", code: "ATHOOR15", target_type: "line_item" })).toBe("promotion");
    expect(classifyApplication({ type: "discount_code", code: "ATH-DLV-XXXX", target_type: "shipping_line" })).toBe("shipping");
    expect(classifyApplication({ type: "automatic", target_type: "line_item" })).toBe("promotion");
  });
  it("uses presentment GBP, excludes gift cards and shipping discounts", () => {
    const i = v4InputsFromOrder({
      currency: "USD", presentment_currency: "GBP",
      discount_applications: [{ type: "discount_code", code: "ATH-DLV-ABCDEFGH", target_type: "shipping_line" }],
      line_items: [
        { id: 1, variant_id: 9, sku: "MAL-OLM-50ML", quantity: 2, price: "0.00", price_set: { presentment_money: { amount: "45.00" } } },
        { id: 2, variant_id: 8, sku: null, quantity: 1, price: "25.00", gift_card: true },
      ],
    });
    expect(i.basket.currency).toBe("GBP");
    expect(i.paid).toEqual([9000, 2500]);
    expect(i.netPence).toBe(9000);
    expect(i.basket.otherPromotion).toBe(false);
    expect(v4OrderTarget(i, "silver")).toBe(96); // 2 × 40 × 1.2
  });
  it("non-GBP orders earn zero rather than guess a conversion", () => {
    const i = v4InputsFromOrder({ currency: "USD", line_items: [{ id: 1, sku: "MAL-IDE-50ML", quantity: 1, price: "50.00" }] });
    expect(v4OrderTarget(i, "bronze")).toBe(0);
  });
  it("a marked-down single earns zero (price no longer matches the configured price)", () => {
    const i = v4InputsFromOrder({ currency: "GBP", line_items: [{ id: 1, sku: "MAL-IDE-50ML", quantity: 1, price: "45.00" }] });
    expect(v4OrderTarget(i, "bronze")).toBe(0);
  });
});

describe("redemption enforcement", () => {
  it("proportional Shopify allocation can never breach the £42 / £40 floors", () => {
    expect(verifyFloorSafety()).toBe(true);
    expect(singleBottleRules.map((r) => r.sku).sort()).toEqual(["MAL-GDA-50ML", "MAL-IDE-50ML", "MAL-OLM-50ML"]);
  });
  it("builds a customer-bound, single-use, single-bottle code that does not combine with ATHOOR15", () => {
    const d = buildV4DiscountInput({ code: "ATH-AAAA-BBBB", customerGid: "gid://shopify/Customer/1", amountGbp: "10.00", minimumGbp: "90.00", variantGids: ["v1", "v2", "v3"], title: "t" });
    expect(d.usageLimit).toBe(1);
    expect(d.combinesWith).toEqual({ orderDiscounts: false, productDiscounts: false, shippingDiscounts: true });
    expect(d.minimumRequirement).toEqual({ subtotal: { greaterThanOrEqualToSubtotal: "90.00" } });
    expect(d.customerGets.items).toEqual({ products: { productVariantsToAdd: ["v1", "v2", "v3"] } });
    expect(d.customerGets.value.discountAmount.appliesOnEachItem).toBe(false);
  });
});

describe("delivery evidence", () => {
  it("requires every live fulfilment delivered; cancelled orders never mature", () => {
    expect(deliveryFrom({ order: { cancelledAt: null, fulfillments: [] } }).deliveredAt).toBeNull();
    expect(deliveryFrom({ order: { cancelledAt: null, fulfillments: [{ status: "SUCCESS", deliveredAt: null }] } }).deliveredAt).toBeNull();
    expect(deliveryFrom({ order: { cancelledAt: "2026-12-01", fulfillments: [] } }).cancelled).toBe(true);
    const ok = deliveryFrom({ order: { cancelledAt: null, fulfillments: [
      { status: "SUCCESS", deliveredAt: "2026-12-01T10:00:00Z" }, { status: "SUCCESS", deliveredAt: "2026-12-03T10:00:00Z" },
      { status: "CANCELLED", deliveredAt: null }] } });
    expect(ok.deliveredAt?.toISOString()).toBe("2026-12-03T10:00:00.000Z");
  });
});
