import { describe, expect, it } from "vitest";
import { deliveryStateOf } from "./consoleShopify.js";
import { redactForSupport, maskEmail, maskPhone, tierProgress } from "./customer360.js";

const f = (x: Partial<{ displayStatus: string | null; deliveredAt: string | null; inTransitAt: string | null }>) => ({ displayStatus: null, deliveredAt: null, inTransitAt: null, ...x });

describe("verified delivery model", () => {
  it("never treats fulfilment or dispatch as delivery", () => {
    expect(deliveryStateOf({ cancelledAt: null, fulfillment: "FULFILLED", fulfillments: [f({ displayStatus: "FULFILLED" })] })).toBe("dispatched");
    expect(deliveryStateOf({ cancelledAt: null, fulfillment: "FULFILLED", fulfillments: [f({ displayStatus: "CONFIRMED" })] })).toBe("dispatched");
    expect(deliveryStateOf({ cancelledAt: null, fulfillment: "FULFILLED", fulfillments: [f({ inTransitAt: "2026-12-01T00:00:00Z" })] })).toBe("in_transit");
  });
  it("delivered only with carrier evidence; exceptions, cancellations, returns and unfulfilled are distinct", () => {
    expect(deliveryStateOf({ cancelledAt: null, fulfillment: "FULFILLED", fulfillments: [f({ deliveredAt: "2026-12-02T00:00:00Z" })] })).toBe("delivered_verified");
    expect(deliveryStateOf({ cancelledAt: null, fulfillment: "FULFILLED", fulfillments: [f({ displayStatus: "ATTEMPTED_DELIVERY" })] })).toBe("exception");
    expect(deliveryStateOf({ cancelledAt: "2026-12-01T00:00:00Z", fulfillment: "UNFULFILLED", fulfillments: [] })).toBe("cancelled");
    expect(deliveryStateOf({ cancelledAt: null, fulfillment: "FULFILLED", fulfillments: [f({ deliveredAt: "x" })], returns: [{ status: "OPEN" }] })).toBe("return_in_progress");
    expect(deliveryStateOf({ cancelledAt: null, fulfillment: "FULFILLED", fulfillments: [f({ deliveredAt: "x" })], returns: [{ status: "CLOSED" }] })).toBe("returned");
    expect(deliveryStateOf({ cancelledAt: null, fulfillment: "FULFILLED", fulfillments: [f({ deliveredAt: "x" })], returns: [{ status: "DECLINED" }] })).toBe("delivered_verified");
    expect(deliveryStateOf({ cancelledAt: null, fulfillment: "UNFULFILLED", fulfillments: [] })).toBe("awaiting_fulfilment");
  });
});

describe("support-role masking and tier progress", () => {
  it("masks email and phone", () => {
    expect(maskEmail("jane.doe@example.co.uk")).toBe("j•••@e•••.uk");
    expect(maskPhone("+447700900123")).toBe("••••••••••123");
    expect(maskEmail(null)).toBeNull();
  });
  it("computes remaining spend to the next circle", () => {
    expect(tierProgress("bronze", 120)).toMatchObject({ next: "Silver", remainingGBP: 180, progressPct: 40 });
    expect(tierProgress("gold", 900)).toMatchObject({ next: "VIP Royal", remainingGBP: 600 });
    expect(tierProgress("royal_vip", 2000)).toMatchObject({ next: null, remainingGBP: 0, progressPct: 100 });
  });
});
describe("support redaction on older read routes", () => {
  it("masks nested emails and phones and removes address and birthday", () => {
    const r = redactForSupport({ customers: [{ email: "jane@example.com", phone: "+447700900123", defaultAddress: { city: "London" }, birthMonth: 4, tier: "gold", referrals: [{ referredEmail: "a@b.co" }] }] });
    expect(r.customers[0].email).not.toContain("jane@");
    expect(r.customers[0].phone).not.toContain("7700900");
    expect(r.customers[0].defaultAddress).toBeNull();
    expect(r.customers[0].birthMonth).toBeNull();
    expect(r.customers[0].tier).toBe("gold");
    expect(r.customers[0].referrals[0].referredEmail).not.toBe("a@b.co");
  });
});

