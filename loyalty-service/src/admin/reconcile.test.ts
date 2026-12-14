import { describe, expect, it } from "vitest";
import { purchaseCoverage, reconcileOrder } from "./reconcile.js";

const base = { id: "1", cancelledAt: null, total: 45, refunded: 0, delivery: "dispatched" as const };

describe("order ↔ points reconciliation", () => {
  it("credited legacy order with no issues", () => {
    expect(reconcileOrder(base, [{ type: "earn_order", points: 45 }])).toMatchObject({ earned: 45, reversed: 0, status: "credited", scheme: "legacy", flags: [] });
  });
  it("flags a refund or cancellation whose points were not reversed", () => {
    expect(reconcileOrder({ ...base, refunded: 45 }, [{ type: "earn_order", points: 45 }]).flags).toEqual(["refunded_points_not_reversed"]);
    expect(reconcileOrder({ ...base, cancelledAt: "2026-12-01" }, [{ type: "earn_order", points: 45 }]).flags).toEqual(["cancelled_points_not_reversed"]);
    expect(reconcileOrder({ ...base, refunded: 45 }, [{ type: "earn_order", points: 45 }, { type: "clawback", points: -45 }])).toMatchObject({ status: "reversed", flags: [] });
  });
  it("V4: pending past maturity and maturity without verified delivery are flagged", () => {
    const past = new Date("2026-01-01");
    expect(reconcileOrder({ ...base, v4: { status: "pending", points: 40, credited: 0, maturesAt: "2025-12-01" } }, [], past).flags).toEqual(["v4_pending_past_maturity"]);
    expect(reconcileOrder({ ...base, v4: { status: "matured", points: 40, credited: 40, maturesAt: null } }, []).flags).toEqual(["v4_matured_without_verified_delivery"]);
    expect(reconcileOrder({ ...base, delivery: "delivered_verified", v4: { status: "matured", points: 40, credited: 40, maturesAt: null } }, []).flags).toEqual([]);
  });
  it("coverage never claims completeness it does not have", () => {
    expect(purchaseCoverage(3, 1)).toMatchObject({ complete: false });
    expect(purchaseCoverage(1, 1)).toMatchObject({ complete: true, note: null });
  });
  it("flags points clawed back when Shopify records no refund or cancellation", () => {
    const r = reconcileOrder({ ...base, refunded: 0 }, [{ type: "earn_order", points: 108 }, { type: "clawback", points: -30 }, { type: "clawback", points: -73 }]);
    expect(r).toMatchObject({ earned: 108, reversed: 103, net: 5, status: "partly_reversed" });
    expect(r.flags).toContain("points_reversed_without_shopify_refund");
  });
});
