/**
 * Management Suite — Customer 360 (Increment 1). Merges Shopify (commerce and
 * contact data, authoritative) with the loyalty ledger (points and rewards,
 * authoritative). READ-ONLY. Personal data is masked SERVER-SIDE for the
 * Support role (masked email/phone, no address, no birthday).
 */
import type { Queryable } from "../ledger/repository.js";
import { reconcileOrder, purchaseCoverage } from "./reconcile.js";
import { TIER_THRESHOLDS_GBP } from "../tier/tier.js";
import { tierFromLegacy } from "../privilege/policy.js";
import { V4_RULE, type ConsoleReadSource } from "./consoleReads.js";
import type { DeliveryState, ShopifyCustomerDetail, ShopifyCustomerReader, ShopifyCustomerSummary } from "./consoleShopify.js";
import type { StaffRole } from "./staffAuth.js";

export interface LoyaltyRow {
  isTest?: boolean;
  id: string; shopifyId: string; email: string; tier: string; enrolledAt: string | null; referralCode: string | null; lifetimeSpendGBP: number;
  legacy: number; v4: number; pending: number; vouchersOutstanding: number; vouchersValueGBP: number; erasure: string | null;
}

export class PgCustomer360Source {
  constructor(private readonly db: Queryable) {}
  /** Shopify ids classified synthetic in test_data_registry (Stage C). */
  async testShopifyIds(): Promise<Set<string>> {
    try { const r = await this.db.query<{ ref: string }>(`SELECT entity_ref ref FROM test_data_registry WHERE classification = 'synthetic' AND entity_type = 'shopify_customer'`); return new Set(r.rows.map((x) => x.ref)); } catch { return new Set(); }
  }
  async allMembers(): Promise<LoyaltyRow[]> {
    const r = await this.db.query<Record<string, string>>(`
      SELECT c.id::text id, c.shopify_customer_id::text sid, c.email::text email, COALESCE(c.tier,'bronze') tier, c.enrolled_at, c.referral_code, c.lifetime_spend_gbp,
        COALESCE((SELECT SUM(remaining_points) FROM point_lots l WHERE l.customer_id = c.id AND l.rule_version IS DISTINCT FROM $1 AND (l.expires_at IS NULL OR l.expires_at > now())),0) legacy,
        COALESCE((SELECT SUM(remaining_points) FROM point_lots l WHERE l.customer_id = c.id AND l.rule_version = $1),0) v4,
        COALESCE((SELECT SUM(GREATEST(target_points - credited_points,0)) FROM v4_orders o WHERE o.customer_id = c.id AND o.status = 'pending'),0) pending,
        (SELECT COUNT(*) FROM redemptions r WHERE r.customer_id = c.id AND r.status = 'issued') vouchers,
        COALESCE((SELECT SUM(value_gbp) FROM redemptions r WHERE r.customer_id = c.id AND r.status = 'issued'),0) voucher_value,
        (SELECT e.status FROM customer_erasure_requests e WHERE e.customer_id = c.id ORDER BY e.requested_at DESC LIMIT 1) erasure
      , athoor_is_test_customer(c.id) is_test FROM customers c WHERE c.id IS NOT NULL`, [V4_RULE]);
    return r.rows.map((x) => ({ id: x.id!, shopifyId: x.sid!, email: x.email!, tier: x.tier!, enrolledAt: x.enrolled_at ? new Date(x.enrolled_at).toISOString() : null,
      referralCode: x.referral_code ?? null, lifetimeSpendGBP: Number(x.lifetime_spend_gbp ?? 0), legacy: Number(x.legacy), v4: Number(x.v4), pending: Number(x.pending),
      vouchersOutstanding: Number(x.vouchers), vouchersValueGBP: Number(x.voucher_value), erasure: x.erasure ?? null, isTest: String(x.is_test) === "true" || String(x.is_test) === "t" }));
  }
  async extras(customerId: string) {
    const q = <T extends Record<string, unknown>>(sql: string) => this.db.query<T>(sql, [customerId]).then((r) => r.rows);
    const [byType, ledger, prefs, favs, wish, comms, bday, benefits, audit, erasure] = await Promise.all([
      q<{ entry_type: string; total: string; n: string }>(`SELECT entry_type, SUM(points) total, COUNT(*) n FROM ledger_entries WHERE customer_id = $1 GROUP BY entry_type`),
      q<Record<string, string>>(`SELECT id::text, entry_type, points, reason, order_reference::text order_ref, source_event_id, created_at FROM ledger_entries WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 500`),
      q<{ dimension: string; value: string }>(`SELECT dimension, value FROM customer_fragrance_preferences WHERE customer_id = $1 ORDER BY dimension`),
      q<{ pid: string; created_at: string }>(`SELECT shopify_product_id::text pid, created_at FROM customer_favourites WHERE customer_id = $1`),
      q<{ pid: string; added_at: string }>(`SELECT shopify_product_id::text pid, added_at FROM customer_wishlist WHERE customer_id = $1`),
      q<Record<string, unknown>>(`SELECT product_launches, restock_alerts, birthday_messages, referral_updates, push_enabled, updated_at FROM customer_communication_preferences WHERE customer_id = $1`),
      q<{ birth_month: number; birth_day: number }>(`SELECT birth_month, birth_day FROM customer_birthdays WHERE customer_id = $1`),
      q<Record<string, string>>(`SELECT b.status, b.requested_at, b.status_changed_at, COALESCE(v.key, b.benefit_id::text) benefit FROM benefit_requests b LEFT JOIN benefits v ON v.id = b.benefit_id WHERE b.customer_id = $1 ORDER BY b.requested_at DESC LIMIT 50`).catch(() => []),
      q<Record<string, string>>(`SELECT a.created_at, a.operation_type, a.admin_user_id, s.display_name FROM admin_audit_log a LEFT JOIN staff_members s ON a.admin_user_id = 'staff:' || s.id::text WHERE a.affected_customer_id = $1 ORDER BY a.created_at DESC LIMIT 100`),
      q<Record<string, string>>(`SELECT status, requested_at, completed_at, source FROM customer_erasure_requests WHERE customer_id = $1 ORDER BY requested_at DESC LIMIT 5`),
    ]);
    return { byType, ledger, prefs, favs, wish, comms: comms[0] ?? null, bday: bday[0] ?? null, benefits, audit, erasure };
  }
}

// ---------------------------------------------------------------- masking
export const maskEmail = (e: string | null) => (e ? e.replace(/^(.)[^@]*(@.).*(\..+)$/, (_m, a, b, c) => `${a}•••${b}•••${c}`) : null);
export const maskPhone = (p: string | null) => (p ? p.replace(/.(?=.{3})/g, "•") : null);
const seesPersonal = (role: StaffRole) => role === "owner" || role === "manager";

// ---------------------------------------------------------------- tiers
const ORDER = ["bronze", "silver", "gold", "royal_vip"] as const;
export function tierProgress(tier: string, lifetimeSpendGBP: number) {
  const i = Math.max(0, ORDER.indexOf(tier as never));
  const next = ORDER[i + 1];
  const from = TIER_THRESHOLDS_GBP[ORDER[i]!], to = next ? TIER_THRESHOLDS_GBP[next] : null;
  return { tier, circle: tierFromLegacy[tier] ?? tier, next: next ? (tierFromLegacy[next] ?? next) : null, nextThresholdGBP: to,
    remainingGBP: to === null ? 0 : Math.max(0, Math.round((to - lifetimeSpendGBP) * 100) / 100),
    progressPct: to === null ? 100 : Math.min(100, Math.max(0, Math.round(((lifetimeSpendGBP - from) / (to - from)) * 100))) };
}

// ---------------------------------------------------------------- directory
export interface DirectoryRow { test?: boolean;
  shopifyId: string | null; loyaltyId: string | null; name: string | null; email: string | null; tier: string | null; circle: string | null; member: boolean;
  orders: number | null; lifetimeSpendGBP: number | null; availablePoints: number | null; legacyPoints: number | null; v4Points: number | null; pendingPoints: number | null;
  outstandingRewards: number | null; lastPurchaseAt: string | null; lastOrder: string | null; delivery: DeliveryState | null; joinedAt: string | null;
  marketing: string | null; status: "active" | "deleted_in_shopify" | "anonymised" | "shopify_only";
}
export interface DirectoryQuery { test?: "show"; q: string; tier?: string; member?: "yes" | "no"; delivery?: string; hasPoints?: boolean; marketing?: "subscribed";
  sort: "joined" | "name" | "spend" | "orders" | "points" | "last_purchase"; dir: "asc" | "desc"; page: number; pageSize: number; fresh?: boolean }

export class Customer360 {
  constructor(private readonly shopify: ShopifyCustomerReader | null, private readonly loyalty: PgCustomer360Source, private readonly reads: ConsoleReadSource) {}

  async directory(query: DirectoryQuery, role: StaffRole) {
    const [members, shop, testSids] = await Promise.all([
      this.loyalty.allMembers(),
      this.shopify ? this.shopify.allCustomers(query.fresh).then((v) => ({ ok: true as const, v })).catch((e) => ({ ok: false as const, err: String(e?.message ?? e) })) : Promise.resolve({ ok: false as const, err: "Shopify connection not configured" }),
      this.loyalty.testShopifyIds(),
    ]);
    const bySid = new Map(members.map((m) => [m.shopifyId, m]));
    const rows: DirectoryRow[] = [];
    const seen = new Set<string>();
    const shopList = shop.ok ? shop.v : [];
    for (const s of shopList) {
      const m = bySid.get(s.shopifyId); seen.add(s.shopifyId);
      rows.push(this.row(s, m ?? null));
    }
    for (const m of members) if (!seen.has(m.shopifyId)) rows.push(this.row(null, m, shop.ok));
    // search
    let matchOrderSid: string | null = null;
    const q = query.q.trim().toLowerCase();
    if (/^#?\d{3,7}$/.test(q) && this.shopify && shop.ok) matchOrderSid = await this.shopify.customerIdForOrder(q).catch(() => null);
    const shopById = new Map(shopList.map((s) => [s.shopifyId, s]));
    let list = rows.filter((r) => {
      if (!q) return true;
      if (matchOrderSid && r.shopifyId === matchOrderSid) return true;
      const s = r.shopifyId ? shopById.get(r.shopifyId) : undefined;
      const m = r.shopifyId ? bySid.get(r.shopifyId) : members.find((x) => x.id === r.loyaltyId);
      const hay = [r.name, r.email, s?.phone, r.shopifyId, r.loyaltyId, m?.referralCode].filter(Boolean).join(" ").toLowerCase();
      return hay.includes(q);
    });
    // Stage C: classified synthetic records are hidden from operational views unless explicitly requested.
    for (const r of list) r.test = Boolean((r.shopifyId && testSids.has(r.shopifyId)) || (r.shopifyId ? bySid.get(r.shopifyId)?.isTest : members.find((x) => x.id === r.loyaltyId)?.isTest));
    if (query.test !== "show") list = list.filter((r) => !r.test);
    if (query.tier) list = list.filter((r) => r.tier === query.tier);
    if (query.member) list = list.filter((r) => r.member === (query.member === "yes"));
    if (query.delivery) list = list.filter((r) => r.delivery === query.delivery);
    if (query.hasPoints) list = list.filter((r) => (r.availablePoints ?? 0) > 0);
    if (query.marketing) list = list.filter((r) => r.marketing === "SUBSCRIBED");
    const key: Record<DirectoryQuery["sort"], (r: DirectoryRow) => string | number> = {
      joined: (r) => r.joinedAt ?? "", name: (r) => (r.name ?? r.email ?? "").toLowerCase(), spend: (r) => r.lifetimeSpendGBP ?? -1,
      orders: (r) => r.orders ?? -1, points: (r) => r.availablePoints ?? -1, last_purchase: (r) => r.lastPurchaseAt ?? "",
    };
    const k = key[query.sort], sign = query.dir === "asc" ? 1 : -1;
    list.sort((a, b) => { const x = k(a), y = k(b); return x < y ? -sign : x > y ? sign : 0; });
    const total = list.length, start = (query.page - 1) * query.pageSize;
    const page = list.slice(start, start + query.pageSize).map((r) => (seesPersonal(role) ? r : { ...r, email: maskEmail(r.email) }));
    return {
      rows: page, total, page: query.page, pageSize: query.pageSize,
      sources: { shopify: shop.ok ? { available: true, refreshedAt: this.shopify?.loadedAt() ?? null, customers: shopList.length } : { available: false, reason: shop.err }, loyalty: { available: true, members: members.length } },
    };
  }

  private row(s: ShopifyCustomerSummary | null, m: LoyaltyRow | null, shopifyAvailable = true): DirectoryRow {
    const name = s ? ([s.firstName, s.lastName].filter(Boolean).join(" ") || s.displayName || null) : null;
    const status: DirectoryRow["status"] = m?.erasure ? "anonymised" : s ? (m ? "active" : "shopify_only") : (shopifyAvailable ? "deleted_in_shopify" : "active");
    return {
      shopifyId: s?.shopifyId ?? m?.shopifyId ?? null, loyaltyId: m?.id ?? null, name, email: s?.email ?? m?.email ?? null,
      tier: m?.tier ?? null, circle: m ? (tierFromLegacy[m.tier] ?? m.tier) : null, member: Boolean(m),
      orders: s ? s.numberOfOrders : null, lifetimeSpendGBP: s?.amountSpent ? s.amountSpent.amount : null,
      availablePoints: m ? m.legacy + m.v4 : null, legacyPoints: m?.legacy ?? null, v4Points: m?.v4 ?? null, pendingPoints: m?.pending ?? null,
      outstandingRewards: m ? m.vouchersOutstanding : null, lastPurchaseAt: s?.lastOrder?.createdAt ?? null, lastOrder: s?.lastOrder?.name ?? null,
      delivery: s?.lastOrder?.delivery ?? null, joinedAt: m?.enrolledAt ?? s?.createdAt ?? null, marketing: s?.emailMarketing ?? null, status,
    };
  }

  /** Full profile by Shopify customer id (or `l:<loyaltyId>` for a member no longer in Shopify). */
  async profile(key: string, role: StaffRole, fresh = false) {
    const members = await this.loyalty.allMembers();
    const m = key.startsWith("l:") ? members.find((x) => x.id === key.slice(2)) ?? null : members.find((x) => x.shopifyId === key) ?? null;
    const sid = key.startsWith("l:") ? m?.shopifyId ?? null : key;
    let shop: ShopifyCustomerDetail | null = null, shopErr: string | null = null;
    if (sid && this.shopify) { try { shop = await this.shopify.customer(sid, fresh); } catch (e) { shopErr = String((e as Error)?.message ?? e); } }
    else if (!this.shopify) shopErr = "Shopify connection not configured";
    if (!shop && !m) return null;
    const loyalty = m ? await this.reads.customer(m.id) : null;
    const extras = m ? await this.loyalty.extras(m.id) : null;
    const personal = seesPersonal(role);

    // points account (ledger is authoritative)
    const sum = (types: string[]) => (extras?.byType ?? []).filter((t) => types.includes(t.entry_type)).reduce((a, t) => a + Number(t.total), 0);
    const points = m && loyalty ? {
      available: loyalty.points.legacyAvailable + loyalty.points.v4Available, legacy: loyalty.points.legacyAvailable, v4: loyalty.points.v4Available,
      pending: loyalty.points.v4Pending, legacyExpiring30d: loyalty.points.legacyExpiringIn30Days,
      earned: sum(["earn_signup", "earn_order", "earn_first_purchase", "earn_referral", "migration"]), redeemed: -sum(["spend"]),
      reversed: -sum(["clawback"]), expired: -sum(["expire"]), adjusted: sum(["adjust"]),
      estimatedValueGBP: { low: Math.round(loyalty.points.legacyAvailable * 5 + loyalty.points.v4Available * 5) / 100, high: Math.round(loyalty.points.legacyAvailable * 7.5 + loyalty.points.v4Available * 5) / 100 },
    } : null;

    // vouchers: verify use only where an order carries the code
    const usedCodes = new Map<string, string>();
    for (const o of shop?.orders ?? []) for (const c of o.discountCodes) usedCodes.set(c.toUpperCase(), o.name);
    const vouchers = (loyalty?.redemptions ?? []).map((r) => ({ ...r, usedOn: r.code ? usedCodes.get(r.code.toUpperCase()) ?? null : null,
      usage: r.status !== "issued" ? r.status : r.code && usedCodes.has(r.code.toUpperCase()) ? "used_verified" : "issued_usage_not_verified" }));

    // V4 maturity by order
    const v4ByOrder = new Map((loyalty?.v4Orders ?? []).map((o) => [o.orderId, o]));
    const orders = (shop?.orders ?? []).map((o) => {
      const v = v4ByOrder.get(o.id);
      const manuallyConfirmed = v?.deliveredAt && !o.fulfillments.some((f) => f.deliveredAt);
      return { ...o, delivery: manuallyConfirmed ? ("delivered_verified" as DeliveryState) : o.delivery, deliveryVerifiedBy: o.fulfillments.some((f) => f.deliveredAt) ? "carrier" : manuallyConfirmed ? "manual_confirmation" : null,
        v4: v ? { status: v.status, points: v.targetPoints, credited: v.creditedPoints, maturesAt: v.maturesAt, deliveredAt: v.deliveredAt } : null };
    }).map((o) => ({ ...o, points: reconcileOrder({ id: o.id, cancelledAt: o.cancelledAt, total: o.total, refunded: o.refunded, delivery: o.delivery, v4: o.v4 },
      (extras?.ledger ?? []).filter((e) => e.order_ref === o.id).map((e) => ({ type: String(e.entry_type), points: Number(e.points) }))) }));
    const real = orders.filter((o) => !o.test); // Shopify excludes test orders from numberOfOrders and amountSpent
    const coverage = shop ? purchaseCoverage(shop.numberOfOrders ?? null, real.length) : null;
    const deliverySummary: Record<string, number> = {};
    for (const o of orders) deliverySummary[o.delivery] = (deliverySummary[o.delivery] ?? 0) + 1;
    const exceptions = orders.filter((o) => o.points.flags.length).map((o) => ({ order: o.name, flags: o.points.flags }));
    const paid = orders.filter((o) => !o.cancelledAt && !o.test);
    const spend = paid.reduce((a, o) => a + o.total - o.refunded, 0);

    // timeline
    type Ev = { at: string; kind: string; title: string; detail?: string; ref?: string };
    const tl: Ev[] = [];
    if (shop) tl.push({ at: shop.createdAt, kind: "account", title: "Shopify account created" });
    if (m?.enrolledAt) tl.push({ at: m.enrolledAt, kind: "membership", title: "Joined The Athoor Privilege" });
    for (const o of orders) {
      tl.push({ at: o.createdAt, kind: "order", title: `Order ${o.name} placed`, detail: `£${o.total.toFixed(2)} · ${o.lines.map((l) => `${l.quantity}× ${l.title}`).join(", ")}`, ref: o.name });
      for (const f of o.fulfillments) {
        tl.push({ at: f.createdAt, kind: "delivery", title: `${o.name} dispatched`, detail: f.tracking.map((t) => [t.company, t.number].filter(Boolean).join(" ")).join(", ") || undefined, ref: o.name });
        if (f.deliveredAt) tl.push({ at: f.deliveredAt, kind: "delivery", title: `${o.name} delivered (carrier verified)`, ref: o.name });
      }
      for (const r of o.refunds) tl.push({ at: r.createdAt, kind: "refund", title: `Refund on ${o.name}`, detail: `£${r.amount.toFixed(2)}`, ref: o.name });
      if (o.cancelledAt) tl.push({ at: o.cancelledAt, kind: "refund", title: `${o.name} cancelled`, detail: o.cancelReason ?? undefined, ref: o.name });
      if (o.v4?.deliveredAt && o.deliveryVerifiedBy === "manual_confirmation") tl.push({ at: o.v4.deliveredAt, kind: "delivery", title: `${o.name} delivery confirmed by staff`, ref: o.name });
    }
    for (const e of extras?.ledger ?? []) tl.push({ at: new Date(e.created_at!).toISOString(), kind: "points", title: `${Number(e.points) > 0 ? "+" : ""}${e.points} points · ${String(e.entry_type).replace(/_/g, " ")}`, detail: e.reason ?? undefined, ref: e.order_ref ? `order ${e.order_ref}` : undefined });
    for (const t of loyalty?.tierHistory ?? []) tl.push({ at: t.at, kind: "membership", title: `Tier ${t.from ?? "—"} → ${t.to}`, detail: t.reason });
    for (const r of loyalty?.referrals.referred ?? []) tl.push({ at: r.createdAt, kind: "referral", title: "Referred a friend", detail: personal ? r.email : maskEmail(r.email) ?? undefined });
    for (const v of vouchers) tl.push({ at: v.createdAt, kind: "reward", title: `Reward issued · £${v.valueGBP.toFixed(2)} (${v.scheme})`, detail: v.usedOn ? `Used on ${v.usedOn}` : undefined });
    for (const a of extras?.audit ?? []) tl.push({ at: new Date(a.created_at!).toISOString(), kind: "staff", title: `Staff · ${String(a.operation_type).replace(/_/g, " ")}`, detail: a.display_name ?? a.admin_user_id });
    tl.sort((a, b) => (a.at < b.at ? 1 : -1));

    // fragrance intelligence (from orders + saved preferences)
    const counts = new Map<string, number>();
    for (const o of paid) for (const l of o.lines) counts.set(l.title, (counts.get(l.title) ?? 0) + l.quantity);
    const purchased = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([title, qty]) => ({ title, qty }));

    const name = shop ? ([shop.firstName, shop.lastName].filter(Boolean).join(" ") || shop.displayName) : null;
    return {
      key, shopifyId: sid, loyaltyId: m?.id ?? null,
      status: m?.erasure ? "anonymised" : shop ? (m ? "active" : "shopify_only") : shopErr ? "shopify_unavailable" : "deleted_in_shopify",
      sources: { shopify: shop ? { available: true, refreshedAt: new Date().toISOString(), ordersTruncated: shop.ordersTruncated, returnsAvailable: shop.returnsAvailable } : { available: false, reason: shopErr ?? "Customer not found in Shopify" }, loyalty: { available: Boolean(m) } },
      personal: {
        name, email: personal ? shop?.email ?? m?.email ?? null : maskEmail(shop?.email ?? m?.email ?? null),
        phone: personal ? shop?.phone ?? null : maskPhone(shop?.phone ?? null),
        address: personal ? shop?.defaultAddress ?? null : null, addressRestricted: !personal,
        shopifyState: shop?.state ?? null, shopifyCreatedAt: shop?.createdAt ?? null, joinedAt: m?.enrolledAt ?? null, tags: shop?.tags ?? [],
        marketing: { email: shop?.emailMarketing ?? null, sms: shop?.smsMarketing ?? null, preferences: extras?.comms ?? null },
        birthday: personal ? (extras?.bday ? { month: extras.bday.birth_month, day: extras.bday.birth_day } : null) : null, birthdayRestricted: !personal, birthdayOnFile: Boolean(extras?.bday),
      },
      membership: m ? { ...tierProgress(m.tier, loyalty?.lifetimeSpendGBP ?? m.lifetimeSpendGBP), lifetimeSpendGBP: loyalty?.lifetimeSpendGBP ?? m.lifetimeSpendGBP, history: loyalty?.tierHistory ?? [], referralCode: m.referralCode } : null,
      points,
      ledger: (extras?.ledger ?? []).map((e) => ({ id: e.id, at: new Date(e.created_at!).toISOString(), type: e.entry_type, points: Number(e.points), reason: e.reason, order: e.order_ref ?? null,
        by: e.source_event_id?.startsWith("admin:") ? e.source_event_id.slice(6) : "system" })),
      purchases: { orders, testOrders: orders.length - orders.filter((o) => !o.test).length, coverage, deliverySummary, exceptions, computedScope: coverage?.complete ? "all_orders" : "visible_orders", count: shop ? shop.numberOfOrders : null, lifetimeSpendGBP: shop?.amountSpent?.amount ?? null, netPaidGBP: shop ? Math.round(spend * 100) / 100 : null,
        averageOrderGBP: paid.length ? Math.round((paid.reduce((a, o) => a + o.total, 0) / paid.length) * 100) / 100 : null },
      deliveryPrivilege: shop ? (() => { const dp = shop.deliveryPrivilege as Record<string, unknown> | null; if (!dp || typeof dp !== "object") return null;
        const code = typeof dp.code === "string" ? dp.code.toUpperCase() : null; const usedOn = code ? usedCodes.get(code) ?? null : null;
        return { ...dp, usage: usedOn || dp.redeemed_order_id ? "used_verified" : dp.status === "active" ? "unused" : String(dp.status ?? "unknown"), usedOn }; })() : null,
      rewards: { vouchers, birthday: { onFile: Boolean(extras?.bday) }, referrals: loyalty?.referrals ?? null, benefitRequests: extras?.benefits ?? [] },
      fragrance: { purchased, favourite: purchased[0]?.title ?? null, preferences: extras?.prefs ?? [], favourites: extras?.favs ?? [], wishlist: extras?.wish ?? [] },
      privacy: { erasureRequests: extras?.erasure ?? [] },
      timeline: tl.slice(0, 400),
    };
  }
}

/** Support-role redaction for older read routes: masks email/phone, removes address and birthday (server-side). */
export function redactForSupport<T>(v: T): T {
  const walk = (x: unknown, k = ""): unknown => {
    if (/address|birth/i.test(k)) return null;
    if (Array.isArray(x)) return x.map((e) => walk(e, k));
    if (x && typeof x === "object" && !(x instanceof Date)) return Object.fromEntries(Object.entries(x as Record<string, unknown>).map(([kk, vv]) => [kk, walk(vv, kk)]));
    if (typeof x === "string" && /email/i.test(k)) return maskEmail(x);
    if (typeof x === "string" && /phone/i.test(k)) return maskPhone(x);
    return x;
  };
  return walk(v) as T;
}
