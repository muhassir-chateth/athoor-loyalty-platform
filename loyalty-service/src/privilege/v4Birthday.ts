/**
 * THE ATHOOR PRIVILEGE V4.0 — birthday reward (owner specification v4.0 §8, decision D-9).
 *
 * 15% off (£6.75) ONE eligible full-price single bottle (15% of the £45 singles),
 * plus complimentary standard UK delivery (v4BirthdayDelivery.ts, when
 * BIRTHDAY_DELIVERY_ENABLED=true), once a year, valid for 30 days from the
 * member's birthday (Europe/London). No points, no stacking, no bundles.
 *
 * Single-bottle enforcement without paid apps or Plus: a native Shopify basic
 * code with a FIXED amount applied once per order (appliesOnEachItem=false),
 * entitled only to the single-bottle variants, with a minimum of £45 eligible
 * spend. Verified on staging 2026-12-12: applies to one bottle, gives the
 * amount once however many bottles are in the bag, ignores bundles and refuses
 * to stack. (A "buy X get Y" code was rejected: Shopify needs the bought and
 * the discounted unit to be different items, so it never applies to one bottle.)
 * It combines with shipping discounts only, so it never stacks with ATHOOR15 or
 * a points reward. An order using it is a promotional order and earns no
 * purchase points (v4Order.ts) while counting towards the member's circle.
 *
 * Inactive unless BIRTHDAY_REWARD_ENABLED=true AND the V4 rule version is
 * active. Issuing a code sends nothing by itself.
 *
 * Exactly once per member per year, even across crashes and retries:
 *   - the code is DERIVED from (customer, year), so a retry reproduces the same code;
 *   - an existing Shopify code is ADOPTED instead of creating a second one;
 *   - the year is claimed in birthday_grants inside the same transaction, which
 *     commits only after the code, the customer's stored state and the tag succeed.
 * Notification (zero extra cost): after issuance the member receives the tag
 * `athoor-birthday-YYYY`. A Shopify Flow "Customer tags added" workflow can send ONE
 * Shopify Messaging marketing email to members subscribed to email marketing (Flow's
 * marketing-email action does not send to unsubscribed customers). Shopify fires the
 * trigger only when the tag is newly added, so a retry cannot send twice. The email
 * links to the member's account, where the code is shown. Every member also sees the
 * code in their account, whatever their marketing choice.
 * The portal's "Birthday note" choice (customer_communication_preferences.birthday_messages)
 * is honoured here: a member who switched it off still gets the reward but is never
 * tagged, so the email cannot be triggered.
 */
export const BIRTHDAY_TAG_PREFIX = "athoor-birthday-";
/** The code for a member's birthday year: BDAY-XXXX-XXXX, stable for (customer, year). */
export function birthdayCodeFor(customerId: string, year: number): string {
  const h = createHash("sha256").update(`athoor-birthday:${customerId}:${year}`).digest();
  let out = "";
  for (let i = 0; i < 8; i++) out += CODE_ALPHABET[h[i]! % CODE_ALPHABET.length];
  return `BDAY-${out.slice(0, 4)}-${out.slice(4)}`;
}
import type { Queryable } from "../ledger/repository.js";
import { createHash } from "node:crypto";
import { CODE_ALPHABET } from "../redemption/discountCodeFormat.js";
import { windowOpenDateFor } from "../profile/birthday.js";
import { singleBottleRules, type EligibleVariant } from "./v4Redemption.js";

/** Fixed amount off one bottle, in pence (15% of the £45 singles). */
export const BIRTHDAY_AMOUNT_PENCE = 675;
/** Minimum eligible (single-bottle) spend, in pence. */
export const BIRTHDAY_MIN_ELIGIBLE_PENCE = 4500;
export const BIRTHDAY_VALID_DAYS = 30;
export const BIRTHDAY_JOB = "v4BirthdayRewards" as const;
const DAY = 86_400_000;

export function birthdayRewardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BIRTHDAY_REWARD_ENABLED === "true";
}


export function buildBirthdayDiscountInput(i: { code: string; customerGid: string; variantGids: string[]; startsAt: Date; endsAt: Date }) {
  return {
    title: `Athoor Privilege birthday £6.75 ${i.code}`,
    code: i.code,
    startsAt: i.startsAt.toISOString(),
    endsAt: i.endsAt.toISOString(),
    usageLimit: 1,
    appliesOncePerCustomer: true,
    context: { customers: { add: [i.customerGid] } },
    combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: true },
    minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: (BIRTHDAY_MIN_ELIGIBLE_PENCE / 100).toFixed(2) } },
    customerGets: {
      value: { discountAmount: { amount: (BIRTHDAY_AMOUNT_PENCE / 100).toFixed(2), appliesOnEachItem: false } },
      items: { products: { productVariantsToAdd: i.variantGids } },
    },
  };
}
/** The Europe/London calendar date (YYYY-MM-DD) of an instant. */
export function londonDate(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
/** YYYY-MM-DD plus n calendar days. */
export function addDaysYmd(ymd: string, n: number): string {
  const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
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
  /** The id of an existing discount with this code, or null. */
  findBirthdayCode(code: string): Promise<string | null>;
  /** Adds the yearly notification tag (idempotent in Shopify). */
  tagBirthday(shopifyCustomerId: string, tag: string): Promise<void>;
  writeState(shopifyCustomerId: string, state: { code: string; starts_at: string; expires_at: string; last_valid_date: string; amount_pence: number; min_eligible_pence: number; delivery_included?: boolean; delivery_status?: "active"; free_delivery_status?: "active" }): Promise<void>;
  /**
   * Complimentary standard UK delivery (v4BirthdayDelivery.ts). Present only when
   * BIRTHDAY_DELIVERY_ENABLED=true. `ensure` runs before any code is issued, so a
   * member never receives a birthday code without its delivery.
   */
  delivery?: { ensure(): Promise<unknown>; addTag(shopifyCustomerId: string): Promise<void> };
}
export interface BirthdayDeps {
  transactor: { transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> };
  gateway: BirthdayGateway;
  now?: () => Date;
}

/** Issues this year's code to every member whose birthday window is open and who has none yet. */
export async function runBirthdayRewards(deps: BirthdayDeps, limit = 200): Promise<{ issued: number; checked: number; failed: number }> {
  const now = deps.now ? deps.now() : new Date();
  const year = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric" }).format(now));
  // Every member is checked, a page at a time in id order. A single unordered LIMIT
  // could return the same out-of-window members on every run and never reach a
  // member whose window is open. `birthday_messages` is the portal's "Birthday note"
  // choice; a missing preference row means the default (on).
  type Candidate = { id: string; shopify_customer_id: string; birth_month: number; birth_day: number; birthday_messages: boolean };
  const rows: Candidate[] = [];
  let after: string | null = null;
  for (;;) {
    const page: { rows: Candidate[] } = await deps.transactor.transaction((tx) => tx.query<Candidate>(
      `SELECT c.id, c.shopify_customer_id::text, b.birth_month, b.birth_day,
              coalesce(p.birthday_messages, true) AS birthday_messages
         FROM customer_birthdays b JOIN customers c ON c.id = b.customer_id
         LEFT JOIN customer_communication_preferences p ON p.customer_id = c.id
        WHERE NOT EXISTS (SELECT 1 FROM birthday_grants g WHERE g.customer_id = c.id AND g.grant_year = $1)
          AND ($3::uuid IS NULL OR c.id > $3::uuid)
        ORDER BY c.id
        LIMIT $2`, [year, limit, after]));
    rows.push(...page.rows);
    const last = page.rows[page.rows.length - 1]?.id ?? null;
    if (page.rows.length < limit || last === null || last === after) break;
    after = last;
  }
  const candidates = { rows };
  let variants: EligibleVariant[] | null = null;
  let issued = 0;
  let failed = 0;
  let deliveryReady = false;
  for (const c of candidates.rows) {
    for (const y of [year, year - 1]) {
      const startYmd = windowOpenDateFor({ month: c.birth_month, day: c.birth_day }, y);
      const start = londonMidnight(startYmd);
      // 30 calendar days in London time, ending at London midnight (correct across BST changes).
      const end = londonMidnight(addDaysYmd(startYmd, BIRTHDAY_VALID_DAYS));
      if (now < start || now >= end) continue;
      variants ??= await deps.gateway.eligibleVariants(singleBottleRules.map((r) => r.sku));
      if (variants.length === 0) return { issued, checked: candidates.rows.length, failed };
      if (deps.gateway.delivery && !deliveryReady) {
        try { await deps.gateway.delivery.ensure(); deliveryReady = true; } catch { return { issued, checked: candidates.rows.length, failed: failed + 1 }; }
      }
      // Claim the year inside a transaction; it commits only if Shopify issued the code.
      let done = false;
      try { done = await deps.transactor.transaction(async (tx) => {
        const claim = await tx.query(`INSERT INTO birthday_grants (customer_id, grant_year) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING 1`, [c.id, y]);
        if ((claim.rowCount ?? claim.rows.length) === 0) return false;
        const code = birthdayCodeFor(c.id, y);
        if (!(await deps.gateway.findBirthdayCode(code))) {
          await deps.gateway.createBirthdayCode(buildBirthdayDiscountInput({ code, customerGid: `gid://shopify/Customer/${c.shopify_customer_id}`, variantGids: variants!.map((v) => v.gid), startsAt: start, endsAt: end }));
        }
        const delivery = deps.gateway.delivery ? { delivery_included: true, delivery_status: "active" as const, free_delivery_status: "active" as const } : {};
        await deps.gateway.writeState(c.shopify_customer_id, { code, starts_at: start.toISOString(), expires_at: end.toISOString(), last_valid_date: londonDate(new Date(end.getTime() - 1)), amount_pence: BIRTHDAY_AMOUNT_PENCE, min_eligible_pence: BIRTHDAY_MIN_ELIGIBLE_PENCE, ...delivery });
        // Delivery first: the yearly tag below is what triggers the birthday email.
        if (deps.gateway.delivery) await deps.gateway.delivery.addTag(c.shopify_customer_id);
        // The yearly tag is the ONLY trigger for the birthday email. A member who has
        // switched off the portal's "Birthday note" keeps the reward in their account
        // but is not tagged, so the email cannot be sent. The year stays claimed, so a
        // later run never tags them late either.
        if (c.birthday_messages !== false) await deps.gateway.tagBirthday(c.shopify_customer_id, `${BIRTHDAY_TAG_PREFIX}${y}`);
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
      const r = await request(`mutation($d: DiscountCodeBasicInput!){ discountCodeBasicCreate(basicCodeDiscount:$d){ codeDiscountNode{ id } userErrors{ message } } }`, { d: input });
      const p = (r.data as { discountCodeBasicCreate?: { codeDiscountNode?: { id: string } | null; userErrors?: Array<{ message: string }> } })?.discountCodeBasicCreate;
      if (!p?.codeDiscountNode || (p.userErrors?.length ?? 0) > 0) throw new Error("discountCodeBasicCreate: " + (p?.userErrors ?? []).map((e) => e.message).join("; "));
      return p.codeDiscountNode.id;
    },
    async findBirthdayCode(code) {
      const r = await request(`query($c: String!){ codeDiscountNodeByCode(code: $c){ id } }`, { c: code });
      return (r.data as { codeDiscountNodeByCode?: { id: string } | null })?.codeDiscountNodeByCode?.id ?? null;
    },
    async tagBirthday(id, tag) {
      const r = await request(`mutation($id: ID!, $t: [String!]!){ tagsAdd(id: $id, tags: $t){ userErrors{ message } } }`, { id: `gid://shopify/Customer/${id}`, t: [tag] });
      const errs = (r.data as { tagsAdd?: { userErrors?: Array<{ message: string }> } })?.tagsAdd?.userErrors ?? [];
      if (errs.length) throw new Error("tagsAdd: " + errs.map((e) => e.message).join("; "));
    },
    async writeState(id, state) {
      const r = await request(`mutation($m:[MetafieldsSetInput!]!){ metafieldsSet(metafields:$m){ userErrors{ message } } }`,
        { m: [{ ownerId: `gid://shopify/Customer/${id}`, namespace: "loyalty", key: "birthday_reward", type: "json", value: JSON.stringify(state) }] });
      const errs = (r.data as { metafieldsSet?: { userErrors?: Array<{ message: string }> } })?.metafieldsSet?.userErrors ?? [];
      if (errs.length) throw new Error("metafieldsSet: " + errs.map((e) => e.message).join("; "));
    },
  };
}
