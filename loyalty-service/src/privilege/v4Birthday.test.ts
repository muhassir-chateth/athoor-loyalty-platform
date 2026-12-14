import { describe, expect, it } from "vitest";
import { BIRTHDAY_TAG_PREFIX, birthdayCodeFor, londonDate } from "./v4Birthday.js";
import { classifyApplication } from "./v4Order.js";

describe("birthday code identity", () => {
  it("is stable for a member and year, different across members and years", () => {
    expect(birthdayCodeFor("c1", 2027)).toBe(birthdayCodeFor("c1", 2027));
    expect(birthdayCodeFor("c1", 2027)).not.toBe(birthdayCodeFor("c1", 2028));
    expect(birthdayCodeFor("c1", 2027)).not.toBe(birthdayCodeFor("c2", 2027));
  });
  it("has the BDAY-XXXX-XXXX shape over the unambiguous alphabet", () => {
    expect(birthdayCodeFor("c1", 2027)).toMatch(/^BDAY-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  });
  it("is a promotion at checkout, never a points reward (earns 0 purchase points)", () => {
    expect(classifyApplication({ type: "discount_code", code: birthdayCodeFor("c1", 2027), target_type: "line_item" })).toBe("promotion");
  });
  it("uses one notification tag per year", () => {
    expect(`${BIRTHDAY_TAG_PREFIX}2027`).toBe("athoor-birthday-2027");
  });
  it("shows the last valid London day (window ends at London midnight)", () => {
    expect(londonDate(new Date(new Date("2027-03-30T23:00:00Z").getTime() - 1))).toBe("2027-03-30"); // ends 31 Mar 00:00 BST
    expect(londonDate(new Date(new Date("2027-07-30T23:00:00Z").getTime() - 1))).toBe("2027-07-30"); // BST
  });
});
