/**
 * Trusted adapter: a verified Shopify `orders/paid` payload → the V4 policy inputs.
 *
 * Amounts come from the webhook (authoritative Shopify line amounts), never a
 * browser. Presentment (shopper) money is used when present, so a GBP market on a
 * store with another base currency still yields GBP pence.
 *
 * Classification of the order's discounts (V4 §6–§8):
 *   - a loyalty reward code (ATH-XXXX-XXXX)      → loyalty-discounted order; earns
 *                                                   proportionally to paid value
 *   - a shipping discount (incl. the delivery    → not a merchandise promotion
 *     privilege ATH-DLV-…, free-delivery rates)
 *   - anything else on merchandise (ATHOOR15,    → promotional order: tier spend
 *     birthday, recovery, manual, automatic)       counts, zero purchase points
 */
import { isValidCodeFormat } from "../redemption/discountCodeFormat.js";
import type { Basket, Line } from "./policy.js";

interface MoneySet { presentment_money?: { amount?: string | number } | null; shop_money?: { amount?: string | number } | null }
interface PayloadAllocation { amount?: string | number; amount_set?: MoneySet | null; discount_application_index?: number }
interface PayloadLine {
  id?: number | string; variant_id?: number | string | null; sku?: string | null; quantity?: number;
  price?: string | number; price_set?: MoneySet | null; gift_card?: boolean;
  discount_allocations?: PayloadAllocation[] | null;
}
interface PayloadApplication { type?: string; code?: string | null; title?: string | null; target_type?: string }
export interface OrdersPaidLike {
  currency?: string; presentment_currency?: string;
  line_items?: PayloadLine[] | null;
  discount_applications?: PayloadApplication[] | null;
  processed_at?: string | null; created_at?: string | null;
}

/** One basket line plus the Shopify line-item id that refunds refer to. */
export interface V4BasketLine extends Line { lineItemId: string }
export interface V4Basket extends Omit<Basket, 'lines'> { lines: V4BasketLine[] }
export interface V4OrderInputs {
  basket: V4Basket;
  /** Actual paid merchandise per line (pence), after every line discount. */
  paid: number[];
  /** Loyalty-reward discount allocated to each line (pence). */
  reward: number[];
  /** Total loyalty reward on the order (pence). */
  rewardPence: number;
  /** The reward code used, if any. */
  rewardCode: string | null;
  /** Net paid merchandise (pence), excluding gift cards, shipping and tax. */
  netPence: number;
  paidAt: Date;
}

const pence = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error("Invalid money amount in order payload");
  return Math.round(n * 100);
};
const money = (plain: unknown, set: MoneySet | null | undefined): number =>
  pence(set?.presentment_money?.amount ?? plain ?? set?.shop_money?.amount ?? 0);

export type DiscountClass = "reward" | "shipping" | "promotion";
export function classifyApplication(app: PayloadApplication): DiscountClass {
  if (app.target_type === "shipping_line") return "shipping";
  if (app.type === "discount_code" && app.code && isValidCodeFormat(app.code.trim().toUpperCase())) return "reward";
  return "promotion";
}

export function v4InputsFromOrder(payload: OrdersPaidLike): V4OrderInputs {
  const apps = payload.discount_applications ?? [];
  const classes = apps.map(classifyApplication);
  let otherPromotion = classes.includes("promotion");
  const rewardIndex = classes.indexOf("reward");
  const rewardCode = rewardIndex >= 0 ? (apps[rewardIndex]!.code ?? "").trim().toUpperCase() : null;
  // Two loyalty codes on one order cannot happen at checkout (they do not combine);
  // if a payload ever shows it, treat the order as promotional rather than guess.
  if (classes.filter((c) => c === "reward").length > 1) otherPromotion = true;

  const lines: V4BasketLine[] = [];
  const paid: number[] = [];
  const reward: number[] = [];
  for (const item of payload.line_items ?? []) {
    const quantity = Number(item.quantity ?? 0);
    if (!Number.isSafeInteger(quantity) || quantity < 1) continue;
    const unitPrice = money(item.price, item.price_set);
    let discount = 0;
    let rewardShare = 0;
    for (const a of item.discount_allocations ?? []) {
      const amount = money(a.amount, a.amount_set);
      const cls = classes[a.discount_application_index ?? -1];
      if (cls === "shipping") continue;
      discount += amount;
      if (cls === "reward") rewardShare += amount;
    }
    const gross = unitPrice * quantity;
    lines.push({
      lineItemId: String(item.id ?? lines.length),
      variant: String(item.variant_id ?? ""),
      sku: item.sku ?? null,
      quantity,
      unitPrice,
      // orders/paid carries no compare-at price; a markdown is still excluded
      // because the paid unit price no longer matches the configured price.
      compareAt: null,
      merchandise: item.gift_card !== true,
    });
    paid.push(Math.max(0, gross - Math.min(discount, gross)));
    reward.push(Math.min(rewardShare, gross));
  }
  const netPence = lines.reduce((sum, l, i) => (l.merchandise ? sum + paid[i]! : sum), 0);
  const rewardPence = reward.reduce((a, b) => a + b, 0);
  const at = payload.processed_at ?? payload.created_at;
  return {
    basket: { lines, currency: payload.presentment_currency ?? payload.currency ?? "", otherPromotion },
    paid,
    reward,
    rewardPence,
    rewardCode,
    netPence,
    paidAt: at ? new Date(at) : new Date(),
  };
}
