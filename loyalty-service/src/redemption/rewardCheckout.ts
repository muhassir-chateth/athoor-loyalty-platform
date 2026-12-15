import { lockRewardCheckoutPricing } from "./guardedMarkdown.js";
import { legacyPool } from "../privilege/ruleVersion.js";
import { computeSpendableBalance } from "../ledger/balance.js";
import type { LedgerRepository, Queryable } from "../ledger/repository.js";
import { getRewardOrThrow, type RewardId } from "../rewards/catalog.js";
import { manualRewardDraftTag, saveManualReservation, withManualRewardCustomer, type VerifiedDraft } from "./manualReservations.js";
import type { Transactor } from "./redeem.js";
import { validateVoucherAmount } from "./voucherAmount.js";

export type CheckoutItem = { variantId: string; quantity: number };
export type CheckoutDraft = { id: string; url: string; verified: VerifiedDraft };

export interface RewardCheckoutGateway {
  create(customer: string, items: CheckoutItem[], amountPence: number): Promise<CheckoutDraft>;
  read(id: string): Promise<CheckoutDraft | null>;
  remove(id: string): Promise<void>;
  outcome(id: string, customer: string): Promise<"paid" | "open" | "unknown">;
}

export class RewardCheckoutError extends Error {
  constructor(readonly code: "insufficient_points" | "active_checkout" | "no_eligible_items" | "checkout_unavailable", readonly detail?: string) {
    super(code);
  }
}

async function activeDraft(tx: Queryable, customerId: string): Promise<string | undefined> {
  return (await tx.query<{ draft_id: string }>(
    "SELECT draft_id FROM manual_reward_reservations WHERE customer_id = $1 AND status = 'reserved' ORDER BY created_at LIMIT 1",
    [customerId],
  )).rows[0]?.draft_id;
}

export function createRewardCheckoutService(db: Transactor, repo: LedgerRepository, checkout: RewardCheckoutGateway) {
  return {
    async get(customerId: string) {
      return withManualRewardCustomer(db, customerId, async (tx, customer) => {
        const id = await activeDraft(tx, customerId);
        if (!id) return { state: "available" as const };
        const outcome = await checkout.outcome(id, customer);
        if (outcome === "paid") {
          await tx.query("UPDATE manual_reward_reservations SET status = 'paid', settled_at = now() WHERE draft_id = $1", [id]);
          return { state: "available" as const };
        }
        if (outcome === "unknown") return { state: "pending" as const };
        const draft = await checkout.read(id);
        if (!draft?.verified.open || draft.verified.shopifyCustomerId !== customer) return { state: "pending" as const };
        return { state: "active" as const, url: draft.url };
      });
    },
    async start(customerId: string, rewardId: RewardId, amountGBP: string, items: CheckoutItem[]) {
      const amount = validateVoucherAmount(amountGBP);
      const reward = getRewardOrThrow(rewardId);
      if (amount !== validateVoucherAmount(reward.valueGBP)) throw new RewardCheckoutError("checkout_unavailable");
      let created: CheckoutDraft | undefined;
      try {
        return await withManualRewardCustomer(db, customerId, async (tx, customer) => {
          await lockRewardCheckoutPricing(tx);
          if (await activeDraft(tx, customerId)) throw new RewardCheckoutError("active_checkout");
          if (await computeSpendableBalance(customerId, tx, undefined, legacyPool()) < reward.cost) throw new RewardCheckoutError("insufficient_points");
          created = await checkout.create(customer, items, amount);
          if (!created.verified.tags?.includes(manualRewardDraftTag(created.id))) throw new RewardCheckoutError("checkout_unavailable");
          await saveManualReservation(tx, repo, customerId, customer, created.id, reward, created.verified, amount);
          return { url: created.url };
        });
      } catch (error) {
        // A commit can succeed even if its acknowledgement is lost. Never delete
        // a possibly committed checkout without checking the reservation first.
        if (created) {
          const id = created.id;
          await withManualRewardCustomer(db, customerId, async tx => {
            if (await activeDraft(tx, customerId) !== id) await checkout.remove(id);
          }).catch(() => undefined);
        }
        throw error;
      }
    },
    async cancel(customerId: string) {
      return withManualRewardCustomer(db, customerId, async (tx, customer) => {
        const id = await activeDraft(tx, customerId);
        if (!id) return { state: "available" as const };
        const outcome = await checkout.outcome(id, customer);
        if (outcome === "paid") {
          await tx.query("UPDATE manual_reward_reservations SET status = 'paid', settled_at = now() WHERE draft_id = $1", [id]);
          return { state: "available" as const };
        }
        if (outcome === "open") await checkout.remove(id);
        // Only the signed deletion event releases the hold, after checking
        // whether Shopify completed payment before processing the deletion.
        return { state: "pending" as const };
      });
    },
  };
}

export type RewardCheckoutService = ReturnType<typeof createRewardCheckoutService>;
