import { describe, expect, it } from "vitest";
import {
  BIRTHDAY_DELIVERY_MIN_PENCE, BIRTHDAY_DELIVERY_SEGMENT_QUERY, BIRTHDAY_DELIVERY_TAG, BIRTHDAY_DELIVERY_TITLE,
  birthdayDeliveryEnabled, birthdayDeliveryMaxShippingGbp, buildBirthdayDeliveryDiscountInput, deliveryDecision,
  orderMayUseBirthdayDelivery, releaseBirthdayDelivery, type BirthdayDeliveryGateway, type BirthdayRewardState,
} from "./v4BirthdayDelivery.js";
import { BIRTHDAY_TAG_PREFIX, runBirthdayRewards, type BirthdayGateway } from "./v4Birthday.js";

const state = (o: Partial<BirthdayRewardState> = {}): BirthdayRewardState => ({
  code: "BDAY-AAAA-BBBB", starts_at: "2027-03-01T00:00:00.000Z", expires_at: "2027-03-31T00:00:00.000Z", last_valid_date: "2027-03-30",
  amount_pence: 675, min_eligible_pence: 4500, delivery_included: true, delivery_status: "active", ...o,
});
const mid = new Date("2027-03-10T12:00:00Z");

describe("birthday delivery offer shape", () => {
  it("makes an eligible £45 bottle cost exactly £38.25 delivered", () => {
    expect(BIRTHDAY_DELIVERY_MIN_PENCE).toBe(3825);
    expect(4500 - 675).toBe(3825);
  });
  it("is UK standard delivery only, combines with product discounts only, targets the segment", () => {
    const d = buildBirthdayDeliveryDiscountInput({ segmentId: "gid://shopify/Segment/1", maxShippingGbp: "2.99", startsAt: mid });
    expect(d.destination).toEqual({ countries: { add: ["GB"], includeRestOfWorld: false } });
    expect(d.maximumShippingPrice).toBe("2.99");
    expect(d.minimumRequirement).toEqual({ subtotal: { greaterThanOrEqualToSubtotal: "38.25" } });
    expect(d.combinesWith).toEqual({ productDiscounts: true, orderDiscounts: false, shippingDiscounts: false });
    expect(d.context).toEqual({ customerSegments: { add: ["gid://shopify/Segment/1"] } });
    expect(d.title).toBe(BIRTHDAY_DELIVERY_TITLE);
    // Production has no subscriptions; Shopify rejects these fields there.
    expect(d).not.toHaveProperty("appliesOnSubscription");
    expect(d).not.toHaveProperty("appliesOnOneTimePurchase");
  });
  it("never uses a tag that would trigger the birthday email Flow", () => {
    expect(BIRTHDAY_DELIVERY_TAG.startsWith(BIRTHDAY_TAG_PREFIX)).toBe(false);
    expect(BIRTHDAY_DELIVERY_SEGMENT_QUERY).toBe("customer_tags CONTAINS 'athoor-bday-delivery'");
  });
  it("is off unless both flags are on, and the rate cap is validated", () => {
    expect(birthdayDeliveryEnabled({ BIRTHDAY_REWARD_ENABLED: "true" } as NodeJS.ProcessEnv)).toBe(false);
    expect(birthdayDeliveryEnabled({ BIRTHDAY_DELIVERY_ENABLED: "true" } as NodeJS.ProcessEnv)).toBe(false);
    expect(birthdayDeliveryEnabled({ BIRTHDAY_REWARD_ENABLED: "true", BIRTHDAY_DELIVERY_ENABLED: "true" } as NodeJS.ProcessEnv)).toBe(true);
    expect(birthdayDeliveryMaxShippingGbp({} as NodeJS.ProcessEnv)).toBe("2.99");
    expect(birthdayDeliveryMaxShippingGbp({ BIRTHDAY_DELIVERY_MAX_SHIPPING_GBP: "3.5" } as NodeJS.ProcessEnv)).toBe("3.50");
    expect(birthdayDeliveryMaxShippingGbp({ BIRTHDAY_DELIVERY_MAX_SHIPPING_GBP: "free" } as NodeJS.ProcessEnv)).toBe("2.99");
  });
});

describe("deliveryDecision (single use, 30-day window)", () => {
  it("keeps it inside the window when nothing has used it", () => {
    expect(deliveryDecision(state(), [], mid)).toBe("keep");
    expect(deliveryDecision(state(), [{ codes: ["ATHOOR15"], automaticTitles: [] }], mid)).toBe("keep");
  });
  it("is NOT used by an order that only carried the birthday code (two independent benefits)", () => {
    expect(deliveryDecision(state(), [{ codes: ["bday-aaaa-bbbb"], automaticTitles: [] }], mid)).toBe("keep");
  });
  it("is used by an order with the code that also received the delivery", () => {
    expect(deliveryDecision(state(), [{ codes: ["BDAY-AAAA-BBBB"], automaticTitles: [BIRTHDAY_DELIVERY_TITLE] }], mid)).toBe("used");
  });
  it("is used by an order that received the birthday delivery, even without the code", () => {
    expect(deliveryDecision(state(), [{ codes: [], automaticTitles: [BIRTHDAY_DELIVERY_TITLE] }], mid)).toBe("used");
  });
  it("expires at the end of the window, and without valid state", () => {
    expect(deliveryDecision(state(), [], new Date("2027-03-31T00:00:00.000Z"))).toBe("expired");
    expect(deliveryDecision(null, [], mid)).toBe("expired");
    expect(deliveryDecision(state({ expires_at: "nonsense" }), [], mid)).toBe("expired");
  });
});

describe("orderMayUseBirthdayDelivery (webhook pre-filter)", () => {
  it("selects tagged members, birthday codes and the delivery discount", () => {
    expect(orderMayUseBirthdayDelivery({ customer: { id: 7, tags: "vip, athoor-bday-delivery" } })).toBe("7");
    expect(orderMayUseBirthdayDelivery({ customer: { id: 7, tags: "" }, discount_codes: [{ code: "BDAY-AAAA-BBBB" }] })).toBe("7");
    expect(orderMayUseBirthdayDelivery({ customer: { id: 7 }, discount_applications: [{ title: BIRTHDAY_DELIVERY_TITLE }] })).toBe("7");
  });
  it("ignores everything else", () => {
    expect(orderMayUseBirthdayDelivery({ customer: { id: 7, tags: "athoor-birthday-2027" }, discount_codes: [{ code: "ATHOOR15" }] })).toBeNull();
    expect(orderMayUseBirthdayDelivery({ discount_codes: [{ code: "BDAY-AAAA-BBBB" }] })).toBeNull();
    expect(orderMayUseBirthdayDelivery(null)).toBeNull();
  });
});

function fakeDelivery(members: Array<{ id: string; state: BirthdayRewardState | null; orders?: Array<{ codes: string[]; automaticTitles: string[] }> }>) {
  const removed: string[] = []; const written: Array<[string, BirthdayRewardState]> = [];
  const gw: BirthdayDeliveryGateway = {
    ensure: async () => ({ segmentId: "s", discountId: "d" }),
    addTag: async () => undefined,
    removeTag: async (id) => { removed.push(id); },
    taggedMembers: async (only) => members.filter((m) => !only || m.id === only).map((m) => ({ shopifyCustomerId: m.id, state: m.state })),
    ordersSince: async (id) => members.find((m) => m.id === id)?.orders ?? [],
    writeState: async (id, s) => { written.push([id, s]); },
  };
  return { gw, removed, written };
}

describe("releaseBirthdayDelivery", () => {
  it("releases used and expired deliveries, keeps active ones, records the outcome", async () => {
    const f = fakeDelivery([
      { id: "1", state: state(), orders: [{ codes: [], automaticTitles: [BIRTHDAY_DELIVERY_TITLE] }] },
      { id: "2", state: state({ expires_at: "2027-03-05T00:00:00.000Z" }) },
      { id: "3", state: state() },
      { id: "4", state: state(), orders: [{ codes: ["BDAY-AAAA-BBBB"], automaticTitles: [] }] },
    ]);
    expect(await releaseBirthdayDelivery(f.gw, mid)).toEqual({ checked: 4, used: 1, expired: 1, failed: 0 });
    expect(f.removed).toEqual(["1", "2"]);
    // Using the delivery records only the delivery; the code stays visible on the account card.
    expect(f.written.map(([id, s]) => `${id}:${s.free_delivery_status}:${s.delivery_status}`)).toEqual(["1:used:active", "2:expired:expired"]);
  });
  it("checks only the given member after their paid order", async () => {
    const f = fakeDelivery([{ id: "1", state: state(), orders: [{ codes: [], automaticTitles: [BIRTHDAY_DELIVERY_TITLE] }] }, { id: "2", state: state({ expires_at: "2027-03-05T00:00:00.000Z" }) }]);
    expect(await releaseBirthdayDelivery(f.gw, mid, "1")).toEqual({ checked: 1, used: 1, expired: 0, failed: 0 });
    expect(f.removed).toEqual(["1"]);
  });
});

describe("issuance with delivery", () => {
  const candidate = { id: "c1", shopify_customer_id: "42", birth_month: 3, birth_day: 1 };
  const transactor = {
    async transaction<T>(fn: (tx: never) => Promise<T>): Promise<T> {
      const tx = { query: async (sql: string) => (sql.includes("FROM customer_birthdays") ? { rows: [candidate], rowCount: 1 } : { rows: [{}], rowCount: 1 }) };
      return fn(tx as never);
    },
  };
  const base = (events: string[], ensureFails = false): BirthdayGateway => ({
    eligibleVariants: async () => [{ gid: "gid://shopify/ProductVariant/1", sku: "IDENTITY-50" }],
    createBirthdayCode: async () => { events.push("code"); return "id"; },
    findBirthdayCode: async () => null,
    tagBirthday: async (_id, tag) => { events.push(`tag:${tag}`); },
    writeState: async (_id, s) => { events.push(`state:${s.delivery_included ? "delivery" : "plain"}`); },
    delivery: {
      ensure: async () => { events.push("ensure"); if (ensureFails) throw new Error("no"); },
      addTag: async () => { events.push("delivery-tag"); },
    },
  });
  it("adds the delivery before the yearly tag that triggers the email", async () => {
    const ev: string[] = [];
    const r = await runBirthdayRewards({ transactor: transactor as never, gateway: base(ev), now: () => new Date("2027-03-02T12:00:00Z") });
    expect(r.issued).toBe(1);
    expect(ev).toEqual(["ensure", "code", "state:delivery", "delivery-tag", `tag:${BIRTHDAY_TAG_PREFIX}2027`]);
  });
  it("issues nothing when the delivery discount cannot be prepared", async () => {
    const ev: string[] = [];
    const r = await runBirthdayRewards({ transactor: transactor as never, gateway: base(ev, true), now: () => new Date("2027-03-02T12:00:00Z") });
    expect(r).toMatchObject({ issued: 0, failed: 1 });
    expect(ev).toEqual(["ensure"]);
  });
  it("is unchanged when delivery is off", async () => {
    const ev: string[] = [];
    const g = base(ev); delete (g as { delivery?: unknown }).delivery;
    await runBirthdayRewards({ transactor: transactor as never, gateway: g, now: () => new Date("2027-03-02T12:00:00Z") });
    expect(ev).toEqual(["code", "state:plain", `tag:${BIRTHDAY_TAG_PREFIX}2027`]);
  });
});
