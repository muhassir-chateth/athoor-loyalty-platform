/**
 * Management Console — read model (Phase 1). READ-ONLY queries over existing
 * tables; no writes, no Shopify calls, no customer data leaves the service
 * except to an authenticated, MFA-verified, role-permitted staff member.
 *
 * Points and liabilities are kept in SEPARATE buckets so nothing is counted twice:
 *   - legacyAvailable : unexpired legacy lots (rule_version NULL). Valued as a
 *                       RANGE, 5p (100→£5) to 7.5p (1000→£75) per point.
 *   - v4Available     : V4 lots (rule_version GB-privilege-4.0). 5p per point.
 *   - v4Pending       : V4 points on paid orders awaiting delivery/maturity.
 *                       NOT a liability yet — shown as potential future exposure.
 *   - vouchersIssued  : redemptions with status `issued`. Their points were already
 *                       DEBITED from lots at redemption, so the £ value is counted
 *                       here once and never again in the point buckets. Usage of a
 *                       code is not recorded by the platform yet, so every issued
 *                       code is treated as outstanding (conservative).
 */
import type { Queryable } from "../ledger/repository.js";
import { tierFromLegacy } from "../privilege/policy.js";

export const V4_RULE = "GB-privilege-4.0";
export const LEGACY_PENCE_PER_POINT = { low: 5, high: 7.5 } as const;
export const V4_PENCE_PER_POINT = 5;

const pounds = (pence: number) => Math.round(pence) / 100;

export interface LiabilitySummary {
  asOf: string;
  legacy: { points: number; customers: number; redeemableCustomers: number; expiringIn30Days: number; valueGBP: { low: number; high: number } };
  v4: { points: number; customers: number; valueGBP: number };
  v4Pending: { points: number; orders: number; potentialGBP: number };
  vouchersIssued: { legacy: { count: number; valueGBP: number }; v4: { count: number; valueGBP: number } };
  totals: { currentLiabilityGBP: { low: number; high: number }; potentialAdditionalGBP: number };
  notes: string[];
}

export interface ConsoleOverview {
  asOf: string;
  members: { total: number; joinedLast30Days: number };
  tiers: Array<{ tier: string; v4Circle: string; count: number }>;
  liabilities: LiabilitySummary;
  recentAudit: AuditRow[];
}

export interface CustomerListItem { id: string; email: string; shopifyCustomerId: string; tier: string; enrolledAt: string | null; legacyPoints: number; v4Points: number; }

export interface CustomerDetail {
  id: string; email: string; shopifyCustomerId: string; referralCode: string | null;
  tier: string; v4Circle: string; lifetimeSpendGBP: number; lifetimePoints: number; enrolledAt: string | null; createdAt: string;
  points: { legacyAvailable: number; v4Available: number; v4Pending: number; legacyExpiringIn30Days: number };
  birthdayOnFile: boolean;
  redemptions: Array<{ id: string; rewardId: string; scheme: "legacy" | "v4"; pointsSpent: number; valueGBP: number; status: string; code: string | null; createdAt: string }>;
  referrals: { referredBy: string | null; referred: Array<{ email: string; signupRewarded: boolean; purchaseRewarded: boolean; createdAt: string }> };
  tierHistory: Array<{ from: string | null; to: string; reason: string; at: string }>;
  v4Orders: Array<{ orderId: string; status: string; targetPoints: number; creditedPoints: number; paidAt: string | null; deliveredAt: string | null; maturesAt: string | null }>;
}

export interface AuditRow { id: string; at: string; actor: string; actorName: string | null; type: string; customerId: string | null; detail: unknown; }

export interface ConsoleReadSource {
  overview(): Promise<ConsoleOverview>;
  liabilities(): Promise<LiabilitySummary>;
  searchCustomers(q: string, limit: number): Promise<CustomerListItem[]>;
  customer(id: string): Promise<CustomerDetail | null>;
  audit(opts: { limit: number; before?: string; type?: string; customerId?: string }): Promise<AuditRow[]>;
}

const num = (v: unknown) => Number(v ?? 0);
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const circle = (tier: string) => tierFromLegacy[tier] ?? tier;

export class PgConsoleReadSource implements ConsoleReadSource {
  constructor(private readonly db: Queryable) {}

  async liabilities(): Promise<LiabilitySummary> {
    const r = await this.db.query<Record<string, string>>(`
      WITH live AS (
        SELECT customer_id, remaining_points, expires_at, rule_version
          FROM point_lots WHERE remaining_points > 0 AND (expires_at IS NULL OR expires_at > now()) AND NOT athoor_is_test_customer(customer_id)
      ), legacy_c AS (
        SELECT customer_id, SUM(remaining_points) p FROM live WHERE rule_version IS DISTINCT FROM $1 GROUP BY customer_id
      )
      SELECT
        (SELECT COALESCE(SUM(p),0) FROM legacy_c) legacy_points,
        (SELECT COUNT(*) FROM legacy_c) legacy_customers,
        (SELECT COUNT(*) FROM legacy_c WHERE p >= 100) legacy_redeemable,
        (SELECT COALESCE(SUM(remaining_points),0) FROM live WHERE rule_version IS DISTINCT FROM $1 AND expires_at <= now() + interval '30 days') legacy_expiring,
        (SELECT COALESCE(SUM(remaining_points),0) FROM live WHERE rule_version = $1) v4_points,
        (SELECT COUNT(DISTINCT customer_id) FROM live WHERE rule_version = $1) v4_customers,
        (SELECT COALESCE(SUM(GREATEST(target_points - credited_points, 0)),0) FROM v4_orders WHERE status = 'pending' AND NOT athoor_is_test_customer(customer_id)) v4_pending_points,
        (SELECT COUNT(*) FROM v4_orders WHERE status = 'pending' AND NOT athoor_is_test_customer(customer_id)) v4_pending_orders,
        (SELECT COUNT(*) FROM redemptions WHERE status = 'issued' AND NOT athoor_is_test_customer(customer_id) AND reward_id NOT LIKE 'v4\\_%') vl_count,
        (SELECT COALESCE(SUM(value_gbp),0) FROM redemptions WHERE status = 'issued' AND NOT athoor_is_test_customer(customer_id) AND reward_id NOT LIKE 'v4\\_%') vl_value,
        (SELECT COUNT(*) FROM redemptions WHERE status = 'issued' AND NOT athoor_is_test_customer(customer_id) AND reward_id LIKE 'v4\\_%') vv_count,
        (SELECT COALESCE(SUM(value_gbp),0) FROM redemptions WHERE status = 'issued' AND NOT athoor_is_test_customer(customer_id) AND reward_id LIKE 'v4\\_%') vv_value
    `, [V4_RULE]);
    const x = r.rows[0] ?? {};
    const lp = num(x.legacy_points), vp = num(x.v4_points), pp = num(x.v4_pending_points);
    const vl = num(x.vl_value), vv = num(x.vv_value);
    const legacyLow = pounds(lp * LEGACY_PENCE_PER_POINT.low), legacyHigh = pounds(lp * LEGACY_PENCE_PER_POINT.high);
    const v4Value = pounds(vp * V4_PENCE_PER_POINT);
    const vouchers = Math.round((vl + vv) * 100) / 100;
    return {
      asOf: new Date().toISOString(),
      legacy: { points: lp, customers: num(x.legacy_customers), redeemableCustomers: num(x.legacy_redeemable), expiringIn30Days: num(x.legacy_expiring), valueGBP: { low: legacyLow, high: legacyHigh } },
      v4: { points: vp, customers: num(x.v4_customers), valueGBP: v4Value },
      v4Pending: { points: pp, orders: num(x.v4_pending_orders), potentialGBP: pounds(pp * V4_PENCE_PER_POINT) },
      vouchersIssued: { legacy: { count: num(x.vl_count), valueGBP: vl }, v4: { count: num(x.vv_count), valueGBP: vv } },
      totals: {
        currentLiabilityGBP: { low: Math.round((legacyLow + v4Value + vouchers) * 100) / 100, high: Math.round((legacyHigh + v4Value + vouchers) * 100) / 100 },
        potentialAdditionalGBP: pounds(pp * V4_PENCE_PER_POINT),
      },
      notes: [
        "Legacy points are valued as a range: 5p per point (100 → £5) to 7.5p (1,000 → £75). Only balances of 100+ can be redeemed.",
        "Issued vouchers already had their points removed, so their £ value is counted once, here only.",
        "Voucher usage is not yet recorded by the platform, so every issued voucher is treated as outstanding.",
        "V4 pending points are not a liability until the order is delivered and matures; refunds remove them.",
      ],
    };
  }

  async overview(): Promise<ConsoleOverview> {
    const [m, t, liabilities, recentAudit] = await Promise.all([
      this.db.query<{ total: string; recent: string }>(`SELECT COUNT(*) total, COUNT(*) FILTER (WHERE COALESCE(enrolled_at, created_at) > now() - interval '30 days') recent FROM customers WHERE NOT athoor_is_test_customer(id)`),
      this.db.query<{ tier: string; n: string }>(`SELECT COALESCE(tier,'bronze') tier, COUNT(*) n FROM customers WHERE NOT athoor_is_test_customer(id) GROUP BY 1 ORDER BY 2 DESC`),
      this.liabilities(),
      this.audit({ limit: 8 }),
    ]);
    return {
      asOf: new Date().toISOString(),
      members: { total: num(m.rows[0]?.total), joinedLast30Days: num(m.rows[0]?.recent) },
      tiers: t.rows.map((r) => ({ tier: r.tier, v4Circle: circle(r.tier), count: num(r.n) })),
      liabilities,
      recentAudit,
    };
  }

  async searchCustomers(q: string, limit: number): Promise<CustomerListItem[]> {
    const term = q.trim();
    const r = await this.db.query<Record<string, string>>(`
      SELECT c.id::text id, c.email::text email, c.shopify_customer_id::text sid, COALESCE(c.tier,'bronze') tier, c.enrolled_at,
             COALESCE(SUM(l.remaining_points) FILTER (WHERE l.rule_version IS DISTINCT FROM $3 AND (l.expires_at IS NULL OR l.expires_at > now())),0) legacy,
             COALESCE(SUM(l.remaining_points) FILTER (WHERE l.rule_version = $3),0) v4
        FROM customers c LEFT JOIN point_lots l ON l.customer_id = c.id
       WHERE $1 = '' OR c.email::text ILIKE '%' || $1 || '%' OR c.shopify_customer_id::text = $1 OR c.referral_code = $1 OR c.id::text = $1
       GROUP BY c.id ORDER BY c.created_at DESC LIMIT $2`, [term, limit, V4_RULE]);
    return r.rows.map((x) => ({ id: x.id!, email: x.email!, shopifyCustomerId: x.sid!, tier: x.tier!, enrolledAt: iso(x.enrolled_at), legacyPoints: num(x.legacy), v4Points: num(x.v4) }));
  }

  async customer(id: string): Promise<CustomerDetail | null> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const c = await this.db.query<Record<string, string>>(`SELECT id::text, email::text, shopify_customer_id::text sid, referral_code, COALESCE(tier,'bronze') tier, lifetime_spend_gbp, lifetime_points, enrolled_at, created_at, referred_by::text FROM customers WHERE id = $1`, [id]);
    const row = c.rows[0];
    if (!row) return null;
    const [pts, red, refd, refBy, th, v4o, bday] = await Promise.all([
      this.db.query<Record<string, string>>(`SELECT
          COALESCE(SUM(remaining_points) FILTER (WHERE rule_version IS DISTINCT FROM $2 AND (expires_at IS NULL OR expires_at > now())),0) legacy,
          COALESCE(SUM(remaining_points) FILTER (WHERE rule_version = $2),0) v4,
          COALESCE(SUM(remaining_points) FILTER (WHERE rule_version IS DISTINCT FROM $2 AND expires_at > now() AND expires_at <= now() + interval '30 days'),0) expiring
        FROM point_lots WHERE customer_id = $1`, [id, V4_RULE]),
      this.db.query<Record<string, string>>(`SELECT r.id::text, r.reward_id, r.points_spent, r.value_gbp, r.status, d.code, r.created_at FROM redemptions r LEFT JOIN discount_codes d ON d.redemption_id = r.id WHERE r.customer_id = $1 ORDER BY r.created_at DESC LIMIT 50`, [id]),
      this.db.query<Record<string, string>>(`SELECT referred_email::text email, signup_rewarded, purchase_rewarded, created_at FROM referrals WHERE referrer_id = $1 ORDER BY created_at DESC LIMIT 50`, [id]),
      row.referred_by ? this.db.query<{ email: string }>(`SELECT email::text FROM customers WHERE id = $1`, [row.referred_by]) : Promise.resolve({ rows: [] as Array<{ email: string }> }),
      this.db.query<Record<string, string>>(`SELECT from_tier, to_tier, reason, created_at FROM tier_change_history WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 20`, [id]),
      this.db.query<Record<string, string>>(`SELECT shopify_order_id::text oid, status, target_points, credited_points, paid_at, delivered_at, matures_at FROM v4_orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 30`, [id]),
      this.db.query<{ n: string }>(`SELECT COUNT(*) n FROM customer_birthdays WHERE customer_id = $1`, [id]),
    ]);
    const p = pts.rows[0] ?? {};
    const pending = v4o.rows.filter((o) => o.status === "pending").reduce((s, o) => s + Math.max(num(o.target_points) - num(o.credited_points), 0), 0);
    return {
      id: row.id!, email: row.email!, shopifyCustomerId: row.sid!, referralCode: row.referral_code ?? null,
      tier: row.tier!, v4Circle: circle(row.tier!), lifetimeSpendGBP: num(row.lifetime_spend_gbp), lifetimePoints: num(row.lifetime_points),
      enrolledAt: iso(row.enrolled_at), createdAt: iso(row.created_at)!,
      points: { legacyAvailable: num(p.legacy), v4Available: num(p.v4), v4Pending: pending, legacyExpiringIn30Days: num(p.expiring) },
      birthdayOnFile: num(bday.rows[0]?.n) > 0,
      redemptions: red.rows.map((x) => ({ id: x.id!, rewardId: x.reward_id!, scheme: x.reward_id!.startsWith("v4_") ? "v4" as const : "legacy" as const, pointsSpent: num(x.points_spent), valueGBP: num(x.value_gbp), status: x.status!, code: x.code ?? null, createdAt: iso(x.created_at)! })),
      referrals: { referredBy: refBy.rows[0]?.email ?? null, referred: refd.rows.map((x) => ({ email: x.email!, signupRewarded: Boolean(x.signup_rewarded), purchaseRewarded: Boolean(x.purchase_rewarded), createdAt: iso(x.created_at)! })) },
      tierHistory: th.rows.map((x) => ({ from: x.from_tier ?? null, to: x.to_tier!, reason: x.reason!, at: iso(x.created_at)! })),
      v4Orders: v4o.rows.map((x) => ({ orderId: x.oid!, status: x.status!, targetPoints: num(x.target_points), creditedPoints: num(x.credited_points), paidAt: iso(x.paid_at), deliveredAt: iso(x.delivered_at), maturesAt: iso(x.matures_at) })),
    };
  }

  async audit(opts: { limit: number; before?: string; type?: string; customerId?: string }): Promise<AuditRow[]> {
    const r = await this.db.query<Record<string, string>>(`
      SELECT a.id::text, a.created_at, a.admin_user_id, a.operation_type, a.affected_customer_id::text cid, a.detail, s.display_name
        FROM admin_audit_log a
        LEFT JOIN staff_members s ON a.admin_user_id = 'staff:' || s.id::text
       WHERE ($2::timestamptz IS NULL OR a.created_at < $2::timestamptz)
         AND ($3::text IS NULL OR a.operation_type = $3)
         AND ($4::uuid IS NULL OR a.affected_customer_id = $4::uuid)
       ORDER BY a.created_at DESC LIMIT $1`, [opts.limit, opts.before ?? null, opts.type ?? null, opts.customerId ?? null]);
    return r.rows.map((x) => ({ id: x.id!, at: iso(x.created_at)!, actor: x.admin_user_id!, actorName: x.display_name ?? null, type: x.operation_type!, customerId: x.cid ?? null, detail: x.detail ?? null }));
  }
}
