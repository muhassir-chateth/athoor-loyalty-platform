import { describe, expect, it } from "vitest";
import { sampleEntitlement, type SampleOrderInput } from "./sampleEligibility.js";

const base: SampleOrderInput = { orderId: "1", tier: "bronze", eligibleSubtotalGbp: 60, fullSizeUnits: 1, hasPaidShipment: true, cancelledOrFullyRefunded: false };
const on = { active: true, decided: new Set<string>() };

describe("discovery sample rules (inactive until stock)", () => {
  it("is inactive by default: nobody is promised a sample", () => {
    expect(sampleEntitlement(base, { active: false, decided: new Set() })).toEqual({ eligible: false, reason: "inactive" });
  });
  it("bronze: £60+ after discounts only", () => {
    expect(sampleEntitlement(base, on)).toMatchObject({ eligible: true, kind: "sample" });
    expect(sampleEntitlement({ ...base, eligibleSubtotalGbp: 59.99 }, on)).toMatchObject({ eligible: false, reason: "below_threshold" });
  });
  it("silver: every order with a full-size fragrance, regardless of value", () => {
    expect(sampleEntitlement({ ...base, tier: "silver", eligibleSubtotalGbp: 38.25 }, on)).toMatchObject({ eligible: true, kind: "sample" });
    expect(sampleEntitlement({ ...base, tier: "silver", fullSizeUnits: 0 }, on)).toMatchObject({ eligible: false, reason: "no_full_size" });
  });
  it("gold: enhanced selection and discovery-set eligibility", () => {
    expect(sampleEntitlement({ ...base, tier: "gold", eligibleSubtotalGbp: 38.25 }, on)).toEqual({ eligible: true, kind: "enhanced_sample", discoverySetEligible: true });
  });
  it("abuse: one decision per order, nothing without a paid shipment, nothing for voided orders", () => {
    expect(sampleEntitlement(base, { active: true, decided: new Set(["1"]) })).toMatchObject({ eligible: false, reason: "already_decided" });
    expect(sampleEntitlement({ ...base, hasPaidShipment: false }, on)).toMatchObject({ eligible: false, reason: "no_shipment" });
    expect(sampleEntitlement({ ...base, cancelledOrFullyRefunded: true }, on)).toMatchObject({ eligible: false, reason: "voided" });
  });
});
