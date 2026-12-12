/**
 * THE ATHOOR PRIVILEGE V4.0 member endpoints (registered only when the V4 rule
 * version is active). Both inherit the /v1 scope's verified App Proxy identity.
 *
 *   GET  /v1/privilege         — the member's V4 position: tier, available new
 *                                points, pending points, protected legacy
 *                                entitlement, rewards and product earnings.
 *   POST /v1/privilege/redeem  — { amount: 5 | 10, idempotencyKey } → a native,
 *                                single-use Shopify code for single bottles.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireCustomerScope } from "../auth/customerScope.js";
import type { Queryable } from "../ledger/repository.js";
import { catalogue, rewards, tiers, tierFromLegacy, type Tier } from "../privilege/policy.js";
import { v4Summary } from "../privilege/v4Earning.js";
import { redeemV4, V4RedemptionError, type V4RedeemDeps } from "../privilege/v4Redemption.js";
import { REWARDS } from "../rewards/catalog.js";

export interface PrivilegeRouteDeps { db: Queryable; redeem: V4RedeemDeps }

const TIER_ORDER: Tier[] = ["Bronze", "Silver", "Gold", "VIP Royal"];

export async function privilegePosition(db: Queryable, customerId: string) {
  const c = await db.query<{ tier: string; lifetime_spend_gbp: string }>(
    `SELECT tier, lifetime_spend_gbp::text FROM customers WHERE id = $1`, [customerId]);
  const row = c.rows[0];
  if (!row) return null;
  const tier: Tier = tierFromLegacy[row.tier] ?? "Bronze";
  const spendPence = Math.round(Number(row.lifetime_spend_gbp) * 100);
  const next = TIER_ORDER[TIER_ORDER.indexOf(tier) + 1] ?? null;
  const summary = await v4Summary(db, customerId);
  const pending = await db.query<{ shopify_order_id: string; target_points: number; delivered_at: Date | null; matures_at: Date | null; paid_at: Date }>(
    `SELECT shopify_order_id::text, target_points, delivered_at, matures_at, paid_at FROM v4_orders
      WHERE customer_id = $1 AND status = 'pending' AND target_points > 0 ORDER BY paid_at DESC LIMIT 10`, [customerId]);
  const codes = await db.query<{ code: string; value_gbp: string; created_at: Date; status: string }>(
    `SELECT d.code, r.value_gbp::text, r.created_at, d.status FROM redemptions r JOIN discount_codes d ON d.redemption_id = r.id
      WHERE r.customer_id = $1 AND r.reward_id LIKE 'v4_%' AND r.status = 'issued' ORDER BY r.created_at DESC LIMIT 5`, [customerId]);
  const fifths = tiers[tier].fifths;
  return {
    ruleVersion: summary.ruleVersion,
    tier,
    multiplier: fifths / 5,
    lifetimeSpendPence: spendPence,
    nextTier: next ? { name: next, spendPence: tiers[next].spend, remainingPence: Math.max(0, tiers[next].spend - spendPence), multiplier: tiers[next].fifths / 5 } : null,
    points: {
      available: summary.availableNewPoints,
      pending: summary.pendingPoints,
      valuePence: summary.availableNewPoints * 5,
    },
    legacy: {
      points: summary.legacyPoints,
      // Protected former rewards, honoured on their original terms (V4 §3).
      rewards: Object.values(REWARDS).map((r) => ({ points: r.cost, valuePence: r.valueGBP * 100, unlocked: summary.legacyPoints >= r.cost })),
    },
    rewards: Object.entries(rewards).map(([amount, r]) => ({
      amountPence: Number(amount), points: r.points, minimumPence: r.minimum, unlocked: summary.availableNewPoints >= r.points,
    })),
    earnings: Object.values(catalogue).map((r) => {
      const points = Math.floor((r.points * fifths) / 5);
      return { name: r.name, sku: r.sku, pricePence: r.price, points, valuePence: points * 5, bottles: /three|House/.test(r.name) ? 3 : /two/.test(r.name) ? 2 : 1 };
    }),
    pendingOrders: pending.rows.map((p) => ({
      order: p.shopify_order_id, points: p.target_points, paidAt: p.paid_at, deliveredAt: p.delivered_at, availableFrom: p.matures_at,
    })),
    codes: codes.rows.map((d) => ({ code: d.code, valuePence: Math.round(Number(d.value_gbp) * 100), issuedAt: d.created_at, status: d.status })),
  };
}

const REDEEM_BODY = z.object({ amount: z.union([z.literal(5), z.literal(10)]), idempotencyKey: z.string().min(1).max(200) }).strip();

export function registerPrivilegeRoutes(app: FastifyInstance, deps: PrivilegeRouteDeps): void {
  app.get("/privilege", async (req, reply) => {
    const ctx = requireCustomerScope(req);
    const position = await privilegePosition(deps.db, ctx.customerId);
    if (!position) return reply.code(404).send({ error: "customer_not_found" });
    return position;
  });
  app.post("/privilege/redeem", async (req, reply) => {
    const ctx = requireCustomerScope(req);
    const parsed = REDEEM_BODY.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", message: "Body must be { amount: 5 | 10, idempotencyKey }." });
    try {
      const result = await redeemV4(ctx.customerId, parsed.data.amount * 100, parsed.data.idempotencyKey, deps.redeem);
      return reply.code(200).send(result);
    } catch (err) {
      if (err instanceof V4RedemptionError) {
        const status = err.code === "insufficient_points" ? 409 : err.code === "customer_not_found" ? 404 : err.code === "code_not_issued" ? 502 : 400;
        return reply.code(status).send({ error: err.code });
      }
      throw err;
    }
  });
}
