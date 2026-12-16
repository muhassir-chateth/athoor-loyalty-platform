/**
 * Owner-approved, controlled verification of the combined birthday offer
 * (15% off (£6.75) + complimentary standard UK delivery) on the LIVE store,
 * using the designated test account only. No order is placed, no payment taken.
 *
 * Runs only when BIRTHDAY_OFFER_VERIFY_CUSTOMER=<Shopify customer id> and that
 * customer carries the `athoor-test-account` tag. It uses Shopify's own price
 * calculation (`draftOrderCalculate`, which creates nothing):
 *   1. ensures the standing delivery segment + automatic discount (each step's
 *      exact Shopify error is captured);
 *   2. creates TEMPORARY codes locked to the test account (2-hour validity):
 *      a birthday-shaped code, an earlier-programme reward shape (amount off the
 *      order) and a V4 points-reward shape (amount off single bottles);
 *   3. tags the test account for birthday delivery and calculates every case;
 *   4. cleans up: temporary codes deleted, tag removed; with
 *      BIRTHDAY_OFFER_VERIFY_CLEANUP=all, the standing discount and segment too.
 * The result is logged and, because the log allowlist drops these fields by
 * design, also stored on the TEST account only (`loyalty.qa_birthday_offer_check`),
 * which the owner-side tooling reads and then deletes.
 * No loyalty data (ledger, balances, grants) is read or written.
 */
import { randomBytes } from "node:crypto";
import { buildBirthdayDiscountInput } from "./v4Birthday.js";
import { BIRTHDAY_DELIVERY_SEGMENT_NAME, BIRTHDAY_DELIVERY_TITLE, type BirthdayDeliveryGateway } from "./v4BirthdayDelivery.js";
import { buildV4DiscountInput } from "./v4Redemption.js";

type Requester = (query: string, variables: Record<string, unknown>) => Promise<{ data?: unknown; errors?: unknown }>;
const TEST_TAG = "athoor-test-account";
export const VERIFY_RESULT_KEY = "qa_birthday_offer_check";
const ADDRESS = { firstName: "Verification", lastName: "Only", address1: "1 Test Street", city: "London", zip: "SW1A 1AA", countryCode: "GB" };
const CALC = `mutation($i: DraftOrderInput!) { draftOrderCalculate(input: $i) { calculatedDraftOrder {
  discountCodes subtotalPriceSet { shopMoney { amount } } totalLineItemsPriceSet { shopMoney { amount } }
  totalShippingPriceSet { shopMoney { amount } } totalPriceSet { shopMoney { amount } }
  shippingLine { title originalPriceSet { shopMoney { amount } } }
  availableShippingRates { handle title price { amount } }
  platformDiscounts { summary discountClass totalAmount { amount } }
  warnings { message }
} userErrors { message } } }`;

interface M { shopMoney: { amount: string } }
interface Calc {
  discountCodes: string[]; subtotalPriceSet: M; totalLineItemsPriceSet: M; totalShippingPriceSet: M; totalPriceSet: M;
  shippingLine: { title: string; originalPriceSet: M } | null;
  availableShippingRates: Array<{ handle: string; title: string; price: { amount: string } }>;
  platformDiscounts: Array<{ summary: string; discountClass: string; totalAmount: { amount: string } }>;
  warnings: Array<{ message: string }>;
}
const amt = (m: M | undefined) => Number(m?.shopMoney.amount ?? NaN).toFixed(2);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function verifyBirthdayOffer(deps: {
  request: Requester;
  delivery: BirthdayDeliveryGateway;
  eligibleVariantGids: string[];
  shopifyCustomerId: string;
  maxShippingGbp: string;
  cleanupAll?: boolean;
  log: (line: Record<string, unknown>) => void;
}): Promise<void> {
  const { request, delivery, shopifyCustomerId: cid } = deps;
  const customerGid = `gid://shopify/Customer/${cid}`;
  const out: Record<string, unknown> = { birthdayOfferVerification: true, customer: cid, at: new Date().toISOString() };
  let step = "start";
  const raw = async (q: string, v: Record<string, unknown>) => {
    const r = await request(q, v);
    if (r.errors) throw new Error(`[${step}] ${JSON.stringify(r.errors).slice(0, 600)}`);
    return (r.data ?? {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const cust = await raw(`query($id: ID!) { customer(id: $id) { tags } }`, { id: customerGid });
  if (!cust.customer || !(cust.customer.tags as string[]).includes(TEST_TAG)) {
    deps.log({ ...out, ok: false, error: `customer is not tagged ${TEST_TAG}; nothing was done` });
    return; // never touches a customer that is not the tagged test account
  }
  const save = async () => {
    await request(`mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { message } } }`, {
      m: [{ ownerId: customerGid, namespace: "loyalty", key: VERIFY_RESULT_KEY, type: "json", value: JSON.stringify(out) }],
    }).catch(() => undefined);
  };
  const tempCodes: string[] = [];
  let tagged = false;
  let variant = deps.eligibleVariantGids[0];
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const bday = `BDAY-QA-${suffix}`, legacy = `QA-LEGACY-${suffix}`, v4reward = `QA-V4RW-${suffix}`;
  const now = new Date();
  const createCode = async (d: Record<string, unknown>) => {
    const c = await raw(`mutation($d: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $d) { codeDiscountNode { id } userErrors { field message code } } }`, { d });
    const p = c.discountCodeBasicCreate;
    if (!p?.codeDiscountNode?.id) throw new Error(`[${step}] ${JSON.stringify(p?.userErrors ?? [])}`);
    tempCodes.push(p.codeDiscountNode.id);
  };
  const calc = async (input: Record<string, unknown>): Promise<Calc> => {
    const d = await raw(CALC, { i: { customerId: customerGid, shippingAddress: ADDRESS, lineItems: [{ variantId: variant, quantity: 1 }], ...input } });
    const p = d.draftOrderCalculate;
    if (!p?.calculatedDraftOrder) throw new Error(`[${step}] ${JSON.stringify(p?.userErrors ?? [])}`);
    return p.calculatedDraftOrder as Calc;
  };
  const summary = (c: Calc) => ({
    bottle: amt(c.totalLineItemsPriceSet), subtotalAfterDiscounts: amt(c.subtotalPriceSet), delivery: amt(c.totalShippingPriceSet),
    deliveryRate: c.shippingLine ? `${c.shippingLine.title} ${amt(c.shippingLine.originalPriceSet)}` : null, total: amt(c.totalPriceSet),
    deliveryPaid: (Number(c.totalPriceSet.shopMoney.amount) - Number(c.subtotalPriceSet.shopMoney.amount)).toFixed(2),
    codes: c.discountCodes, discounts: c.platformDiscounts.map((p) => `${p.discountClass}:${p.summary}:${Number(p.totalAmount.amount).toFixed(2)}`),
    warnings: c.warnings.map((w) => w.message),
  });
  try {
    if (!variant) throw new Error("no eligible single-bottle variant");
    step = "choose a £45 eligible bottle";
    const pv = await raw(`query($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id sku price } } }`, { ids: deps.eligibleVariantGids });
    const priced = ((pv.nodes ?? []) as Array<{ id: string; sku: string; price: string } | null>).filter(Boolean) as Array<{ id: string; sku: string; price: string }>;
    const at45 = priced.find((v) => Number(v.price).toFixed(2) === "45.00");
    if (!at45) throw new Error("no eligible bottle priced £45.00: " + priced.map((v) => `${v.sku} ${v.price}`).join(", "));
    variant = at45.id;
    out.bottle = `${at45.sku} £${Number(at45.price).toFixed(2)}`;
    step = "ensure delivery segment and automatic discount";
    out.standing = await delivery.ensure();
    step = "create temporary codes";
    const window = { startsAt: new Date(now.getTime() - 60_000), endsAt: new Date(now.getTime() + 2 * 3_600_000) };
    await createCode({ ...buildBirthdayDiscountInput({ code: bday, customerGid, variantGids: deps.eligibleVariantGids, ...window }), title: `QA verification (temporary) ${bday}` });
    // Earlier-programme reward shape (shopify/adminClient.ts): amount off the whole order, combines with shipping.
    await createCode({ title: `QA verification (temporary) ${legacy}`, code: legacy, startsAt: window.startsAt.toISOString(), endsAt: window.endsAt.toISOString(), usageLimit: 1, appliesOncePerCustomer: true,
      context: { customers: { add: [customerGid] } }, combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: true },
      customerGets: { value: { discountAmount: { amount: "5.00", appliesOnEachItem: false } }, items: { all: true } } });
    // V4 points-reward shape (v4Redemption.ts): amount off single bottles, combines with shipping.
    await createCode({ ...buildV4DiscountInput({ code: v4reward, customerGid, amountGbp: "5.00", minimumGbp: "45.00", variantGids: deps.eligibleVariantGids, title: `QA verification (temporary) ${v4reward}` }), endsAt: window.endsAt.toISOString() });
    step = "find standard UK rate";
    const rates = (await calc({ discountCodes: [bday] })).availableShippingRates;
    out.rates = rates.map((r) => `${r.title} ${Number(r.price.amount).toFixed(2)}`);
    const standard = rates.find((r) => Number(r.price.amount).toFixed(2) === deps.maxShippingGbp) ?? rates.find((r) => /standard/i.test(r.title));
    if (!standard) throw new Error("no standard UK rate offered");
    const ship = { shippingLine: { shippingRateHandle: standard.handle }, acceptAutomaticDiscounts: true };
    step = "tag test account";
    await delivery.addTag(cid);
    tagged = true;
    step = "A birthday offer";
    let a: Calc | null = null;
    for (let i = 0; i < 16; i++) { // the segment can take a few minutes to include a new tag
      a = await calc({ discountCodes: [bday], ...ship });
      if (amt(a.totalPriceSet) === amt(a.subtotalPriceSet)) break;
      await sleep(30_000);
    }
    out.A_birthday_offer = summary(a!);
    step = "B code only"; out.B_code_only_no_automatic = summary(await calc({ discountCodes: [bday], ...ship, acceptAutomaticDiscounts: false }));
    step = "C with WELCOME675"; out.C_birthday_plus_WELCOME675 = summary(await calc({ discountCodes: [bday, "WELCOME675"], ...ship }));
    step = "C2 with ATHOOR15"; out.C2_birthday_plus_ATHOOR15 = summary(await calc({ discountCodes: [bday, "ATHOOR15"], ...ship }));
    step = "E no code"; out.E_tagged_no_code = summary(await calc({ discountCodes: [], ...ship }));
    step = "F legacy reward"; out.F_tagged_earlier_reward_code = summary(await calc({ discountCodes: [legacy], ...ship }));
    step = "G v4 reward"; out.G_tagged_v4_reward_code = summary(await calc({ discountCodes: [v4reward], ...ship }));
    step = "H birthday plus v4 reward"; out.H_birthday_plus_v4_reward = summary(await calc({ discountCodes: [bday, v4reward], ...ship }));
    step = "remove tag";
    await delivery.removeTag(cid);
    tagged = false;
    step = "D after release";
    let d: Calc | null = null;
    for (let i = 0; i < 16; i++) {
      d = await calc({ discountCodes: [bday], ...ship });
      if (amt(d.totalPriceSet) !== amt(d.subtotalPriceSet)) break;
      await sleep(30_000);
    }
    out.D_after_release = summary(d!);
    const g = (k: string) => out[k] as ReturnType<typeof summary>;
    const hasDelivery = (s: ReturnType<typeof summary>) => s.deliveryPaid === "0.00";
    out.checks = {
      A_total_38_25: g("A_birthday_offer").total === "38.25",
      A_delivery_free: hasDelivery(g("A_birthday_offer")),
      B_code_alone: g("B_code_only_no_automatic").total === (45 - 6.75 + Number(deps.maxShippingGbp)).toFixed(2),
      C_no_stack_WELCOME675: g("C_birthday_plus_WELCOME675").codes.length === 1 && Number(g("C_birthday_plus_WELCOME675").total) >= 38.25,
      C2_no_stack_ATHOOR15: g("C2_birthday_plus_ATHOOR15").codes.length === 1 && Number(g("C2_birthday_plus_ATHOOR15").total) >= 38.25,
      H_no_stack_v4_reward: g("H_birthday_plus_v4_reward").codes.length === 1 && Number(g("H_birthday_plus_v4_reward").total) >= 38.25,
      D_released_charges_delivery: g("D_after_release").deliveryPaid === deps.maxShippingGbp,
    };
    out.loopholes = {
      E_delivery_without_birthday_code: hasDelivery(g("E_tagged_no_code")),
      F_delivery_with_earlier_reward_code: hasDelivery(g("F_tagged_earlier_reward_code")),
      G_delivery_with_v4_reward_code: hasDelivery(g("G_tagged_v4_reward_code")),
    };
    out.ok = Object.values(out.checks as Record<string, boolean>).every(Boolean);
  } catch (e) {
    out.ok = false;
    out.failedStep = step;
    out.error = e instanceof Error ? e.message : String(e);
  } finally {
    const cleanup: Record<string, string> = {};
    if (tagged) await delivery.removeTag(cid).then(() => { cleanup.tag = "removed"; }, () => { cleanup.tag = "FAILED"; });
    for (const id of tempCodes) {
      const r = await request(`mutation($id: ID!) { discountCodeDelete(id: $id) { deletedCodeDiscountId } }`, { id }).catch(() => null);
      cleanup[id.split("/").pop()!] = (r?.data as { discountCodeDelete?: { deletedCodeDiscountId?: string } } | undefined)?.discountCodeDelete?.deletedCodeDiscountId ? "deleted" : "FAILED";
    }
    if (deps.cleanupAll) cleanup.standing = await removeStanding(request).catch((e) => `FAILED ${String(e).slice(0, 200)}`);
    out.cleanup = cleanup;
    deps.log(out);
    await save();
  }
}

/** Deletes the standing birthday delivery discount and segment (verification cleanup). */
async function removeStanding(request: Requester): Promise<string> {
  const notes: string[] = [];
  const ds = await request(`{ automaticDiscountNodes(first: 250) { nodes { id automaticDiscount { __typename ... on DiscountAutomaticFreeShipping { title } } } } }`, {});
  const nodes = ((ds.data as { automaticDiscountNodes?: { nodes?: Array<{ id: string; automaticDiscount: { title?: string } }> } })?.automaticDiscountNodes?.nodes ?? [])
    .filter((n) => n.automaticDiscount.title === BIRTHDAY_DELIVERY_TITLE);
  for (const n of nodes) {
    const r = await request(`mutation($id: ID!) { discountAutomaticDelete(id: $id) { deletedAutomaticDiscountId } }`, { id: n.id });
    notes.push(`discount ${(r.data as { discountAutomaticDelete?: { deletedAutomaticDiscountId?: string } })?.discountAutomaticDelete?.deletedAutomaticDiscountId ? "deleted" : "FAILED"}`);
  }
  const ss = await request(`{ segments(first: 250) { nodes { id name } } }`, {});
  for (const s of ((ss.data as { segments?: { nodes?: Array<{ id: string; name: string }> } })?.segments?.nodes ?? []).filter((x) => x.name === BIRTHDAY_DELIVERY_SEGMENT_NAME)) {
    const r = await request(`mutation($id: ID!) { segmentDelete(id: $id) { deletedSegmentId } }`, { id: s.id });
    notes.push(`segment ${(r.data as { segmentDelete?: { deletedSegmentId?: string } })?.segmentDelete?.deletedSegmentId ? "deleted" : "FAILED"}`);
  }
  return notes.join(", ") || "nothing to remove";
}
