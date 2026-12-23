import { describe, expect, it } from "vitest";
import { readScopedReorderPlan, PORTAL_REORDER_PLAN_QUERY, REORDER_VARIANT_WINDOW } from "./reorder.js";

const V = (id: string) => `gid://shopify/ProductVariant/${id}`;
const SINGLE = "51365109432659", BUY2 = "54335785992531", BUY3 = "54335786025299";
const product = (variants: Array<[string, boolean]>, status = "ACTIVE") => ({
  id: "gid://shopify/Product/9999195177299", status, publishedAt: "2026-01-01T00:00:00Z",
  variants: { nodes: variants.map(([id, available]) => ({ id: V(id), availableForSale: available })) },
});
const IDENTITY = product([[SINGLE, true], [BUY2, true], [BUY3, true]]);
const line = (n: number, variant: string, quantity: number, p = IDENTITY) =>
  ({ id: `gid://shopify/LineItem/${n}`, title: "IDENTITY", quantity, variant: { id: V(variant) }, product: p });

async function plan(lines: unknown[], lineItemIds?: string[]) {
  const reply = (v: Record<string, unknown>) => String(v.orderQuery) !== "id:123" ? { customer: { orders: { nodes: [] } } }
    : { customer: { orders: { nodes: [{ id: "gid://shopify/Order/123", lineItems: { nodes: lines } }] } } };
  const deps = { transport: { request: async (_d: string, v: Record<string, unknown>) => reply(v) as any },
    lookup: { findShopifyCustomerId: async () => "9395357876563" } } as any;
  return readScopedReorderPlan(deps, { customerId: "11111111-1111-4111-8111-111111111111" } as any, "123", lineItemIds);
}

describe("reorder keeps multipacks as multipacks", () => {
  it("Buy 2 reorders Buy 2, Buy 3 reorders Buy 3, a single stays a single", async () => {
    const result = await plan([line(1, SINGLE, 1), line(2, BUY2, 1), line(3, BUY3, 2)]);
    expect(result).toEqual({
      addable: [
        { variantId: SINGLE, quantity: 1, title: "IDENTITY" },
        { variantId: BUY2, quantity: 1, title: "IDENTITY" },
        { variantId: BUY3, quantity: 2, title: "IDENTITY" },
      ],
      unavailable: [],
    });
  });

  it("Buy again on a single multipack line returns that multipack", async () => {
    expect((await plan([line(1, SINGLE, 1), line(2, BUY2, 1)], ["2"]))?.addable).toEqual([{ variantId: BUY2, quantity: 1, title: "IDENTITY" }]);
  });

  it("a sold-out multipack is reported out of stock, never replaced by single bottles", async () => {
    const soldOut = product([[SINGLE, true], [BUY2, false], [BUY3, true]]);
    expect(await plan([line(1, BUY2, 1, soldOut)])).toEqual({ addable: [], unavailable: [{ title: "IDENTITY", reason: "out_of_stock" }] });
  });

  it("a removed multipack variant or an unpublished product is reported discontinued, never substituted", async () => {
    expect(await plan([line(1, BUY3, 1, product([[SINGLE, true], [BUY2, true]]))]))
      .toEqual({ addable: [], unavailable: [{ title: "IDENTITY", reason: "discontinued" }] });
    expect(await plan([line(1, BUY2, 1, product([[SINGLE, true], [BUY2, true]], "DRAFT"))]))
      .toEqual({ addable: [], unavailable: [{ title: "IDENTITY", reason: "discontinued" }] });
  });

  it("a single bottle still re-resolves to the product's current default variant (unchanged behaviour)", async () => {
    expect((await plan([line(1, "11111111111111", 3)]))?.addable).toEqual([{ variantId: SINGLE, quantity: 3, title: "IDENTITY" }]);
  });

  it("reports missing, null or malformed historical variants without guessing a bottle", async () => {
    const unknown = { title: "IDENTITY", quantity: 1, product: IDENTITY };
    const result = await plan([
      unknown,
      { ...unknown, variant: null },
      { ...unknown, variant: { id: null } },
      { ...unknown, variant: { id: "invalid" } },
      line(5, BUY2, 1),
    ]);
    expect(result).toEqual({
      addable: [{ variantId: BUY2, quantity: 1, title: "IDENTITY" }],
      unavailable: Array.from({ length: 4 }, () => ({ title: "IDENTITY", reason: "discontinued" })),
    });
  });

  it("never substitutes a pack for a single if the catalogue order changes", async () => {
    const reordered = product([[BUY2, true], [SINGLE, true]]);
    const packOnly = product([[BUY2, true]]);
    expect(await plan([line(1, SINGLE, 1, reordered), line(2, SINGLE, 1, packOnly)])).toEqual({
      addable: [{ variantId: SINGLE, quantity: 1, title: "IDENTITY" }],
      unavailable: [{ title: "IDENTITY", reason: "discontinued" }],
    });
  });

  it("asks Shopify for the recorded variant and enough sibling variants, and nothing more", () => {
    expect(PORTAL_REORDER_PLAN_QUERY).toMatch(/variant\s*{\s*id\s*}/);
    expect(REORDER_VARIANT_WINDOW).toBe(5);
    expect(PORTAL_REORDER_PLAN_QUERY).not.toMatch(/mutation/);
  });
});
