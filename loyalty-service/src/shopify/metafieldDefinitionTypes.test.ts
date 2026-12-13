/**
 * Production defect (found 2026-12-13): the live store's `loyalty.points_balance`
 * and `loyalty.lifetime_points` definitions are `number_decimal` (created by the
 * previous loyalty app), while the cache writer sends `number_integer`. Shopify
 * rejects every write with a userError, so those metafields stay stale. With
 * `alignWithDefinitions`, the client follows the store's definition.
 */
import { describe, expect, it } from "vitest";
import { ShopifyGraphqlMetafieldClient } from "./adminClient.js";
import type { FetchLike, HttpResponse } from "./graphqlClient.js";
import type { MetafieldWriteInput } from "./metafieldCache.js";

const SHOP = "athoor-test.myshopify.com";
const INPUT: MetafieldWriteInput = {
  customerGid: "gid://shopify/Customer/1",
  metafields: [
    { namespace: "loyalty", key: "points_balance", type: "number_integer", value: "188" },
    { namespace: "loyalty", key: "lifetime_points", type: "number_integer", value: "188" },
    { namespace: "loyalty", key: "tier", type: "single_line_text_field", value: "bronze" },
    { namespace: "loyalty", key: "lifetime_spend_gbp", type: "number_decimal", value: "43.25" },
  ],
};
const OK_SET = { data: { metafieldsSet: { metafields: [], userErrors: [] } } };
const json = (body: unknown, status = 200): HttpResponse => ({
  ok: status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body),
});

function scripted(definitions: () => HttpResponse) {
  const sent: Array<{ query: string; variables: any }> = [];
  const fetch: FetchLike = async (_url, init) => {
    const body = JSON.parse(init.body as string);
    sent.push(body);
    return body.query.includes("metafieldDefinitions") ? definitions() : json(OK_SET);
  };
  const writes = () => sent.filter((b) => b.query.includes("metafieldsSet"));
  const lookups = () => sent.filter((b) => b.query.includes("metafieldDefinitions"));
  return { fetch, writes, lookups };
}
const typesOf = (b: { variables: any }) => Object.fromEntries(b.variables.metafields.map((m: any) => [m.key, m.type]));
const decimalDefs = () => json({ data: { metafieldDefinitions: { nodes: [
  { key: "points_balance", type: { name: "number_decimal" } },
  { key: "lifetime_points", type: { name: "number_decimal" } },
  { key: "tier", type: { name: "single_line_text_field" } },
] } } });

describe("metafield writes follow the store's definitions", () => {
  it("writes integer counts as number_decimal where the definition is decimal (production)", async () => {
    const s = scripted(decimalDefs);
    const client = new ShopifyGraphqlMetafieldClient(SHOP, "t", s.fetch, { alignWithDefinitions: true });
    await client.writeCustomerMetafields(INPUT);
    expect(typesOf(s.writes()[0]!)).toEqual({
      points_balance: "number_decimal", lifetime_points: "number_decimal", tier: "single_line_text_field", lifetime_spend_gbp: "number_decimal",
    });
    expect(s.writes()[0]!.variables.metafields[0].value).toBe("188");
  });

  it("reads the definitions once and reuses them", async () => {
    const s = scripted(decimalDefs);
    const client = new ShopifyGraphqlMetafieldClient(SHOP, "t", s.fetch, { alignWithDefinitions: true });
    await client.writeCustomerMetafields(INPUT);
    await client.writeCustomerMetafields(INPUT);
    expect(s.lookups()).toHaveLength(1);
    expect(s.writes()).toHaveLength(2);
  });

  it("keeps the original types when the store has no definitions (staging)", async () => {
    const s = scripted(() => json({ data: { metafieldDefinitions: { nodes: [] } } }));
    const client = new ShopifyGraphqlMetafieldClient(SHOP, "t", s.fetch, { alignWithDefinitions: true });
    await client.writeCustomerMetafields(INPUT);
    expect(typesOf(s.writes()[0]!)).toEqual(Object.fromEntries(INPUT.metafields.map((m) => [m.key, m.type])));
  });

  it("still writes, with the original types, if the lookup fails, and retries the lookup next time", async () => {
    let fail = true;
    const s = scripted(() => (fail ? json({ errors: [{ message: "boom" }] }, 500) : decimalDefs()));
    const client = new ShopifyGraphqlMetafieldClient(SHOP, "t", s.fetch, { alignWithDefinitions: true });
    await client.writeCustomerMetafields(INPUT);
    expect(typesOf(s.writes()[0]!).points_balance).toBe("number_integer");
    fail = false;
    await client.writeCustomerMetafields(INPUT);
    expect(typesOf(s.writes()[1]!).points_balance).toBe("number_decimal");
  });

  it("never converts a decimal to an integer type", async () => {
    const s = scripted(() => json({ data: { metafieldDefinitions: { nodes: [{ key: "lifetime_spend_gbp", type: { name: "number_integer" } }] } } }));
    const client = new ShopifyGraphqlMetafieldClient(SHOP, "t", s.fetch, { alignWithDefinitions: true });
    await client.writeCustomerMetafields(INPUT);
    expect(typesOf(s.writes()[0]!).lifetime_spend_gbp).toBe("number_decimal");
  });

  it("is off by default: one request, types unchanged", async () => {
    const s = scripted(decimalDefs);
    const client = new ShopifyGraphqlMetafieldClient(SHOP, "t", s.fetch);
    await client.writeCustomerMetafields(INPUT);
    expect(s.lookups()).toHaveLength(0);
    expect(typesOf(s.writes()[0]!).points_balance).toBe("number_integer");
  });
});
