/** THE ATHOOR PRIVILEGE V4.0 rule set (owner specification v4.0 §6–§9).
 * Active only when PRIVILEGE_RULE_VERSION=GB-privilege-4.0 (see ruleVersion.ts).
 * Pass authoritative Shopify line amounts in GBP pence.
 * Never use a browser's prices, variant mappings, eligibility or member identity for checkout. */
export const version = 'GB-privilege-4.0' as const;
export const tiers = {
  Bronze: { spend: 0, fifths: 5 }, Silver: { spend: 30000, fifths: 6 },
  Gold: { spend: 75000, fifths: 7 }, 'VIP Royal': { spend: 150000, fifths: 8 },
} as const;
export type Tier = keyof typeof tiers;
export interface ProductRule { name: string; sku: string; price: number; points: number; floor: number | null; }
// Each multipack is one permanent Shopify variant.
export const catalogue: Readonly<Record<string, ProductRule>> = Object.freeze({
  '51365109432659': { name: 'Identity', sku: 'MAL-IDE-50ML', price: 5000, points: 50, floor: 4200 },
  '54335785992531': { name: 'Identity · two bottles', sku: 'MAL-IDE-50ML-X2', price: 7999, points: 60, floor: null },
  '54335786025299': { name: 'Identity · three bottles', sku: 'MAL-IDE-50ML-X3', price: 11499, points: 80, floor: null },
  '51365116510547': { name: 'Old Money', sku: 'MAL-OLM-50ML', price: 4500, points: 40, floor: 4000 },
  '54336193823059': { name: 'Old Money · two bottles', sku: 'MAL-OLM-50ML-X2', price: 7250, points: 50, floor: null },
  '54336193855827': { name: 'Old Money · three bottles', sku: 'MAL-OLM-50ML-X3', price: 10499, points: 60, floor: null },
  '51365111202131': { name: 'Gissah D’Aura', sku: 'MAL-GDA-50ML', price: 4500, points: 40, floor: 4000 },
  '54336177537363': { name: 'Gissah D’Aura · two bottles', sku: 'MAL-GDA-50ML-X2', price: 7250, points: 50, floor: null },
  '54336177570131': { name: 'Gissah D’Aura · three bottles', sku: 'MAL-GDA-50ML-X3', price: 10499, points: 60, floor: null },
  '53326393966931': { name: 'The House Collection', sku: 'MAL-HOUSE-3X50ML', price: 10999, points: 60, floor: null },
  // Owner-approved 12 Dec 2026: 60 points, excluded from redemption like every bundle.
  '54336194249043': { name: 'The Collection', sku: 'MAL-COMBO-3X50ML', price: 11000, points: 60, floor: null },
});
export interface Line {
  variant: string; quantity: number; unitPrice: number; compareAt: number | null;
  /** Shopify SKU. Matches the rule when the variant id differs (e.g. the staging store). */
  sku?: string | null;
  // Supplied by the trusted provider after excluding gift cards and exploded bundle components.
  merchandise: boolean;
}
export interface Basket { lines: readonly Line[]; currency: string; otherPromotion: boolean; }
export const rewards = { 500: { points: 100, minimum: 4500 }, 1000: { points: 200, minimum: 9000 } } as const;
const integer = (n: number) => Number.isSafeInteger(n) && n >= 0;
function check(basket: Basket) {
  if (basket.currency !== 'GBP' || typeof basket.otherPromotion !== 'boolean' || basket.lines.length > 250) throw Error('Invalid basket');
  for (const l of basket.lines) {
    if (!integer(l.quantity) || l.quantity < 1 || l.quantity > 9999 || !integer(l.unitPrice) || !integer(l.unitPrice*l.quantity) || l.unitPrice > 100000000 || (l.compareAt !== null && !integer(l.compareAt)) || typeof l.merchandise !== 'boolean') throw Error('Invalid merchandise line');
  }
}
const bySku: ReadonlyMap<string, ProductRule> = new Map(Object.values(catalogue).map(r => [r.sku, r]));
/** The configured rule for a variant id, else for its SKU. Unconfigured products earn zero. */
export function ruleFor(variant: string, sku?: string | null): ProductRule | undefined {
  if (Object.hasOwn(catalogue, variant)) return catalogue[variant];
  return sku ? bySku.get(sku) : undefined;
}
/** Legacy tier ids (customers.tier) mapped to the V4 names. Tier thresholds are identical. */
export const tierFromLegacy: Readonly<Record<string, Tier>> = {
  bronze: 'Bronze', silver: 'Silver', gold: 'Gold', royal_vip: 'VIP Royal',
};
function matched(line: Line) {
  const rule = ruleFor(line.variant, line.sku);
  if (!line.merchandise || !rule || rule.price !== line.unitPrice) return;
  if (rule.floor !== null && (line.compareAt ?? 0) > line.unitPrice) return;
  return rule;
}
export type Quote = { ok: false; reason: 'amount'|'balance'|'promotion'|'subtotal'|'capacity' } |
  { ok: true; points: number; discount: number; lineDiscounts: number[] };
export function quote(basket: Basket, requested: number, balance: number): Quote {
  check(basket);
  if (requested !== 500 && requested !== 1000) return { ok:false, reason:'amount' };
  const reward = rewards[requested];
  if (!integer(balance) || balance < reward.points) return { ok:false, reason:'balance' };
  if (basket.otherPromotion) return { ok:false, reason:'promotion' };
  let subtotal = 0;
  let remaining: number = requested;
  const lineDiscounts = basket.lines.map(line => {
    const rule = matched(line);
    if (!rule || rule.floor === null) return 0;
    subtotal += rule.price * line.quantity;
    const discount = Math.min(remaining, (rule.price-rule.floor)*line.quantity);
    remaining -= discount;
    return discount;
  });
  if (subtotal < reward.minimum) return { ok:false, reason:'subtotal' };
  if (remaining > 0) return { ok:false, reason:'capacity' };
  return {ok:true, points:reward.points, discount:requested, lineDiscounts};
}
// Sum exact rational earnings before applying the tier and rounding once.
export function pendingPoints(basket: Basket, tier: Tier, actualPaid: readonly number[]): number {
  check(basket);
  if (!Object.hasOwn(tiers,tier) || actualPaid.length !== basket.lines.length) throw Error('Invalid earning input');
  const byPrice = new Map<number,bigint>();
  for (const [i,line] of basket.lines.entries()) {
    const paid = actualPaid[i]!;
    if (!integer(paid) || paid > line.quantity*line.unitPrice) throw Error('Invalid paid amount');
    const rule = matched(line);
    if (rule) byPrice.set(rule.price,(byPrice.get(rule.price) ?? 0n)+BigInt(rule.points)*BigInt(paid));
  }
  if (basket.otherPromotion) return 0;
  let numerator = 0n, denominator = 1n;
  for (const [price,points] of byPrice) {
    numerator = numerator*BigInt(price)+points*denominator;
    denominator *= BigInt(price);
  }
  return Number(numerator * BigInt(tiers[tier].fifths) / (denominator*5n));
}
