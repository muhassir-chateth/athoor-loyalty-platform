/**
 * One-off, owner-requested verification of the combined birthday offer
 * (15% off (£6.75) + complimentary standard UK delivery) on the LIVE store,
 * without placing an order or taking a payment.
 *
 * Runs only when BIRTHDAY_OFFER_VERIFY_CUSTOMER=<Shopify customer id> is set (the
 * owner's test account) and the customer carries the `athoor-test-account` tag.
 * It uses Shopify's own price calculation (`draftOrderCalculate`, which creates
 * nothing) and cleans up after itself:
 *   1. ensures the standing delivery segment + automatic discount exist;
 *   2. creates a TEMPORARY birthday-shaped code locked to the test account
 *      (same builder as the real reward, valid for 2 hours, deleted at the end);
 *   3. tags the test account for birthday delivery (removed at the end);
 *   4. calculates: (A) offer as a member sees it, (B) the code alone,
 *      (C) the code plus another promotion, (D) delivery after the tag is removed;
 *   5. logs one JSON line `birthdayOfferVerification` with every figure.
 * No loyalty data (ledger, balances, grants) is read or written.
 */
import { randomBytes } from "node:crypto";
import { buildBirthdayDiscountInput } from "./v4Birthday.js";
import { BIRTHDAY_DELIVERY_TITLE, type BirthdayDeliveryGateway } from "./v4BirthdayDelivery.js";

type Requester = (query: string, variables: Record<string, unknown>) => Promise<{ data?: unknown; errors?: unknown }>;
const TEST_TAG = "athoor-test-account";
const ADDRESS = { firstName: "Verification", lastName: "Only", address1: "1 Test Street", city: "London", zip: "SW1A 1AA", countryCode: "GB" };
const CALC = `mutation($i: DraftOrderInput!) { draftOrderCalculate(input: $i) { calculatedDraftOrder {
  discountCodes lineItemsSubtotalPrice { shopMoney { amount } } subtotalPriceSet { shopMoney { amount } }
  totalShippingPriceSet { shopMoney { amount } } totalDiscountsSet { shopMoney { amount } } totalPriceSet { shopMoney { amount } }
  totalLineItemsPriceSet { shopMoney { amount } }
  shippingLine { title originalPriceSet { shopMoney { amount } } discountedPriceSet { shopMoney { amount } } }
  availableShippingRates { handle title price { amount } }
  platformDiscounts { summary discountClass totalAmount { amount } }
  warnings { message }
} userErrors { message } } }`;

interface Calc {
  discountCodes: string[]; lineItemsSubtotalPrice: M; subtotalPriceSet: M; totalShippingPriceSet: M; totalDiscountsSet: M; totalPriceSet: M; totalLineItemsPriceSet: M;
  shippingLine: { title: string; originalPriceSet: M; discountedPriceSet: M } | null;
  availableShippingRates: Array<{ handle: string; title: string; price: { amount: string } }>;
  platformDiscounts: Array<{ summary: string; discountClass: string; totalAmount: { amount: string } }>;
  warnings: Array<{ message: string }>;
}
interface M { shopMoney: { amount: string } }
const amt = (m: M | undefined) => Number(m?.shopMoney.amount ?? NaN).toFixed(2);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function verifyBirthdayOffer(deps: {
  request: Requester;
  delivery: BirthdayDeliveryGateway;
  eligibleVariantGids: string[];
  shopifyCustomerId: string;
  maxShippingGbp: string;
  log: (line: Record<string, unknown>) => void;
}): Promise<void> {
  const { request, delivery, shopifyCustomerId: cid } = deps;
  const out: Record<string, unknown> = { birthdayOfferVerification: true, customer: cid };
  const gql = async (q: string, v: Record<string, unknown>) => {
    const r = await request(q, v);
    if (r.errors) throw new Error(JSON.stringify(r.errors).slice(0, 400));
    return r.data as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const cust = await gql(`query($id: ID!) { customer(id: $id) { tags } }`, { id: `gid://shopify/Customer/${cid}` });
  if (!cust.customer || !(cust.customer.tags as string[]).includes(TEST_TAG)) {
    deps.log({ ...out, ok: false, error: `customer is not tagged ${TEST_TAG}; nothing was done` });
    return;
  }
  const variant = deps.eligibleVariantGids[0];
  if (!variant) { deps.log({ ...out, ok: false, error: "no eligible single-bottle variant" }); return; }
  let codeId: string | null = null;
  let tagged = false;
  const code = `BDAY-QA-${randomBytes(4).toString("hex").toUpperCase()}`;
  const calc = async (input: Record<string, unknown>): Promise<Calc> => {
    const d = await gql(CALC, { i: { customerId: `gid://shopify/Customer/${cid}`, shippingAddress: ADDRESS, lineItems: [{ variantId: variant, quantity: 1 }], ...input } });
    const p = d.draftOrderCalculate;
    if (!p?.calculatedDraftOrder) throw new Error("draftOrderCalculate: " + JSON.stringify(p?.userErrors ?? []));
    return p.calculatedDraftOrder as Calc;
  };
  const summary = (c: Calc) => ({
    bottle: amt(c.totalLineItemsPriceSet), subtotalAfterDiscounts: amt(c.subtotalPriceSet), delivery: amt(c.totalShippingPriceSet),
    deliveryBeforeDiscount: c.shippingLine ? amt(c.shippingLine.originalPriceSet) : null, total: amt(c.totalPriceSet),
    codes: c.discountCodes, discounts: c.platformDiscounts.map((p) => `${p.discountClass}:${p.summary}:${Number(p.totalAmount.amount).toFixed(2)}`),
    warnings: c.warnings.map((w) => w.message),
  });
  try {
    await delivery.ensure();
    const now = new Date();
    const created = await gql(`mutation($d: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $d) { codeDiscountNode { id } userErrors { message } } }`, {
      d: { ...buildBirthdayDiscountInput({ code, customerGid: `gid://shopify/Customer/${cid}`, variantGids: deps.eligibleVariantGids, startsAt: new Date(now.getTime() - 60_000), endsAt: new Date(now.getTime() + 2 * 3_600_000) }), title: `QA verification (temporary) ${code}` },
    });
    codeId = created.discountCodeBasicCreate?.codeDiscountNode?.id ?? null;
    if (!codeId) throw new Error("temporary code: " + JSON.stringify(created.discountCodeBasicCreate?.userErrors ?? []));
    await delivery.addTag(cid);
    tagged = true;
    // Standard UK rate for one £45 bottle (under the £60 complimentary threshold).
    const rates = (await calc({ discountCodes: [code] })).availableShippingRates;
    const standard = rates.find((r) => Number(r.price.amount).toFixed(2) === deps.maxShippingGbp) ?? rates.find((r) => /standard/i.test(r.title));
    out.rates = rates.map((r) => `${r.title} ${Number(r.price.amount).toFixed(2)}`);
    if (!standard) throw new Error("no standard UK rate offered");
    const ship = { shippingLine: { shippingRateHandle: standard.handle } };
    // (A) the member's birthday basket; the segment can take a few minutes to include the tag.
    let a: Calc | null = null;
    for (let i = 0; i < 12; i++) {
      a = await calc({ discountCodes: [code], acceptAutomaticDiscounts: true, ...ship });
      if (amt(a.totalShippingPriceSet) === "0.00") break;
      await sleep(30_000);
    }
    out.A_birthday_offer = summary(a!);
    // (B) the code alone (no automatic discounts): proves the £6.75 half on its own.
    out.B_code_only = summary(await calc({ discountCodes: [code], acceptAutomaticDiscounts: false, ...ship }));
    // (C) attempt to stack another promotion with the birthday offer.
    out.C_with_WELCOME675 = summary(await calc({ discountCodes: [code, "WELCOME675"], acceptAutomaticDiscounts: true, ...ship }));
    // (D) once the tag is removed, delivery is charged again.
    await delivery.removeTag(cid);
    tagged = false;
    let dCalc: Calc | null = null;
    for (let i = 0; i < 12; i++) {
      dCalc = await calc({ discountCodes: [code], acceptAutomaticDiscounts: true, ...ship });
      if (amt(dCalc.totalShippingPriceSet) !== "0.00") break;
      await sleep(30_000);
    }
    out.D_after_release = summary(dCalc!);
    const A = out.A_birthday_offer as ReturnType<typeof summary>;
    const B = out.B_code_only as ReturnType<typeof summary>;
    const C = out.C_with_WELCOME675 as ReturnType<typeof summary>;
    const D = out.D_after_release as ReturnType<typeof summary>;
    out.checks = {
      A_total_is_38_25: A.total === "38.25",
      A_delivery_free: A.delivery === "0.00" && A.discounts.some((d) => d.includes(BIRTHDAY_DELIVERY_TITLE) || /shipping/i.test(d)),
      A_one_code_only: A.codes.length === 1 && A.codes[0] === code,
      B_code_alone_41_24: B.total === (45 - 6.75 + Number(deps.maxShippingGbp)).toFixed(2),
      C_no_stacking: C.total === "38.25" && C.codes.length === 1,
      D_released_charges_delivery: D.delivery === deps.maxShippingGbp,
    };
    out.ok = Object.values(out.checks as Record<string, boolean>).every(Boolean);
  } catch (e) {
    out.ok = false;
    out.error = e instanceof Error ? e.message : String(e);
  } finally {
    if (tagged) await delivery.removeTag(cid).catch(() => { out.cleanupTag = "FAILED"; });
    if (codeId) {
      const d = await request(`mutation($id: ID!) { discountCodeDelete(id: $id) { deletedCodeDiscountId userErrors { message } } }`, { id: codeId }).catch(() => null);
      out.cleanupCode = (d?.data as { discountCodeDelete?: { deletedCodeDiscountId?: string } } | undefined)?.discountCodeDelete?.deletedCodeDiscountId ? "deleted" : "FAILED";
    }
    deps.log(out);
  }
}
