/**
 * THE ATHOOR PRIVILEGE V4.0 — birthday reward (owner specification v4.0 §8, decision D-9).
 *
 * 15% on ONE eligible full-price single bottle, once a year, valid for 30 days
 * from the member's birthday (Europe/London). No points, no stacking, no bundles.
 *
 * Single-bottle enforcement without paid apps or Plus: a native Shopify
 * "buy X get Y" code — buy one eligible bottle (spend ≥ the cheapest single,
 * £45), get ONE eligible bottle at 15%, once per order. Bundles are not entitled.
 * It combines with shipping discounts only, so it never stacks with ATHOOR15 or a
 * points reward. An order using it is a promotional order and earns no purchase
 * points (v4Order.ts) while counting towards the member's circle.
 *
 * Inactive unless BIRTHDAY_REWARD_ENABLED=true AND the V4 rule version is
 * active. Issuing a code sends nothing; the birthday email is a separate,
 * owner-approved send.
 */
import type { Queryable } from "../ledger/repository.js";
import { generateCandidateCode } from "../redemption/discountCodeFormat.js";
import { windowOpenDateFor } from "../profile/birthday.js";
import { singleBottleRules, type EligibleVariant } from "./v4Redemption.js";

export const BIRTHDAY_PERCENT = 0.15;
export const BIRTHDAY_VALID_DAYS = 30;
export const BIRTHDAY_JOB = "v4BirthdayRewards" as const;
const DAY = 86_400_000;

export function birthdayRewardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BIRTHDAY_REWARD_ENABLED === "true";
}

/** Cheapest configured single bottle (pence) — the "buy" threshold. */
export const cheapestSinglePence = Math.min(...singleBottleRules.map((r) => r.price));

export function buildBirthdayDiscountInput(i: { code: string; customerGid: string; variantGids: string[]; startsAt: Date; endsAt: Date }) {
  return {
    title: `Athoor Privilege birthday 15% ${i.code}`,
    code: i.code,
    startsAt: i.startsAt.toISOString(),
    endsAt: i.endsAt.toISOString(),
    usageLimit: 1,
    usesPerOrderLimit: 1,
    context: { customers: { add: [i.customerGid] } },
    combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: true },
    customerBuys: { value: { amount: (cheapestSinglePence / 100).toFixed(2) }, items: { products: { productVariantsToAdd: i.variantGids } } },
    customerGets: {
      value: { discountOnQuantity: { quantity: "1", effect: { percentage: BIRTHDAY_PERCENT } } },
      items: { products: { productVariantsToAdd: i.variantGids } },
    },
  };
}

/** London midnight of a YYYY-MM-DD date. */
function londonMidnight(ymd: string): Date {
  const utc = new Date(`${ymd}T00:00:00Z`);
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", hourCycle: "h23" }).formatToParts(utc);
  const offsetHours = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  return new Date(utc.getTime() - offsetHours * 3_600_000);
}

export interface BirthdayGateway {
  eligibleVariants(skus: readonly string[]): Promise<EligibleVariant[]>;
  createBirthdayCode(input: ReturnType<typeof buildBirthdayDiscountInput>): Promise<string>;
  writeState(shopifyCustomerId: string, state: { code: string; starts_at: string; expires_at: string; percent: number }): Promise<void>;
}
export interface BirthdayDeps {
  transactor: { transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> };
  gateway: BirthdayGateway;
  now?: () => Date;
  random?: (max: number) => number;
}

/** Issues this year's code to every member whose birthday window is open and who has none yet. */
export async function runBirthdayRewards(deps: BirthdayDeps, limit = 200): Promise<{ issued: number; checked: number; failed: number }> {
  const now = deps.now ? deps.now() : new Date();
  const year = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric" }).format(now));
  const candidates = await deps.transactor.transaction((tx) => tx.query<{ id: string; shopify_customer_id: string; birth_month: number; birth_day: number }>(
    `SELECT c.id, c.shopify_customer_id::text, b.birth_month, b.birth_day
       FROM customer_birthdays b JOIN customers c ON c.id = b.customer_id
      WHERE NOT EXISTS (SELECT 1 FROM birthday_grants g WHERE g.customer_id = c.id AND g.grant_year = $1)
      LIMIT $2`, [year, limit]));
  let variants: EligibleVariant[] | null = null;
  let issued = 0;
  let failed = 0;
  for (const c of candidates.rows) {
    for (const y of [year, year - 1]) {
      const start = londonMidnight(windowOpenDateFor({ month: c.birth_month, day: c.birth_day }, y));
      const end = new Date(start.getTime() + BIRTHDAY_VALID_DAYS * DAY);
      if (now < start || now >= end) continue;
      variants ??= await deps.gateway.eligibleVariants(singleBottleRules.map((r) => r.sku));
      if (variants.length === 0) return { issued, checked: candidates.rows.length, failed };
      // Claim the year inside a transaction; it commits only if Shopify issued the code.
      let done = false;
      try { done = await deps.transactor.transaction(async (tx) => {
        const claim = await tx.query(`INSERT INTO birthday_grants (customer_id, grant_year) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING 1`, [c.id, y]);
        if ((claim.rowCount ?? claim.rows.length) === 0) return false;
        const code = "BDAY-" + generateCandidateCode(deps.random).slice(4);
        await deps.gateway.createBirthdayCode(buildBirthdayDiscountInput({ code, customerGid: `gid://shopify/Customer/${c.shopify_customer_id}`, variantGids: variants!.map((v) => v.gid), startsAt: start, endsAt: end }));
        await deps.gateway.writeState(c.shopify_customer_id, { code, starts_at: start.toISOString(), expires_at: end.toISOString(), percent: 15 });
        return true;
      }); } catch { failed += 1; }
      if (done) issued += 1;
      break;
    }
  }
  return { issued, checked: candidates.rows.length, failed };
}

type Requester = (query: string, variables: Record<string, unknown>) => Promise<{ data?: unknown; errors?: unknown }>;
export function shopifyBirthdayGateway(request: Requester, eligibleVariants: BirthdayGateway["eligibleVariants"]): BirthdayGateway {
  return {
    eligibleVariants,
    async createBirthdayCode(input) {
      const r = await request(`mutation($d: DiscountCodeBxgyInput!){ discountCodeBxgyCreate(bxgyCodeDiscount:$d){ codeDiscountNode{ id } userErrors{ message } } }`, { d: input });
      const p = (r.data as { discountCodeBxgyCreate?: { codeDiscountNode?: { id: string } | null; userErrors?: Array<{ message: string }> } })?.discountCodeBxgyCreate;
      if (!p?.codeDiscountNode || (p.userErrors?.length ?? 0) > 0) throw new Error("discountCodeBxgyCreate: " + (p?.userErrors ?? []).map((e) => e.message).join("; "));
      return p.codeDiscountNode.id;
    },
    async writeState(id, state) {
      const r = await request(`mutation($m:[MetafieldsSetInput!]!){ metafieldsSet(metafields:$m){ userErrors{ message } } }`,
        { m: [{ ownerId: `gid://shopify/Customer/${id}`, namespace: "loyalty", key: "birthday_reward", type: "json", value: JSON.stringify(state) }] });
      const errs = (r.data as { metafieldsSet?: { userErrors?: Array<{ message: string }> } })?.metafieldsSet?.userErrors ?? [];
      if (errs.length) throw new Error("metafieldsSet: " + errs.map((e) => e.message).join("; "));
    },
  };
}
