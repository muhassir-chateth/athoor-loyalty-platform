/**
 * Portal balance under THE ATHOOR PRIVILEGE V4.0 (found 2026-12-13).
 * GET /v1/balance serves the earlier programme's rewards (100/250/500/1000) for
 * legacy points (D-2). Under V4 it must count legacy lots only — otherwise a member
 * with V4 points would be shown legacy rewards they cannot redeem — and it must
 * report the V4 multiplier. Under the legacy rules nothing changes.
 */
import { afterEach, describe, expect, it } from "vitest";
import { PgCustomerBalanceSource, withV4Multiplier, withoutUnspendableLegacyRewards, type BalanceSummary } from "./balance.js";

function fakeDb() {
  const sql: string[] = [];
  const db = {
    query: async (text: string) => {
      sql.push(text);
      if (text.includes("lifetime_spend_gbp")) return { rows: [{ lifetime_spend_gbp: "120.00", tier: "silver" }] };
      if (text.includes("AS spendable")) return { rows: [{ spendable: text.includes("rule_version IS NULL") ? "100" : "500" }] };
      return { rows: [] };
    },
  };
  return { db: db as any, sql };
}
const saved = process.env.PRIVILEGE_RULE_VERSION;
afterEach(() => {
  if (saved === undefined) delete process.env.PRIVILEGE_RULE_VERSION;
  else process.env.PRIVILEGE_RULE_VERSION = saved;
});

describe("GET /v1/balance under V4", () => {
  it("legacy rules: spendable counts every lot (unchanged)", async () => {
    delete process.env.PRIVILEGE_RULE_VERSION;
    const { db, sql } = fakeDb();
    const snap = await new PgCustomerBalanceSource(db).load("c1", new Date("2027-01-12T12:00:00Z"));
    expect(snap?.spendableBalance).toBe(500);
    expect(sql.find((q) => q.includes("AS spendable"))).not.toContain("rule_version");
  });

  it("V4: legacy rewards eligibility counts legacy lots only", async () => {
    process.env.PRIVILEGE_RULE_VERSION = "GB-privilege-4.0";
    const { db, sql } = fakeDb();
    const snap = await new PgCustomerBalanceSource(db).load("c1", new Date("2027-01-12T12:00:00Z"));
    expect(snap?.spendableBalance).toBe(100);
    expect(sql.find((q) => q.includes("AS spendable"))).toContain("rule_version IS NULL");
  });

  it("V4: reports the V4 multipliers 1 / 1.2 / 1.4 / 1.6", () => {
    const base = { spendableBalance: 0, tierMultiplier: 9, lifetimeSpendGBP: 0, isTopTier: false } as unknown as BalanceSummary;
    expect(withV4Multiplier({ ...base, tier: "bronze" } as BalanceSummary).tierMultiplier).toBe(1);
    expect(withV4Multiplier({ ...base, tier: "silver" } as BalanceSummary).tierMultiplier).toBe(1.2);
    expect(withV4Multiplier({ ...base, tier: "gold" } as BalanceSummary).tierMultiplier).toBe(1.4);
    expect(withV4Multiplier({ ...base, tier: "royal_vip" } as BalanceSummary).tierMultiplier).toBe(1.6);
  });
  it("V4: a member with no legacy points is not shown the earlier £5/£15/£35/£75 rewards", () => {
    const legacyCatalogue = [{ id: "reward_15", cost: 250, valueGBP: 15 }];
    const none = { spendableBalance: 0, availableRewards: legacyCatalogue } as unknown as BalanceSummary;
    expect(withoutUnspendableLegacyRewards(none).availableRewards).toEqual([]);
  });
  it("V4: a member holding legacy points keeps their original rewards (D-2)", () => {
    const legacyCatalogue = [{ id: "reward_5", cost: 100, valueGBP: 5 }];
    const holder = { spendableBalance: 120, availableRewards: legacyCatalogue } as unknown as BalanceSummary;
    expect(withoutUnspendableLegacyRewards(holder)).toBe(holder);
  });
});
