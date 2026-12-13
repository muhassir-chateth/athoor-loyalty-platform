/**
 * Owner-only financial model and profitability warnings (Master Plan V4.0 Addendum 02 §1–§5).
 *
 * Contribution per order = (merchandise + delivery collected) ÷ (1 + VAT)
 *   − landed cost − packaging − postage − payment fee (% of gross + fixed)
 *   − future reward provision (points earned × point value × expected redemption).
 * VAT is never charged on profit; recoverable import VAT is excluded (landed cost is ex-VAT).
 * Figures are provisional owner inputs, editable only by the owner (Render variable
 * FINANCE_MODEL_CONFIG, JSON). Nothing here is exposed to customers or the public API.
 * It reports; it never changes prices, discounts or rules.
 */
import { z } from "zod";
import { catalogue, pendingPoints, type Tier } from "../privilege/policy.js";

const money = z.number().finite().min(0).max(100000);
export const FinanceConfigSchema = z.object({
  vatRate: z.number().min(0).max(1).default(0.2),
  paymentFeePct: z.number().min(0).max(1).default(0.02),
  paymentFeeFixedGBP: money.default(0.25),
  packagingPerBottleGBP: money.default(2),
  packagingStressPerBottleGBP: money.default(3),
  postagePerOrderGBP: money.default(2.5),
  /** Live store delivery settings (verify in Shopify): standard charge and free-delivery threshold after discounts. */
  deliveryChargeGBP: money.default(2.99),
  freeDeliveryFromGBP: money.default(60),
  landedCostGBP: z.object({ identity: money.default(25), oldMoney: money.default(20), gissah: money.default(20) }).default({ identity: 25, oldMoney: 20, gissah: 20 }),
  pointValueGBP: money.default(0.05),
  /** Share of earned points expected to be redeemed. 1 = worst case. */
  redemptionRate: z.number().min(0).max(1).default(1),
  /** Warn when an order's contribution falls below this. Not a mandatory threshold (Addendum 02 §4). */
  warnBelowContributionGBP: money.default(5),
  monthlyOverheadGBP: z.record(z.string(), money).default({ shopify: 25, vatAccounting: 15 }),
});
export type FinanceConfig = z.infer<typeof FinanceConfigSchema>;

export function loadFinanceConfig(raw: string | undefined): { config: FinanceConfig; source: "owner" | "defaults"; error?: string } {
  if (!raw || raw.trim() === "") return { config: FinanceConfigSchema.parse({}), source: "defaults" };
  try {
    const parsed = FinanceConfigSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return { config: parsed.data, source: "owner" };
    return { config: FinanceConfigSchema.parse({}), source: "defaults", error: "FINANCE_MODEL_CONFIG is invalid; defaults shown" };
  } catch {
    return { config: FinanceConfigSchema.parse({}), source: "defaults", error: "FINANCE_MODEL_CONFIG is not valid JSON; defaults shown" };
  }
}

type Fragrance = "identity" | "oldMoney" | "gissah";
const FRAGRANCE_BY_SKU: Record<string, Fragrance[]> = {
  "MAL-IDE-50ML": ["identity"], "MAL-IDE-50ML-X2": ["identity", "identity"], "MAL-IDE-50ML-X3": ["identity", "identity", "identity"],
  "MAL-OLM-50ML": ["oldMoney"], "MAL-OLM-50ML-X2": ["oldMoney", "oldMoney"], "MAL-OLM-50ML-X3": ["oldMoney", "oldMoney", "oldMoney"],
  "MAL-GDA-50ML": ["gissah"], "MAL-GDA-50ML-X2": ["gissah", "gissah"], "MAL-GDA-50ML-X3": ["gissah", "gissah", "gissah"],
  "MAL-HOUSE-3X50ML": ["identity", "oldMoney", "gissah"], "MAL-COMBO-3X50ML": ["identity", "oldMoney", "gissah"],
};
/** Approved minimum selling prices: loyalty floors (V4 §7) and the approved promotional exceptions (V4 §8, D-7). */
const LOYALTY_FLOOR_GBP: Record<string, number> = { "MAL-IDE-50ML": 42, "MAL-OLM-50ML": 40, "MAL-GDA-50ML": 40 };
const PROMO_EXCEPTION_FLOOR_GBP: Record<string, number> = { "MAL-IDE-50ML": 42.5, "MAL-OLM-50ML": 38.25, "MAL-GDA-50ML": 38.25 };
const SINGLES = Object.keys(LOYALTY_FLOOR_GBP);
const r2 = (n: number) => Math.round(n * 100) / 100;

export interface OrderEconomics {
  merchandiseGBP: number; deliveryCollectedGBP: number; revenueExVatGBP: number; vatGBP: number;
  landedGBP: number; packagingGBP: number; postageGBP: number; paymentFeeGBP: number;
  pointsEarned: number; rewardProvisionGBP: number;
  contributionGBP: number; contributionStressGBP: number;
}
export function orderEconomics(cfg: FinanceConfig, lines: Array<{ sku: string; paidGBP: number }>, opts: { promotional: boolean; tier?: Tier } = { promotional: false }): OrderEconomics {
  const merch = lines.reduce((s, l) => s + l.paidGBP, 0);
  const delivery = merch >= cfg.freeDeliveryFromGBP ? 0 : cfg.deliveryChargeGBP;
  const gross = merch + delivery;
  const exVat = gross / (1 + cfg.vatRate);
  const bottles = lines.flatMap((l) => FRAGRANCE_BY_SKU[l.sku] ?? []);
  const landed = bottles.reduce((s, f) => s + cfg.landedCostGBP[f], 0);
  const fee = gross * cfg.paymentFeePct + cfg.paymentFeeFixedGBP;
  const byVariant = Object.entries(catalogue);
  const basket = {
    currency: "GBP", otherPromotion: opts.promotional,
    lines: lines.map((l) => { const [variant, rule] = byVariant.find(([, r]) => r.sku === l.sku)!; return { variant, sku: l.sku, quantity: 1, unitPrice: rule.price, compareAt: null, merchandise: true }; }),
  };
  const points = pendingPoints(basket, opts.tier ?? "Bronze", lines.map((l) => Math.round(l.paidGBP * 100)));
  const provision = points * cfg.pointValueGBP * cfg.redemptionRate;
  const base = exVat - landed - cfg.postagePerOrderGBP - fee - provision;
  return {
    merchandiseGBP: r2(merch), deliveryCollectedGBP: r2(delivery), revenueExVatGBP: r2(exVat), vatGBP: r2(gross - exVat),
    landedGBP: r2(landed), packagingGBP: r2(bottles.length * cfg.packagingPerBottleGBP), postageGBP: r2(cfg.postagePerOrderGBP), paymentFeeGBP: r2(fee),
    pointsEarned: points, rewardProvisionGBP: r2(provision),
    contributionGBP: r2(base - bottles.length * cfg.packagingPerBottleGBP),
    contributionStressGBP: r2(base - bottles.length * cfg.packagingStressPerBottleGBP),
  };
}

export type WarningLevel = "ok" | "low" | "loss" | "below_minimum";
function level(cfg: FinanceConfig, e: OrderEconomics, belowMinimum: boolean): WarningLevel {
  if (belowMinimum) return "below_minimum";
  if (e.contributionStressGBP < 0 || e.contributionGBP < 0) return "loss";
  if (e.contributionGBP < cfg.warnBelowContributionGBP) return "low";
  return "ok";
}

export interface OfferRow { product: string; sku: string; offer: string; status: "approved_active" | "approved_inactive" | "approved_until"; priceGBP: number; economics: OrderEconomics; warning: WarningLevel; note?: string }
/** Every approved offer on every configured product (single-bottle orders; sets at full price). */
export function offerTable(cfg: FinanceConfig): OfferRow[] {
  const rows: OfferRow[] = [];
  for (const rule of Object.values(catalogue)) {
    const price = rule.price / 100;
    const add = (offer: string, status: OfferRow["status"], paid: number, promotional: boolean, minimum?: number, note?: string) => {
      const e = orderEconomics(cfg, [{ sku: rule.sku, paidGBP: paid }], { promotional });
      rows.push({ product: rule.name, sku: rule.sku, offer, status, priceGBP: r2(paid), economics: e, warning: level(cfg, e, minimum !== undefined && paid + 1e-9 < minimum), ...(note ? { note } : {}) });
    };
    add("Full price", "approved_active", price, false);
    if (!SINGLES.includes(rule.sku)) continue;
    add("£5 points reward (100 points, £45+)", "approved_inactive", price - 5, false, LOYALTY_FLOOR_GBP[rule.sku], "V4, after activation");
    add("Welcome £6.75 (WELCOME675)", "approved_active", price - 6.75, true, PROMO_EXCEPTION_FLOOR_GBP[rule.sku]);
    add("Birthday £6.75", "approved_inactive", price - 6.75, true, PROMO_EXCEPTION_FLOOR_GBP[rule.sku], "V4, after approval");
    add("ATHOOR15 (15%)", "approved_until", r2(price * 0.85), true, PROMO_EXCEPTION_FLOOR_GBP[rule.sku], "ends 11 Jan 2027");
    add("Recovery 10% (selected customers)", "approved_inactive", r2(price * 0.9), true, LOYALTY_FLOOR_GBP[rule.sku], "approved strategy, not active");
  }
  // £10 reward needs £90 of single bottles: two Old Money is the smallest qualifying basket.
  const e = orderEconomics(cfg, [{ sku: "MAL-OLM-50ML", paidGBP: 40 }, { sku: "MAL-OLM-50ML", paidGBP: 40 }], { promotional: false });
  rows.push({ product: "Old Money × 2 singles", sku: "MAL-OLM-50ML", offer: "£10 points reward (200 points, £90+)", status: "approved_inactive", priceGBP: 80, economics: e, warning: level(cfg, e, false), note: "V4, after activation" });
  return rows;
}

export interface ShopifyDiscountSummary {
  code: string; title: string; status: string; percentage: number | null; amountGBP: number | null; appliesOnEachItem: boolean;
  skus: string[]; allCustomers: boolean; endsAt: string | null; usageLimit: number | null; used: number;
  combinesWithProduct: boolean; combinesWithOrder: boolean; minimumSubtotalGBP: number | null;
}
export interface DiscountReview { code: string; title: string; approved: boolean; reason: string; flags: string[]; lowestPrices: Array<{ sku: string; priceGBP: number; contributionGBP: number; warning: WarningLevel }>; used: number; endsAt: string | null }
const APPROVED_CODES: Array<[RegExp, string]> = [
  [/^WELCOME675$/, "Approved welcome offer (WELCOME675)"],
  [/^ATHOOR15$/, "Approved welcome offer until 11 Jan 2027 (ATHOOR15)"],
  [/^ATH-DLV-/, "Delivery Privilege (shipping only)"],
  [/^ATH-[A-Z2-9]{4}-[A-Z2-9]{4}$/, "Athoor Privilege points reward"],
  [/^BDAY-[A-Z2-9]{4}-[A-Z2-9]{4}$/, "Athoor Privilege birthday reward"],
];
export function reviewDiscounts(cfg: FinanceConfig, discounts: readonly ShopifyDiscountSummary[]): DiscountReview[] {
  return discounts.filter((d) => d.status === "ACTIVE" || d.status === "SCHEDULED").map((d) => {
    const hit = APPROVED_CODES.find(([re]) => re.test(d.code.toUpperCase()));
    const flags: string[] = [];
    if (!d.endsAt) flags.push("no end date");
    if (d.allCustomers) flags.push("any customer can use it");
    if (d.usageLimit === null) flags.push("no usage limit");
    if (d.skus.some((s) => !SINGLES.includes(s) && FRAGRANCE_BY_SKU[s])) flags.push("applies to sets and multi-bottle packs");
    if (d.combinesWithProduct || d.combinesWithOrder) flags.push("combines with other product or order discounts");
    const lowest = d.skus.filter((s) => FRAGRANCE_BY_SKU[s]).map((sku) => {
      const price = Object.values(catalogue).find((r) => r.sku === sku)!.price / 100;
      const paid = d.percentage !== null ? r2(price * (1 - d.percentage)) : r2(Math.max(0, price - (d.amountGBP ?? 0)));
      const e = orderEconomics(cfg, [{ sku, paidGBP: paid }], { promotional: true });
      const minimum = hit ? PROMO_EXCEPTION_FLOOR_GBP[sku] : LOYALTY_FLOOR_GBP[sku];
      return { sku, priceGBP: paid, contributionGBP: e.contributionGBP, warning: level(cfg, e, minimum !== undefined && paid + 1e-9 < minimum) };
    });
    if (lowest.some((l) => l.warning === "below_minimum")) flags.push("sells below the approved minimum price");
    if (lowest.some((l) => l.warning === "loss")) flags.push("loss-making on at least one product");
    return { code: d.code, title: d.title, approved: !!hit, reason: hit ? hit[1] : "Not in the approved commercial plan", flags: hit ? flags.filter((f) => !(f === "no usage limit" && /WELCOME675|ATHOOR15/.test(d.code)) && !(f === "no end date" && d.usageLimit === 1 && !d.allCustomers)) : flags, lowestPrices: lowest, used: d.used, endsAt: d.endsAt };
  });
}

export function breakEven(cfg: FinanceConfig): { monthlyOverheadGBP: number; ordersPerMonthAtFullPrice: Record<string, number> } {
  const overhead = Object.values(cfg.monthlyOverheadGBP).reduce((s, v) => s + v, 0);
  const out: Record<string, number> = {};
  for (const sku of SINGLES) {
    const price = Object.values(catalogue).find((r) => r.sku === sku)!.price / 100;
    const c = orderEconomics(cfg, [{ sku, paidGBP: price }], { promotional: false }).contributionGBP;
    out[sku] = c > 0 ? Math.ceil(overhead / c) : Infinity;
  }
  return { monthlyOverheadGBP: r2(overhead), ordersPerMonthAtFullPrice: out };
}

export interface FinanceDeps { configRaw: () => string | undefined; discounts?: () => Promise<ShopifyDiscountSummary[]> }
export async function financeReport(deps: FinanceDeps) {
  const { config, source, error } = loadFinanceConfig(deps.configRaw());
  let discounts: DiscountReview[] | null = null; let discountsError: string | null = null;
  if (deps.discounts) { try { discounts = reviewDiscounts(config, await deps.discounts()); } catch { discountsError = "Shopify discounts unavailable"; } }
  else discountsError = "Shopify not connected";
  return { generatedAt: new Date().toISOString(), config, configSource: source, ...(error ? { configError: error } : {}), offers: offerTable(config), breakEven: breakEven(config), discounts, discountsError,
    notes: ["Provisional owner figures (Addendum 02). Excludes returns allowance, labour and unverified costs.", "Recalculate with actual invoices before production activation.", "This report never changes prices, discounts or rules."] };
}

const DISCOUNTS_QUERY = `query($after: String) { codeDiscountNodes(first: 100, after: $after, query: "status:active OR status:scheduled") { pageInfo { hasNextPage endCursor } nodes { codeDiscount { __typename ... on DiscountCodeBasic {
  title status endsAt usageLimit asyncUsageCount codes(first: 1) { nodes { code } }
  combinesWith { productDiscounts orderDiscounts }
  context { __typename }
  minimumRequirement { ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount } } }
  customerGets { value { __typename ... on DiscountPercentage { percentage } ... on DiscountAmount { amount { amount } appliesOnEachItem } }
    items { __typename ... on DiscountProducts { productVariants(first: 50) { nodes { sku } } products(first: 20) { nodes { variants(first: 10) { nodes { sku } } } } } } } } } } } }`;
type Req = (q: string, v: Record<string, unknown>) => Promise<any>;
/** Reads active and scheduled basic code discounts (read-only). */
export function shopifyDiscountReader(request: Req): () => Promise<ShopifyDiscountSummary[]> {
  return async () => {
    const out: ShopifyDiscountSummary[] = []; let after: string | null = null;
    for (let page = 0; page < 10; page++) {
      const data = await request(DISCOUNTS_QUERY, { after });
      const conn = data.codeDiscountNodes;
      for (const n of conn.nodes) {
        const d = n.codeDiscount; if (d?.__typename !== "DiscountCodeBasic") continue;
        const v = d.customerGets?.value; const items = d.customerGets?.items;
        const skus = [...(items?.productVariants?.nodes ?? []).map((x: any) => x.sku), ...(items?.products?.nodes ?? []).flatMap((p: any) => p.variants.nodes.map((x: any) => x.sku))].filter(Boolean);
        out.push({ code: d.codes?.nodes?.[0]?.code ?? d.title, title: d.title, status: d.status, endsAt: d.endsAt ?? null, usageLimit: d.usageLimit ?? null, used: d.asyncUsageCount ?? 0,
          percentage: v?.__typename === "DiscountPercentage" ? v.percentage : null, amountGBP: v?.__typename === "DiscountAmount" ? Number(v.amount.amount) : null, appliesOnEachItem: !!v?.appliesOnEachItem,
          skus: [...new Set(skus as string[])], allCustomers: d.context?.__typename === "DiscountBuyerSelectionAll",
          combinesWithProduct: !!d.combinesWith?.productDiscounts, combinesWithOrder: !!d.combinesWith?.orderDiscounts,
          minimumSubtotalGBP: d.minimumRequirement?.greaterThanOrEqualToSubtotal ? Number(d.minimumRequirement.greaterThanOrEqualToSubtotal.amount) : null });
      }
      if (!conn.pageInfo.hasNextPage) break; after = conn.pageInfo.endCursor;
    }
    return out;
  };
}
