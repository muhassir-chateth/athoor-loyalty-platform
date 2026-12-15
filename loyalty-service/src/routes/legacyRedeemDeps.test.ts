import { describe, expect, it } from "vitest";
import { legacyRedeemDeps } from "./v1.js";
const deps = { tag: "redeem" };
describe("legacyRedeemDeps (reward checkout transition)", () => {
  it("serves codes when the reward checkout is off", () => {
    expect(legacyRedeemDeps({ redeemDeps: deps })).toBe(deps);
  });
  it("replaces codes when the reward checkout is live (default)", () => {
    expect(legacyRedeemDeps({ rewardCheckout: {}, redeemDeps: deps })).toBeUndefined();
    expect(legacyRedeemDeps({ rewardCheckout: {}, keepLegacyRewardCodes: false, redeemDeps: deps })).toBeUndefined();
  });
  it("keeps codes alongside the checkout only when the transition flag is set", () => {
    expect(legacyRedeemDeps({ rewardCheckout: {}, keepLegacyRewardCodes: true, redeemDeps: deps })).toBe(deps);
  });
});
