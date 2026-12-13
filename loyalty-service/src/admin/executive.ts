/**
 * Management Suite — Increment 3: Executive overview & analytics.
 *
 * Commerce figures are computed from Shopify orders read live (shared 60 s cache with Customer 360);
 * membership figures come from the loyalty ledger. Pure functions below; I/O lives in ExecutiveAnalytics.
 *
 * Definitions (shown in the UI):
 *  - Gross sales  = order subtotal + discounts (product value before discounts; excludes delivery and tax).
 *  - Discounts    = Shopify total discounts.
 *  - Refunds      = refunds dated in the range (Shopify refund date); may include refunded delivery/tax.
 *  - Net sales    = gross − discounts − refunds.
 *  - Excluded     = Shopify test orders, cancelled orders (and refunds on them).
 *  - Dates        = Europe/London business days; GBP.
 * Orders older than Shopify's 60-day window are invisible without read_all_orders, so any range that
 * reaches before the window while older orders exist is marked incomplete and comparisons are withheld.
 */
import type { Queryable } from "../ledger/repository.js";
import type { ConsoleReadSource } from "./consoleReads.js";
import type { DeliveryState, ShopifyCustomerReader } from "./consoleShopify.js";

export type Preset = "today" | "7d" | "30d" | "90d" | "12m" | "mtd" | "ytd" | "all" | "custom";
export interface DayRange { from: string; to: string }
export interface ExecOrder {
  id: string; name: string; createdAt: string; cancelledAt: string | null; test: boolean; /** tagged qa-synthetic: excluded from commercial figures, still order history */ synthetic: boolean; customerId: string | null;
  subtotal: number; discounts: number; shipping: number; tax: number; total: number;
  refunds: Array<{ createdAt: string; amount: number }>; discountCodes: string[];
  lines: Array<{ title: string; quantity: number; discounted: number }>; delivery: DeliveryState;
}
export interface ExecCustomer { shopifyId: string; createdAt: string; numberOfOrders: number }

const TZ = "Europe/London";
const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
export const londonDay = (d: Date | string): string => fmt.format(typeof d === "string" ? new Date(d) : d);
export const addDays = (day: string, n: number): string => { const t = new Date(day + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
export const daysBetween = (a: string, b: string): number => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 864e5) + 1;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Resolve a preset to inclusive London dates and the equal-length previous period (null for All time). */
export function resolveRange(preset: Preset, now: Date, custom?: DayRange, earliest?: string): { range: DayRange; previous: DayRange | null } {
  const today = londonDay(now);
  let from = today;
  switch (preset) {
    case "today": break;
    case "7d": from = addDays(today, -6); break;
    case "30d": from = addDays(today, -29); break;
    case "90d": from = addDays(today, -89); break;
    case "12m": from = addDays(today, -364); break;
    case "mtd": from = today.slice(0, 8) + "01"; break;
    case "ytd": from = today.slice(0, 5) + "01-01"; break;
    case "all": from = earliest && earliest < today ? earliest : today; break;
    case "custom": if (!custom) throw new Error("custom range requires from/to"); return { range: custom, previous: prevOf(custom) };
  }
  const range = { from, to: today };
  return { range, previous: preset === "all" ? null : prevOf(range) };
}
const prevOf = (r: DayRange): DayRange => { const len = daysBetween(r.from, r.to); const to = addDays(r.from, -1); return { from: addDays(to, -(len - 1)), to }; };
/** Daily buckets up to 92 days, otherwise monthly. */
export function buckets(r: DayRange): { unit: "day" | "month"; keys: string[] } {
  const len = daysBetween(r.from, r.to); const keys: string[] = [];
  if (len <= 92) { for (let i = 0; i < len; i++) keys.push(addDays(r.from, i)); return { unit: "day", keys }; }
  let m = r.from.slice(0, 7); const end = r.to.slice(0, 7);
  while (m <= end) { keys.push(m); const y = Number(m.slice(0, 4)), mo = Number(m.slice(5, 7)); m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`; }
  return { unit: "month", keys };
}

/** History completeness: Shopify's customer totals vs the orders we can see. */
export function historyCoverage(orders: ExecOrder[], customers: ExecCustomer[], now: Date) {
  const visibleByCustomer = new Map<string, number>();
  for (const o of orders) if (!o.test && o.customerId) visibleByCustomer.set(o.customerId, (visibleByCustomer.get(o.customerId) ?? 0) + 1);
  let hidden = 0; const hiddenByCustomer = new Map<string, number>();
  for (const c of customers) { const h = Math.max(0, c.numberOfOrders - (visibleByCustomer.get(c.shopifyId) ?? 0)); if (h) { hidden += h; hiddenByCustomer.set(c.shopifyId, h); } }
  const windowStart = addDays(londonDay(new Date(now.getTime() - 60 * 864e5)), 1);
  return { hiddenOrders: hidden, hiddenByCustomer, windowStart };
}

export interface Kpi { value: number | null; previous: number | null; change: number | null }
const kpi = (value: number | null, previous: number | null): Kpi => ({ value, previous,
  change: value !== null && previous !== null && previous !== 0 ? Math.round(((value - previous) / Math.abs(previous)) * 1000) / 10 : null });

interface PeriodMetrics {
  orders: number; cancelled: number; grossSales: number; discounts: number; refunds: number; netSales: number; delivery: number; tax: number;
  aov: number | null; purchasingCustomers: number; newCustomers: number; returningCustomers: number; guestOrders: number; returningRate: number | null;
  newAccounts: number; refundRate: number | null;
}
const inR = (day: string, r: DayRange) => day >= r.from && day <= r.to;
function period(orders: ExecOrder[], customers: ExecCustomer[], hiddenBy: Map<string, number>, r: DayRange): PeriodMetrics {
  const history = orders.filter((o) => !o.test);
  const real = history.filter((o) => !o.synthetic);
  const placed = real.filter((o) => inR(londonDay(o.createdAt), r));
  const kept = placed.filter((o) => !o.cancelledAt);
  const gross = kept.reduce((a, o) => a + o.subtotal + o.discounts, 0), disc = kept.reduce((a, o) => a + o.discounts, 0);
  const refunds = real.filter((o) => !o.cancelledAt).flatMap((o) => o.refunds).filter((x) => inR(londonDay(x.createdAt), r)).reduce((a, x) => a + x.amount, 0);
  // first visible order per customer (cancelled included: Shopify counts them in numberOfOrders)
  const first = new Map<string, string>();
  for (const o of history) if (o.customerId) { const d = londonDay(o.createdAt); const f = first.get(o.customerId); if (!f || d < f) first.set(o.customerId, d); }
  const buyers = new Set(kept.filter((o) => o.customerId).map((o) => o.customerId!));
  let nw = 0, ret = 0;
  for (const id of buyers) { const f = first.get(id)!; if (!hiddenBy.get(id) && inR(f, r)) nw++; else ret++; }
  return {
    orders: placed.length, cancelled: placed.length - kept.length, grossSales: r2(gross), discounts: r2(disc), refunds: r2(refunds), netSales: r2(gross - disc - refunds),
    delivery: r2(kept.reduce((a, o) => a + o.shipping, 0)), tax: r2(kept.reduce((a, o) => a + o.tax, 0)),
    aov: kept.length ? r2((gross - disc) / kept.length) : null, purchasingCustomers: buyers.size, newCustomers: nw, returningCustomers: ret,
    guestOrders: kept.filter((o) => !o.customerId).length, returningRate: buyers.size ? Math.round((ret / buyers.size) * 1000) / 10 : null,
    newAccounts: customers.filter((c) => inR(londonDay(c.createdAt), r)).length, refundRate: gross - disc > 0 ? Math.round((refunds / (gross - disc)) * 1000) / 10 : null,
  };
}

export interface MembershipPeriod { earned: number; redeemed: number; expired: number; reversed: number; newMembers: number; series: Record<string, { earned: number; redeemed: number }> }

/** Pure: everything the dashboard needs for one range. */
export function computeCommerce(orders: ExecOrder[], customers: ExecCustomer[], range: DayRange, previous: DayRange | null, now: Date) {
  const cov = historyCoverage(orders, customers, now);
  const complete = (r: DayRange) => cov.hiddenOrders === 0 || r.from >= cov.windowStart;
  const cur = period(orders, customers, cov.hiddenByCustomer, range);
  const prevOk = previous !== null && complete(previous);
  const prev = prevOk ? period(orders, customers, cov.hiddenByCustomer, previous!) : null;
  const K = <T extends keyof PeriodMetrics>(k: T) => kpi(cur[k] as number | null, prev ? (prev[k] as number | null) : null);
  const b = buckets(range), pb = previous ? buckets(previous) : null;
  const keyOf = (iso: string) => (b.unit === "day" ? londonDay(iso) : londonDay(iso).slice(0, 7));
  const series = b.keys.map((k) => ({ key: k, netSales: 0, orders: 0, previousNetSales: null as number | null }));
  const idx = new Map(b.keys.map((k, i) => [k, i]));
  const real = orders.filter((o) => !o.test && !o.synthetic);
  for (const o of real) {
    if (!inR(londonDay(o.createdAt), range) || o.cancelledAt) continue;
    const i = idx.get(keyOf(o.createdAt)); if (i === undefined) continue;
    const sp = series[i]!; sp.netSales += o.subtotal; sp.orders++;
  }
  for (const o of real) if (!o.cancelledAt) for (const x of o.refunds) { if (!inR(londonDay(x.createdAt), range)) continue; const i = idx.get(keyOf(x.createdAt)); if (i !== undefined) series[i]!.netSales -= x.amount; }
  if (prevOk && pb) {
    const pidx = new Map(pb.keys.map((k, i) => [k, i])); const pk = (iso: string) => (pb.unit === "day" ? londonDay(iso) : londonDay(iso).slice(0, 7));
    const pv = pb.keys.map(() => 0);
    for (const o of real) { if (o.cancelledAt) continue; if (inR(londonDay(o.createdAt), previous!)) { const i = pidx.get(pk(o.createdAt)); if (i !== undefined) pv[i] = pv[i]! + o.subtotal; }
      for (const x of o.refunds) if (inR(londonDay(x.createdAt), previous!)) { const i = pidx.get(pk(x.createdAt)); if (i !== undefined) pv[i] = pv[i]! - x.amount; } }
    series.forEach((s, i) => { s.previousNetSales = i < pv.length ? r2(pv[i]!) : null; });
  }
  series.forEach((s) => { s.netSales = r2(s.netSales); });
  const placed = real.filter((o) => inR(londonDay(o.createdAt), range));
  const kept = placed.filter((o) => !o.cancelledAt);
  const frag = new Map<string, { title: string; quantity: number; netGBP: number; orders: number }>();
  for (const o of kept) for (const l of o.lines) { const f = frag.get(l.title) ?? { title: l.title, quantity: 0, netGBP: 0, orders: 0 }; f.quantity += l.quantity; f.netGBP = r2(f.netGBP + l.discounted); f.orders++; frag.set(l.title, f); }
  const codes = new Map<string, { code: string; orders: number; amountGBP: number }>();
  for (const o of kept) if (o.discountCodes.length) { const share = o.discounts / o.discountCodes.length; for (const c of o.discountCodes) { const k = c.toUpperCase(); const e = codes.get(k) ?? { code: k, orders: 0, amountGBP: 0 }; e.orders++; e.amountGBP = r2(e.amountGBP + share); codes.set(k, e); } }
  const delivery: Record<string, number> = {}; for (const o of placed) delivery[o.delivery] = (delivery[o.delivery] ?? 0) + 1;
  return {
    coverage: { complete: complete(range), previousComplete: previous ? prevOk : null, hiddenOrders: cov.hiddenOrders, visibleFrom: cov.windowStart,
      testOrdersExcluded: orders.filter((o) => o.test && inR(londonDay(o.createdAt), range)).length,
      syntheticOrdersExcluded: orders.filter((o) => !o.test && o.synthetic && inR(londonDay(o.createdAt), range)).length,
      note: complete(range) ? null : `Shopify shows orders from ${cov.windowStart} onwards; ${cov.hiddenOrders} older order(s) are not visible until read_all_orders is granted. Figures before that date are incomplete.` },
    kpis: { grossSales: K("grossSales"), discounts: K("discounts"), refunds: K("refunds"), netSales: K("netSales"), delivery: K("delivery"), tax: K("tax"), orders: K("orders"), cancelled: K("cancelled"),
      aov: K("aov"), purchasingCustomers: K("purchasingCustomers"), newCustomers: K("newCustomers"), returningCustomers: K("returningCustomers"), returningRate: K("returningRate"), newAccounts: K("newAccounts"), refundRate: K("refundRate") },
    guestOrders: cur.guestOrders,
    series: { unit: b.unit, points: series },
    fragrances: [...frag.values()].sort((a, b2) => b2.netGBP - a.netGBP || b2.quantity - a.quantity).slice(0, 12),
    discountCodes: [...codes.values()].sort((a, b2) => b2.amountGBP - a.amountGBP).slice(0, 12),
    delivery,
    orders: placed.sort((a, b2) => (a.createdAt < b2.createdAt ? 1 : -1)).slice(0, 200).map((o) => ({ name: o.name, createdAt: o.createdAt, day: londonDay(o.createdAt), bucket: keyOf(o.createdAt), customerId: o.customerId,
      netGBP: o.cancelledAt ? 0 : r2(o.subtotal), cancelled: Boolean(o.cancelledAt), delivery: o.delivery })),
  };
}

/** Ledger aggregates for a London-date range (membership activity). Ledger history is complete. */
const LEDGER_BY_DAY = `SELECT to_char(created_at AT TIME ZONE 'Europe/London', 'YYYY-MM-DD') k, entry_type t, SUM(points)::text pts FROM ledger_entries
  WHERE (created_at AT TIME ZONE 'Europe/London')::date BETWEEN $1::date AND $2::date GROUP BY 1, 2`;
const LEDGER_BY_MONTH = `SELECT to_char(created_at AT TIME ZONE 'Europe/London', 'YYYY-MM') k, entry_type t, SUM(points)::text pts FROM ledger_entries
  WHERE (created_at AT TIME ZONE 'Europe/London')::date BETWEEN $1::date AND $2::date GROUP BY 1, 2`;
export class PgExecutiveSource {
  constructor(private readonly db: Queryable) {}
  async membership(r: DayRange, unit: "day" | "month"): Promise<MembershipPeriod> {
    const [led, mem] = await Promise.all([
      this.db.query<{ k: string; t: string; pts: string }>(unit === "day" ? LEDGER_BY_DAY : LEDGER_BY_MONTH, [r.from, r.to]),
      this.db.query<{ n: string }>(`SELECT COUNT(*)::text n FROM customers WHERE (enrolled_at AT TIME ZONE 'Europe/London')::date BETWEEN $1::date AND $2::date`, [r.from, r.to]),
    ]);
    const out: MembershipPeriod = { earned: 0, redeemed: 0, expired: 0, reversed: 0, newMembers: Number(mem.rows[0]?.n ?? 0), series: {} };
    for (const row of led.rows) {
      const p = Number(row.pts); const s = (out.series[row.k] ??= { earned: 0, redeemed: 0 });
      if (row.t.startsWith("earn_")) { out.earned += p; s.earned += p; }
      else if (row.t === "spend") { out.redeemed += -p; s.redeemed += -p; }
      else if (row.t === "expire") out.expired += -p;
      else if (row.t === "clawback") out.reversed += -p;
    }
    return out;
  }
  async tiers(): Promise<Array<{ tier: string; count: number }>> {
    const r = await this.db.query<{ tier: string; n: string }>(`SELECT COALESCE(tier,'bronze') tier, COUNT(*)::text n FROM customers WHERE enrolled_at IS NOT NULL GROUP BY 1 ORDER BY 1`);
    return r.rows.map((x) => ({ tier: x.tier, count: Number(x.n) }));
  }
}

export interface ExecutiveQuery { preset: Preset; from?: string; to?: string; fresh?: boolean }
export class ExecutiveAnalytics {
  constructor(private readonly shopify: ShopifyCustomerReader | null, private readonly pg: PgExecutiveSource, private readonly reads: ConsoleReadSource) {}
  async dashboard(q: ExecutiveQuery, now = new Date()) {
    let orders: ExecOrder[] | null = null, customers: ExecCustomer[] | null = null, shopErr: string | null = null;
    if (this.shopify) {
      try { [orders, customers] = await Promise.all([this.shopify.allOrders(q.fresh), this.shopify.allCustomers(q.fresh).then((cs) => cs.map((c) => ({ shopifyId: c.shopifyId, createdAt: c.createdAt, numberOfOrders: c.numberOfOrders })))]); }
      catch (e) { shopErr = (e as Error).message.slice(0, 160); }
    } else shopErr = "Shopify Admin token not configured";
    const earliest = [...(orders ?? []).map((o) => londonDay(o.createdAt)), ...(customers ?? []).map((c) => londonDay(c.createdAt))].sort()[0];
    const { range, previous } = resolveRange(q.preset, now, q.preset === "custom" ? { from: q.from!, to: q.to! } : undefined, earliest);
    const unit = buckets(range).unit;
    const [mem, memPrev, tiers, liabilities] = await Promise.all([
      this.pg.membership(range, unit), previous ? this.pg.membership(previous, unit) : Promise.resolve(null), this.pg.tiers(), this.reads.liabilities(),
    ]);
    const commerce = orders && customers ? computeCommerce(orders, customers, range, previous, now) : null;
    return {
      asOf: now.toISOString(), timezone: TZ, currency: "GBP", preset: q.preset, range, previous,
      sources: { shopify: commerce ? { available: true, refreshedAt: this.shopify!.loadedAt("all-orders") } : { available: false, reason: shopErr } },
      commerce,
      membership: {
        earned: kpi(mem.earned, memPrev?.earned ?? null), redeemed: kpi(mem.redeemed, memPrev?.redeemed ?? null), expired: kpi(mem.expired, memPrev?.expired ?? null),
        reversed: kpi(mem.reversed, memPrev?.reversed ?? null), newMembers: kpi(mem.newMembers, memPrev?.newMembers ?? null),
        series: buckets(range).keys.map((k) => ({ key: k, earned: mem.series[k]?.earned ?? 0, redeemed: mem.series[k]?.redeemed ?? 0 })), tiers,
      },
      liabilities,
      definitions: {
        grossSales: "Product value before discounts (order subtotal + discounts). Excludes delivery and tax.",
        netSales: "Gross sales − discounts − refunds. Refunds count on the date Shopify issued them and may include refunded delivery or tax.",
        aov: "(Gross sales − discounts) ÷ orders, excluding cancelled orders.",
        excluded: "Shopify test orders, synthetic QA orders (tag qa-synthetic) and cancelled orders are excluded from sales. Synthetic orders still count as order history for coverage and new-customer checks.",
        newCustomer: "A customer whose first-ever order falls in the period (using Shopify's lifetime order count, so older hidden orders count as history).",
        lifetimeSpend: "Shopify lifetime spend and Athoor Privilege qualifying spend are separate figures and are not combined here.",
      },
    };
  }
}
