import type { MarkdownGateway } from "../redemption/guardedMarkdown.js";
import { randomUUID } from "node:crypto";
import { manualRewardDraftTag } from "../redemption/manualReservations.js";
import { RewardCheckoutError, type CheckoutDraft, type CheckoutItem, type RewardCheckoutGateway } from "../redemption/rewardCheckout.js";
import { ShopifyGraphqlTransport, type FetchLike } from "./graphqlClient.js";

const TITLE = "Athoor Rewards";
const BUNDLES = new Set(["54335785992531", "54335786025299", "54336193823059", "54336193855827",
  "54336177537363", "54336177570131", "53326393966931"]);
const MONEY = "{ presentmentMoney { amount currencyCode } }";
const LINE_FIELDS = `
  quantity originalUnitPriceSet ${MONEY} originalTotalSet ${MONEY} totalDiscountSet ${MONEY}
  appliedDiscount { title }
  variant { id price compareAtPrice requiresComponents availableForSale product { status isGiftCard } }
`;
const DRAFT_FIELDS = `
  id invoiceUrl tags status customer { id } order { displayFinancialStatus }
  allVariantPricesOverridden allowDiscountCodesInCheckout acceptAutomaticDiscounts
  discountCodes appliedDiscount { title } totalDiscountsSet ${MONEY}
  lineItems(first: 100) { pageInfo { hasNextPage } nodes { ${LINE_FIELDS} } }
`;

type MoneyBag = { presentmentMoney: { amount: string; currencyCode: string } };
type Line = {
  quantity: number; originalUnitPriceSet: MoneyBag; originalTotalSet: MoneyBag; totalDiscountSet: MoneyBag;
  appliedDiscount: { title: string } | null;
  variant: {
    id: string; price: string; compareAtPrice: string | null; requiresComponents: boolean;
    availableForSale: boolean; product: { status: string; isGiftCard: boolean };
  } | null;
};
type Draft = {
  id: string; invoiceUrl: string; tags: string[]; status: string; customer: { id: string } | null;
  order: { displayFinancialStatus: string } | null; allVariantPricesOverridden: boolean;
  allowDiscountCodesInCheckout: boolean; acceptAutomaticDiscounts: boolean | null; discountCodes: string[];
  appliedDiscount: { title: string } | null; totalDiscountsSet: MoneyBag;
  lineItems: { nodes: Line[]; pageInfo: { hasNextPage: boolean } };
};

function pence(bag: MoneyBag): number {
  const { amount, currencyCode } = bag.presentmentMoney;
  if (currencyCode !== "GBP" || !/^\d+(\.\d{1,2})?$/.test(amount)) throw new RewardCheckoutError("checkout_unavailable");
  const value = Math.round(Number(amount) * 100);
  if (!Number.isSafeInteger(value)) throw new RewardCheckoutError("checkout_unavailable");
  return value;
}
function money(p: number) {
  return { amount: (p / 100).toFixed(2), currencyCode: "GBP" };
}
function fullPrice(line: Line): boolean {
  const variant = line.variant;
  return !!variant && !BUNDLES.has(variant.id.split("/").at(-1) ?? "")
    && (variant.compareAtPrice === null || Number(variant.compareAtPrice) <= Number(variant.price));
}

export function shopifyRewardCheckoutGateway(shop: string, token: string, storefrontDomain?: string): RewardCheckoutGateway & MarkdownGateway {
  const fetchWithTimeout: FetchLike = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(5000) });
  const client = new ShopifyGraphqlTransport(shop, token, fetchWithTimeout);
  const customerGid = (id: string) => `gid://shopify/Customer/${id}`;
  const readRaw = async (id: string) => (await client.request<{ draftOrder: Draft | null }>(
    `query ($id: ID!) { draftOrder(id: $id) { ${DRAFT_FIELDS} } }`, { id },
  )).draftOrder;
  function convert(draft: Draft): CheckoutDraft {
    const url = new URL(draft.invoiceUrl);
    // Shopify issues invoice links on the primary (custom) domain when one is set.
    const allowedHost = url.hostname === shop || url.hostname === "checkout.shopify.com"
      || (storefrontDomain !== undefined && storefrontDomain !== "" && url.hostname === storefrontDomain);
    if (url.protocol !== "https:" || !allowedHost || url.username || url.password || draft.lineItems.pageInfo.hasNextPage) {
      throw new RewardCheckoutError("checkout_unavailable", `invoice url rejected (host ${url.hostname})`);
    }
    const lines = draft.lineItems.nodes.map(line => ({
      fullPrice: fullPrice(line),
      subtotalPence: pence(line.originalTotalSet),
      rewardDiscountPence: line.appliedDiscount?.title === TITLE ? pence(line.totalDiscountSet) : 0,
    }));
    return {
      id: draft.id, url: url.href, verified: {
        shopifyCustomerId: draft.customer?.id.split("/").at(-1) ?? "", tags: draft.tags, currency: "GBP",
        open: draft.status === "OPEN" && !draft.order, pricesLocked: draft.allVariantPricesOverridden,
        allowsCodes: draft.allowDiscountCodesInCheckout || draft.discountCodes.length > 0,
        acceptsAutomaticDiscounts: draft.acceptAutomaticDiscounts !== false,
        otherDiscountPence: draft.appliedDiscount ? -1
          : pence(draft.totalDiscountsSet) - lines.reduce((total, line) => total + line.rewardDiscountPence, 0),
        lines,
      },
    };
  }

  async function remove(id: string): Promise<void> {
    const { draftOrderDelete: result } = await client.request<{
      draftOrderDelete: { deletedId: string | null; userErrors: unknown[] };
    }>("mutation ($id: ID!) { draftOrderDelete(input: {id: $id}) { deletedId userErrors { message } } }", { id });
    if (result.deletedId !== id || result.userErrors.length) throw new RewardCheckoutError("checkout_unavailable");
  }

  return {
    async readVariant(id) {
      const { productVariant: entry } = await client.request<{
        productVariant: { id: string; price: string; compareAtPrice: string | null; product: { id: string } } | null;
      }>("query ($id: ID!) { productVariant(id: $id) { id price compareAtPrice product { id } } }", { id });
      if (!entry) throw new RewardCheckoutError("checkout_unavailable");
      return { id: entry.id, price: entry.price, compareAtPrice: entry.compareAtPrice, productId: entry.product.id };
    },
    async inspectDraft(id) {
      const { draftOrder } = await client.request<{
        draftOrder: {
          status: string; tags: string[]; customer: { id: string } | null; order: { displayFinancialStatus: string } | null;
          lineItems: { pageInfo: { hasNextPage: boolean }; nodes: Array<{ variant: { id: string } | null }> };
        } | null;
      }>(`query ($id: ID!) { draftOrder(id: $id) {
        status tags customer { id } order { displayFinancialStatus }
        lineItems(first: 100) { pageInfo { hasNextPage } nodes { variant { id } } }
      } }`, { id });
      if (!draftOrder) return null;
      if (draftOrder.lineItems.pageInfo.hasNextPage ||
          !["OPEN", "INVOICE_SENT", "COMPLETED"].includes(draftOrder.status)) {
        throw new RewardCheckoutError("checkout_unavailable");
      }
      return {
        state: draftOrder.order?.displayFinancialStatus === "PAID" ? "complete"
          : draftOrder.status === "COMPLETED" || draftOrder.order ? "uncertain" : "payable",
        customer: draftOrder.customer?.id.split("/").at(-1) ?? "",
        tagged: draftOrder.tags.includes(manualRewardDraftTag(id)),
        variantIds: draftOrder.lineItems.nodes.flatMap(line => line.variant ? [line.variant.id] : []),
      };
    },
    async setMarkdown(id, productId, price, compareAtPrice) {
      const { productVariantsBulkUpdate } = await client.request<{
        productVariantsBulkUpdate: { productVariants: Array<{ id: string }> | null; userErrors: unknown[] };
      }>(`mutation ($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
        productVariantsBulkUpdate(productId: $productId, variants: $variants) {
          productVariants { id } userErrors { message }
        }
      }`, { productId, variants: [{ id, price, compareAtPrice }] });
      if (productVariantsBulkUpdate.userErrors.length || productVariantsBulkUpdate.productVariants?.[0]?.id !== id) {
        throw new RewardCheckoutError("checkout_unavailable");
      }
    },
    async create(customer, items, amountPence) {
      const base = {
        purchasingEntity: { customerId: customerGid(customer) }, useCustomerDefaultAddress: true,
        presentmentCurrencyCode: "GBP", allowDiscountCodesInCheckout: false, acceptAutomaticDiscounts: false, discountCodes: [],
      };
      const { draftOrderCalculate: quote } = await client.request<{
        draftOrderCalculate: { calculatedDraftOrder: { lineItems: Line[] } | null; userErrors: unknown[] };
      }>(`mutation ($input: DraftOrderInput!) { draftOrderCalculate(input: $input) {
        calculatedDraftOrder { lineItems { ${LINE_FIELDS} } } userErrors { message }
      } }`, { input: { ...base, lineItems: items } });
      const quoted = quote.calculatedDraftOrder?.lineItems;
      if (quote.userErrors.length || !quoted || quoted.length !== items.length) throw new RewardCheckoutError("checkout_unavailable", `draft quote errors ${JSON.stringify(quote.userErrors).slice(0, 160)} lines ${quoted?.length}/${items.length}`);

      let remaining = amountPence;
      const lineItems: Array<Record<string, unknown>> = [];
      for (const item of items) {
        const line = quoted.find(entry => entry.variant?.id === item.variantId);
        const variant = line?.variant;
        if (!line || !variant?.availableForSale || variant.requiresComponents || variant.product.isGiftCard ||
            variant.product.status !== "ACTIVE" || line.quantity !== item.quantity) {
          throw new RewardCheckoutError("checkout_unavailable", "line not purchasable");
        }
        const price = pence(line.originalUnitPriceSet);
        const push = (quantity: number, discount = 0) => {
          if (!quantity) return;
          lineItems.push({
            variantId: item.variantId, quantity, uuid: randomUUID(), priceOverride: money(price),
            ...(discount ? { appliedDiscount: { title: TITLE, valueType: "FIXED_AMOUNT", value: discount / 100, amountWithCurrency: money(discount) } } : {}),
          });
        };
        if (price > 0 && fullPrice(line) && remaining > 0) {
          const part = Math.min(remaining, price * item.quantity);
          // Shopify fixed line discounts are per unit. Split off at most one
          // unit so distributing indivisible pence stays exact.
          const perUnit = Math.floor(part / item.quantity);
          const extra = part % item.quantity;
          push(item.quantity - extra, perUnit);
          push(extra, perUnit + 1);
          remaining -= part;
        } else {
          push(item.quantity);
        }
      }
      if (remaining) throw new RewardCheckoutError("no_eligible_items");

      const { draftOrderCreate: result } = await client.request<{
        draftOrderCreate: { draftOrder: { id: string } | null; userErrors: unknown[] };
      }>("mutation ($input: DraftOrderInput!) { draftOrderCreate(input: $input) { draftOrder { id } userErrors { message } } }",
        { input: { ...base, lineItems } });
      const id = result.draftOrder?.id;
      if (!id || result.userErrors.length) throw new RewardCheckoutError("checkout_unavailable", `draft creation errors ${JSON.stringify(result.userErrors).slice(0, 160)}`);
      try {
        const { draftOrderUpdate: updated } = await client.request<{
          draftOrderUpdate: { draftOrder: Draft | null; userErrors: unknown[] };
        }>(`mutation ($id: ID!, $input: DraftOrderInput!) {
          draftOrderUpdate(id: $id, input: $input) { draftOrder { ${DRAFT_FIELDS} } userErrors { message } }
        }`, { id, input: { presentmentCurrencyCode: "GBP", tags: [manualRewardDraftTag(id)] } });
        if (!updated.draftOrder || updated.userErrors.length) throw new RewardCheckoutError("checkout_unavailable", `draft tagging errors ${JSON.stringify(updated.userErrors).slice(0, 160)}`);
        return convert(updated.draftOrder);
      } catch (error) {
        await remove(id).catch(() => undefined);
        throw error;
      }
    },
    async read(id) {
      const draft = await readRaw(id);
      return draft ? convert(draft) : null;
    },
    remove,
    async outcome(id, customer) {
      const draft = await readRaw(id);
      if (!draft || draft.customer?.id !== customerGid(customer)) return "unknown";
      if (draft.order?.displayFinancialStatus === "PAID") return "paid";
      return draft.status === "OPEN" && !draft.order ? "open" : "unknown";
    },
  };
}
