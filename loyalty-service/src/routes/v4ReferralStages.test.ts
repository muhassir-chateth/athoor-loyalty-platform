/**
 * GET /v1/referral under THE ATHOOR PRIVILEGE V4.0 (rule 12, D-4).
 * V4 pays nothing when a friend joins and 50 points after the friend's first
 * qualifying order. Legacy history and legacy +250 commitments stay visible.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QueryResult, QueryResultRow } from "pg";
import Fastify from "fastify";
import type { Queryable } from "../ledger/repository.js";
import { LedgerRepository } from "../ledger/repository.js";
import { registerReferralRoutes } from "./referral.js";
import { V4_RULES } from "../privilege/ruleVersion.js";
import { V4_REFERRAL_POINTS, V4_REFERRAL_REASON } from "../privilege/v4Earning.js";
import { REFERRAL_PURCHASE_REASON, REFERRAL_SIGNUP_REASON } from "../referral/referral.js";

const ME = "referrer-uuid";
type Ref = { referred_id: string; signup_rewarded: boolean; purchase_rewarded: boolean };
type Review = { referred_customer_id: string; decision: "credited" | "manual_review" | "ineligible" };
type Entry = { points: number; reason: string };

function fakeDb(refs: Ref[], reviews: Review[], ledger: Entry[], seen: string[] = []): Queryable {
  const sum = (reason: unknown) => String(ledger.filter((e) => e.reason === reason).reduce((t, e) => t + e.points, 0));
  return {
    async query<R extends QueryResultRow = QueryResultRow>(text: string, values: unknown[] = []): Promise<QueryResult<R>> {
      seen.push(text);
      const ok = (rows: QueryResultRow[]) => ({ rows: rows as R[], rowCount: rows.length, command: "SELECT", oid: 0, fields: [] });
      if (values[0] !== ME) throw new Error("query not scoped to the signed-in member");
      if (text.includes("AS credited_count")) {
        return ok([{
          credited_count: reviews.filter((v) => v.decision === "credited").length,
          pending_count: refs.filter((r) => !r.signup_rewarded && !reviews.some((v) => v.referred_customer_id === r.referred_id)).length,
          credited_points: sum(values[1]),
        }]);
      }
      if (text.includes("AS signup_awarded")) {
        return ok([{
          signup_awarded: refs.filter((r) => r.signup_rewarded).length,
          signup_pending: refs.filter((r) => !r.signup_rewarded).length,
          purchase_awarded: refs.filter((r) => r.purchase_rewarded).length,
          purchase_pending: refs.filter((r) => r.signup_rewarded && !r.purchase_rewarded).length,
          signup_credited: sum(values[1]),
          purchase_credited: sum(values[2]),
          total_credited: String(ledger.reduce((t, e) => t + e.points, 0)),
        }]);
      }
      if (text.includes("FROM customers c") && text.includes("referral_code")) {
        return ok([{ referral_code: "ATH-ME-1", was_referred: false, signup_rewards: refs.filter((r) => r.signup_rewarded).length, purchase_rewards: refs.filter((r) => r.purchase_rewarded).length }]);
      }
      throw new Error(`Unexpected query: ${text}`);
    },
  };
}

async function get(db: Queryable) {
  const app = Fastify({ logger: false });
  app.addHook("preHandler", async (req) => { req.authCtx = { customerId: ME, source: "app_proxy", channel: "web" }; });
  registerReferralRoutes(app, { repo: new LedgerRepository(db), transactor: { transaction: (fn) => fn(db) }, db });
  await app.ready();
  const res = await app.inject({ method: "GET", url: "/referral" });
  await app.close();
  return res.json();
}

afterEach(() => vi.unstubAllEnvs());

describe("V4 referral query privacy", () => {
  it("returns counts and a sum only, binds its parameters and never projects a referred person", async () => {
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "referral.ts"), "utf8");
    const sql = src.slice(src.indexOf("const V4_REFERRAL_SQL"), src.indexOf("interface V4ReferralRow"));
    expect(sql).not.toContain("${");
    expect(sql).toContain("referrer_id = $1");
    expect(sql).toContain("customer_id = $1");
    const projected = [...sql.matchAll(/\)\s*(?:::\w+)?\s+AS\s+(\w+)/g)].map((m) => m[1]);
    expect(projected).toEqual(["credited_count", "pending_count", "credited_points"]);
  });
});

describe("GET /v1/referral under V4", () => {
  it("a new V4 member sees no joining reward and the 50-point first-order reward", async () => {
    vi.stubEnv("PRIVILEGE_RULE_VERSION", V4_RULES);
    const body = await get(fakeDb([], [], []));
    expect(body.stages).toEqual([{
      key: "friend_first_purchase", qualification: "friend_first_order_delivered_kept_30_days",
      currentRewardPoints: V4_REFERRAL_POINTS, creditedPoints: 0, awardedCount: 0, pendingCount: 0, state: "none",
    }]);
    expect(body.stages.some((s: { currentRewardPoints: number }) => s.currentRewardPoints === 150 || s.currentRewardPoints === 250)).toBe(false);
  });

  it("a friend who joined under V4 is pending the first-order reward, not a 150-point joining reward", async () => {
    vi.stubEnv("PRIVILEGE_RULE_VERSION", V4_RULES);
    const body = await get(fakeDb([{ referred_id: "f1", signup_rewarded: false, purchase_rewarded: false }], [], []));
    expect(body.stages).toHaveLength(1);
    expect(body.stages[0]).toMatchObject({ key: "friend_first_purchase", pendingCount: 1, state: "pending", currentRewardPoints: 50 });
    expect(body.totals).toEqual({ successful: 0, pending: 1, creditedPoints: 0 });
  });

  it("counts a credited V4 referral and its 50 points; review outcomes are neither pending nor credited", async () => {
    vi.stubEnv("PRIVILEGE_RULE_VERSION", V4_RULES);
    const body = await get(fakeDb(
      [{ referred_id: "f1", signup_rewarded: false, purchase_rewarded: false }, { referred_id: "f2", signup_rewarded: false, purchase_rewarded: false }],
      [{ referred_customer_id: "f1", decision: "credited" }, { referred_customer_id: "f2", decision: "ineligible" }],
      [{ points: 50, reason: V4_REFERRAL_REASON }],
    ));
    expect(body.stages[0]).toMatchObject({ awardedCount: 1, pendingCount: 0, creditedPoints: 50, state: "awarded" });
    expect(body.totals).toEqual({ successful: 1, pending: 0, creditedPoints: 50 });
  });

  it("keeps a legacy member's history and their +250 commitment still owed", async () => {
    vi.stubEnv("PRIVILEGE_RULE_VERSION", V4_RULES);
    const body = await get(fakeDb(
      [{ referred_id: "old1", signup_rewarded: true, purchase_rewarded: true }, { referred_id: "old2", signup_rewarded: true, purchase_rewarded: false }],
      [],
      [{ points: 150, reason: REFERRAL_SIGNUP_REASON }, { points: 150, reason: REFERRAL_SIGNUP_REASON }, { points: 250, reason: REFERRAL_PURCHASE_REASON }],
    ));
    expect(body.stages[0]).toEqual({ key: "friend_signup", qualification: "friend_account_created", currentRewardPoints: 0, creditedPoints: 300, awardedCount: 2, pendingCount: 0, state: "awarded" });
    expect(body.stages[1]).toMatchObject({ key: "friend_first_purchase", awardedCount: 1, pendingCount: 1, creditedPoints: 250, state: "pending" });
    expect(body.referredSignups).toBe(2);
    expect(body.totals.creditedPoints).toBe(550);
  });

  it("leaves the legacy programme's response unchanged when V4 is off", async () => {
    vi.stubEnv("PRIVILEGE_RULE_VERSION", "legacy");
    const seen: string[] = [];
    const body = await get(fakeDb([], [], [], seen));
    expect(body.stages.map((s: { key: string; currentRewardPoints: number }) => [s.key, s.currentRewardPoints])).toEqual([["friend_signup", 150], ["friend_first_purchase", 250]]);
    expect(seen.some((q) => q.includes("v4_referral_reviews"))).toBe(false);
  });
});
