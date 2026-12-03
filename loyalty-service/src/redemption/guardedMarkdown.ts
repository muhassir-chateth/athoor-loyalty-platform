import type { Queryable } from "../ledger/repository.js";
import { manualRewardDraftTag } from "./manualReservations.js";
import type { Transactor } from "./redeem.js";

// A shared lock permits parallel checkouts. A markdown takes the exclusive
// lock before scanning reservations and keeps it until Shopify confirms pricing.
const SALE_LOCK = 1786829000000;

export async function lockRewardCheckoutPricing(tx: Queryable): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock_shared($1)", [SALE_LOCK]);
}

export interface MarkdownGateway {
  readVariant(id: string): Promise<{ id: string; productId: string; price: string; compareAtPrice: string | null }>;
  inspectDraft(id: string): Promise<{ state: "payable" | "complete" | "uncertain"; customer: string; tagged: boolean; variantIds: readonly string[] } | null>;
  remove(id: string): Promise<void>;
  setMarkdown(id: string, productId: string, price: string, compareAtPrice: string): Promise<void>;
}

export class GuardedMarkdownError extends Error {}

function pence(amount: string) {
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(amount)) throw new GuardedMarkdownError("Invalid sale price.");
  return Math.round(Number(amount) * 100);
}

export function createGuardedMarkdown(db: Transactor, shopify: MarkdownGateway) {
  return async (variantId: string, salePrice: string): Promise<{ revoked: number; salePrice: string }> => {
    const newAmount = pence(salePrice);
    if (newAmount <= 0) throw new GuardedMarkdownError("The new price must be greater than zero.");
    return db.transaction(async tx => {
      await tx.query("SET LOCAL lock_timeout = '5s'");
      await tx.query("SELECT pg_advisory_xact_lock($1)", [SALE_LOCK]);
      const variant = await shopify.readVariant(variantId);
      if (variant.id !== variantId) throw new GuardedMarkdownError("The Shopify variant could not be verified.");
      const current = pence(variant.price);
      const original = Math.max(current, variant.compareAtPrice === null ? current : pence(variant.compareAtPrice));
      if (newAmount === current && original > current) return { revoked: 0, salePrice: (newAmount / 100).toFixed(2) };
      if (newAmount >= current) throw new GuardedMarkdownError("The new price must be below the current price.");

      const pending = await tx.query<{ draft_id: string; shopify_customer_id: string | number; cancellation_tag: string | null }>(
        `SELECT r.draft_id, c.shopify_customer_id, r.cancellation_tag
         FROM manual_reward_reservations r JOIN customers c ON c.id = r.customer_id
         WHERE r.status = 'reserved' ORDER BY r.draft_id`,
      );
      let revoked = 0;
      for (const row of pending.rows) {
        const draft = await shopify.inspectDraft(row.draft_id);
        if (!draft || !draft.variantIds.includes(variantId) || draft.state === "complete") continue;
        if (draft.state === "uncertain") {
          throw new GuardedMarkdownError("A rewards checkout still has an unconfirmed payment.");
        }
        if (!draft.tagged || row.cancellation_tag !== manualRewardDraftTag(row.draft_id)
            || draft.customer !== String(row.shopify_customer_id)) {
          throw new GuardedMarkdownError("A rewards checkout could not be safely revoked.");
        }
        await shopify.remove(row.draft_id);
        if (await shopify.inspectDraft(row.draft_id)) {
          throw new GuardedMarkdownError("Shopify has not confirmed revocation.");
        }
        revoked++;
      }

      // Never release points here. Shopify's signed deletion notification is
      // processed by the existing idempotent refund worker.
      const priced = (newAmount / 100).toFixed(2);
      const compare = (original / 100).toFixed(2);
      await shopify.setMarkdown(variantId, variant.productId, priced, compare);
      const updated = await shopify.readVariant(variantId);
      if (pence(updated.price) !== newAmount || updated.compareAtPrice === null || pence(updated.compareAtPrice) !== original) {
        throw new GuardedMarkdownError("Shopify did not confirm the updated sale price.");
      }
      return { revoked, salePrice: priced };
    });
  };
}

export type GuardedMarkdown = ReturnType<typeof createGuardedMarkdown>;
