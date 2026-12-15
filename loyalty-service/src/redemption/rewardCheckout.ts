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

async function activeReservation(tx: Queryable, customerId: string): Promise<{ draft_id: string; created_at: Date } | undefined> {
  return (await tx.query<{ draft_id: string; created_at: Date }>(
    "SELECT draft_id, created_at FROM manual_reward_reservations WHERE customer_id = $1 AND status = 'reserved' ORDER BY created_at LIMIT 1",
    [customerId],
  )).rows[0];
}
async function activeDraft(tx: Queryable, customerId: string): Promise<string | undefined> {
  return (await activeReservation(tx, customerId))?.draft_id;
}

export function createRewardCheckoutService(db: Transactor, repo: LedgerRepository, checkout: RewardCheckoutGateway, holdHours: number = DEFAULT_REWARD_CHECKOUT_HOLD_HOURS) {
  return {
    async get(customerId: string) {
      return withManualRewardCustomer(db, customerId, async (tx, customer) => {
        const held = await activeReservation(tx, customerId);
        const id = held?.draft_id;
        if (!id) return { state: "available" as const };
        const heldUntil = new Date(new Date(held.created_at).getTime() + holdHours * 3600_000).toISOString();
        const outcome = await checkout.outcome(id, customer);
        if (outcome === "paid") {
          await tx.query("UPDATE manual_reward_reservations SET status = 'paid', settled_at = now() WHERE draft_id = $1", [id]);
          return { state: "available" as const };
        }
        if (outcome === "unknown") return { state: "pending" as const };
        const draft = await checkout.read(id);
        if (!draft?.verified.open || draft.verified.shopifyCustomerId !== customer) return { state: "pending" as const };
        return { state: "active" as const, url: draft.url, heldUntil };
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

/** How long an unpaid reward checkout holds points before it is released automatically. */
export const DEFAULT_REWARD_CHECKOUT_HOLD_HOURS = 48;
export function rewardCheckoutHoldHours(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.REWARD_CHECKOUT_HOLD_HOURS);
  return Number.isInteger(n) && n >= 1 && n <= 24 * 30 ? n : DEFAULT_REWARD_CHECKOUT_HOLD_HOURS;
}
export type ExpiryOutcome = "released" | "paid" | "skipped";
export interface ExpiryRecord { draftId: string; customerId: string; outcome: ExpiryOutcome; reason: string }
export interface ExpiryAudit { record(entry: ExpiryRecord): Promise<void> }

/**
 * Releases reward checkouts that have stayed unpaid beyond the hold period.
 * Never releases points itself: an OPEN, unpaid draft is deleted in Shopify, which
 * kills its invoice link, and the existing signed draft_orders/delete handler then
 * verifies that no paid order exists before returning the points (exactly the
 * customer "Release reward" path). A paid draft is settled as paid; anything else
 * (completed but unconfirmed, missing, not owned) is left reserved and reported.
 * Each customer is processed under the same row lock as start/cancel, so an
 * expiry cannot race a new checkout or a manual release for that customer.
 */
/**
 * Missed-webhook fallback: given a draft that no longer exists in Shopify, run the SAME
 * verified release as the signed draft_orders/delete handler (it re-checks Shopify for a
 * linked paid order before returning anything). Returns true when the points were released.
 */
export type ConfirmDeletedDraft = (draftId: string) => Promise<boolean>;

export async function releaseExpiredRewardCheckouts(
  db: Transactor, checkout: RewardCheckoutGateway, holdHours: number, audit?: ExpiryAudit, now: Date = new Date(),
  confirmDeleted?: ConfirmDeletedDraft,
): Promise<ExpiryRecord[]> {
  const cutoff = new Date(now.getTime() - holdHours * 3600_000);
  const due = await db.transaction(async tx => (await tx.query<{ draft_id: string; customer_id: string }>(
    "SELECT draft_id, customer_id FROM manual_reward_reservations WHERE status = 'reserved' AND created_at < $1 ORDER BY created_at LIMIT 50",
    [cutoff],
  )).rows);
  const out: ExpiryRecord[] = [];
  for (const row of due) {
    let rec: ExpiryRecord = { draftId: row.draft_id, customerId: row.customer_id, outcome: "skipped", reason: "not processed" };
    try {
      rec = await withManualRewardCustomer(db, row.customer_id, async (tx, customer) => {
        const still = (await tx.query<{ status: string }>(
          "SELECT status FROM manual_reward_reservations WHERE draft_id = $1 AND customer_id = $2 AND created_at < $3 FOR UPDATE",
          [row.draft_id, row.customer_id, cutoff],
        )).rows[0];
        if (still?.status !== "reserved") return { ...rec, reason: "no longer reserved" };
        const outcome = await checkout.outcome(row.draft_id, customer);
        if (outcome === "paid") {
          await tx.query("UPDATE manual_reward_reservations SET status = 'paid', settled_at = now() WHERE draft_id = $1", [row.draft_id]);
          return { ...rec, outcome: "paid" as const, reason: "payment completed" };
        }
        if (outcome === "open") {
          await checkout.remove(row.draft_id);
          return { ...rec, outcome: "released" as const, reason: `unpaid after ${holdHours}h; checkout link revoked, points return on the verified deletion event` };
        }
        return { ...rec, reason: "draft not open or ownership unconfirmed; left reserved for review" };
      });
    } catch (err) {
      rec = { ...rec, reason: `error: ${String((err as Error)?.message ?? err).slice(0, 120)}` };
    }
    // Shopify may have deleted the draft while the service was asleep and every
    // deletion webhook retry failed: re-run the verified release ourselves.
    if (rec.outcome === "skipped" && rec.reason.startsWith("draft not open") && confirmDeleted) {
      try {
        if ((await checkout.read(row.draft_id)) === null && await confirmDeleted(row.draft_id)) {
          rec = { ...rec, outcome: "released", reason: "draft already deleted; deletion verified with Shopify (no paid order) and points returned" };
        }
      } catch (err) {
        rec = { ...rec, reason: `fallback error: ${String((err as Error)?.message ?? err).slice(0, 120)}` };
      }
    }
    out.push(rec);
    if (rec.outcome !== "skipped" || rec.reason !== "no longer reserved") await audit?.record(rec).catch(() => undefined);
  }
  return out;
}
