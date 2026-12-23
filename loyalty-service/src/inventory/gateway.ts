/**
 * Shopify side of the bottle pool: one read of every option's stock, and one
 * compare-and-set write per option.
 *
 * Writes use API 2026-10: `changeFromQuantity` makes each write a compare-and-set
 * (a checkout that took a unit meanwhile turns the write into a "stale" outcome,
 * never a silent overwrite), and `@idempotent` makes a retried write with the same
 * key apply at most once, which is what lets an interrupted run be resumed.
 */
import { CATALOGUE, OPTION_BY_SKU } from "./model.js";

export const INVENTORY_API_VERSION = "2026-10" as const;

export interface OptionSnapshot { variantId: string; inventoryItemId: string; available: number; onHand: number }
export interface Snapshot {
  at: Date;
  options: Record<string, OptionSnapshot>;
  /** Anything that makes writing unsafe: missing/duplicate SKU, untracked, continue-selling, no level at the location. */
  problems: string[];
}
export interface SetAvailable { inventoryItemId: string; from: number; to: number; idempotencyKey: string; reference: string }
export type SetOutcome = "applied" | "stale";

export interface InventoryGateway {
  snapshot(): Promise<Snapshot>;
  setAvailable(w: SetAvailable): Promise<SetOutcome>;
}

export type GraphqlRequest = <T>(query: string, variables: Record<string, unknown>) => Promise<T>;

const SNAPSHOT_QUERY = `query InventoryPoolSnapshot($q: String!, $loc: ID!) {
  productVariants(first: 50, query: $q) { nodes { id sku inventoryPolicy product { status }
    inventoryItem { id tracked inventoryLevel(locationId: $loc) { quantities(names: ["available", "on_hand"]) { name quantity } } } } }
}`;
const SET_MUTATION = `mutation InventoryPoolSet($input: InventorySetQuantitiesInput!, $key: String!) {
  inventorySetQuantities(input: $input) @idempotent(key: $key) { inventoryAdjustmentGroup { id } userErrors { code field message } }
}`;

interface VariantNode {
  id: string; sku: string | null; inventoryPolicy: string; product: { status: string };
  inventoryItem: { id: string; tracked: boolean; inventoryLevel: { quantities: Array<{ name: string; quantity: number }> } | null };
}

export class ShopifyInventoryGateway implements InventoryGateway {
  constructor(private readonly request: GraphqlRequest, private readonly locationId: string) {
    if (!/^gid:\/\/shopify\/Location\/\d+$/.test(locationId)) throw new Error("INVENTORY_LOCATION_ID must be a Location gid");
  }
  async snapshot(): Promise<Snapshot> {
    const q = CATALOGUE.map((o) => `sku:"${o.sku}"`).join(" OR ");
    const d = await this.request<{ productVariants: { nodes: VariantNode[] } }>(SNAPSHOT_QUERY, { q, loc: this.locationId });
    const problems: string[] = []; const options: Record<string, OptionSnapshot> = {}; const seen = new Map<string, number>();
    for (const v of d.productVariants.nodes) {
      const o = v.sku ? OPTION_BY_SKU.get(v.sku) : undefined; if (!o) continue;
      seen.set(o.key, (seen.get(o.key) ?? 0) + 1);
      if (!v.inventoryItem.tracked) problems.push(`${o.sku} is not tracked`);
      if (v.inventoryPolicy !== "DENY") problems.push(`${o.sku} continues selling when out of stock`);
      const qs = v.inventoryItem.inventoryLevel?.quantities;
      if (!qs) { problems.push(`${o.sku} has no stock level at the configured location`); continue; }
      const q2 = Object.fromEntries(qs.map((x) => [x.name, x.quantity]));
      options[o.key] = { variantId: v.id, inventoryItemId: v.inventoryItem.id, available: Number(q2.available ?? 0), onHand: Number(q2.on_hand ?? 0) };
    }
    for (const o of CATALOGUE) {
      const n = seen.get(o.key) ?? 0;
      if (n === 0) problems.push(`${o.sku} not found`); else if (n > 1) problems.push(`${o.sku} is used by ${n} variants`);
    }
    return { at: new Date(), options, problems };
  }
  async setAvailable(w: SetAvailable): Promise<SetOutcome> {
    const d = await this.request<{ inventorySetQuantities: { userErrors: Array<{ code: string | null; message: string }> } }>(SET_MUTATION, {
      key: w.idempotencyKey,
      input: { name: "available", reason: "correction", referenceDocumentUri: w.reference,
        quantities: [{ inventoryItemId: w.inventoryItemId, locationId: this.locationId, quantity: w.to, changeFromQuantity: w.from }] },
    });
    const errs = d.inventorySetQuantities.userErrors;
    if (errs.some((e) => e.code === "CHANGE_FROM_QUANTITY_STALE")) return "stale";
    if (errs.length) throw new Error("inventorySetQuantities rejected: " + errs.map((e) => e.code ?? e.message).join(", "));
    return "applied";
  }
}
