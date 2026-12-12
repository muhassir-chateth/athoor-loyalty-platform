import { DEFAULT_CHANNEL, isGrantableOnChannel } from "../channel/channel.js";
import { legacyPool } from "../privilege/ruleVersion.js";
import { consumeLotsFifo } from "../ledger/balance.js";
import type { LedgerRepository, Queryable } from "../ledger/repository.js";
import { getRewardOrThrow } from "../rewards/catalog.js";
import type { Transactor } from "./redeem.js";
import { validateVoucherAmount } from "./voucherAmount.js";

type ReservationStatus = "reserved" | "paid" | "cancelled";

interface ReservationRow {
  customer_id: string;
  reward_id: string;
  points: string | number;
  value_pence: number;
  status: ReservationStatus;
}

export interface VerifiedDraft {
  shopifyCustomerId: string;
  tags?: readonly string[];
  currency: string;
  open: boolean;
  pricesLocked: boolean;
  allowsCodes: boolean;
  acceptsAutomaticDiscounts: boolean;
  otherDiscountPence: number;
  lines: readonly {
    fullPrice: boolean;
    subtotalPence: number;
    rewardDiscountPence: number;
  }[];
}

export interface ManualDraftVerifier {
  readDraft(draftId: string): Promise<VerifiedDraft>;
  // A missing or abandoned draft alone is not evidence of revocation.
  readOutcome(draftId: string): Promise<"paid" | "revoked_unpaid" | "unknown">;
}

interface ManualReservationDeps {
  db: Transactor;
  repo: LedgerRepository;
  checkout: ManualDraftVerifier;
}

export class ManualReservationError extends Error {}

export function manualRewardDraftTag(draftId: string): string {
  validateDraftId(draftId);
  return `athoor-reward-draft-${draftId.split("/").at(-1)}`;
}

function validateDraftId(draftId: string): void {
  if (!/^gid:\/\/shopify\/DraftOrder\/[1-9]\d*$/.test(draftId)) {
    throw new ManualReservationError("A Shopify draft order ID is required.");
  }
}

async function lockCustomer(tx: Queryable, customerId: string): Promise<string> {
  await tx.query("SET LOCAL lock_timeout = '5s'");
  const result = await tx.query<{ shopify_customer_id: string | number }>(
    "SELECT shopify_customer_id FROM customers WHERE id = $1 FOR UPDATE", [customerId],
  );
  const customer = result.rows[0];
  if (!customer) throw new ManualReservationError("Customer not found.");
  return String(customer.shopify_customer_id);
}

async function findReservation(tx: Queryable, draftId: string): Promise<ReservationRow | undefined> {
  return (await tx.query<ReservationRow>(
    "SELECT customer_id, reward_id, points, value_pence, status FROM manual_reward_reservations WHERE draft_id = $1",
    [draftId],
  )).rows[0];
}

function validateDraft(draft: VerifiedDraft, customerId: string, rewardPence: number): void {
  if (draft.shopifyCustomerId !== customerId || draft.currency !== "GBP" ||
      !draft.open || !draft.pricesLocked || draft.allowsCodes ||
      draft.acceptsAutomaticDiscounts || draft.otherDiscountPence !== 0) {
    throw new ManualReservationError("The draft must be open, price-locked and free of other discounts.");
  }
  let discountPence = 0;
  for (const line of draft.lines) {
    const discount = line.rewardDiscountPence;
    if (!Number.isSafeInteger(discount) || discount < 0 ||
        !Number.isSafeInteger(line.subtotalPence) || line.subtotalPence < discount ||
        (discount > 0 && !line.fullPrice)) {
      throw new ManualReservationError("Apply rewards to full-price lines only.");
    }
    discountPence += discount;
  }
  if (discountPence !== rewardPence) {
    throw new ManualReservationError("The draft discount must match the selected reward.");
  }
}

export async function reserveManualReward(
  input: { draftId: string; customerId: string; rewardId: string; amountGBP: number | string },
  deps: ManualReservationDeps,
): Promise<ReservationStatus> {
  validateDraftId(input.draftId);
  const reward = getRewardOrThrow(input.rewardId);
  const amount = validateVoucherAmount(input.amountGBP);
  if (amount !== validateVoucherAmount(reward.valueGBP) || !isGrantableOnChannel(reward, DEFAULT_CHANNEL)) {
    throw new ManualReservationError("The requested amount must match an available reward.");
  }
  return deps.db.transaction(async tx => {
    const shopifyCustomerId = await lockCustomer(tx, input.customerId);
    const existing = await findReservation(tx, input.draftId);
    if (existing) {
      if (existing.customer_id !== input.customerId || existing.reward_id !== reward.id) {
        throw new ManualReservationError("The draft already has a different reservation.");
      }
      return existing.status;
    }
    const draft = await deps.checkout.readDraft(input.draftId);
    await saveManualReservation(tx, deps.repo, input.customerId, shopifyCustomerId, input.draftId, reward, draft, amount);
    return "reserved";
  });
}

export async function saveManualReservation(
  tx: Queryable, repo: LedgerRepository, customerId: string, shopifyCustomerId: string,
  draftId: string, reward: ReturnType<typeof getRewardOrThrow>, draft: VerifiedDraft, amount: number,
): Promise<void> {
  validateDraft(draft, shopifyCustomerId, amount);
  const expectedTag = manualRewardDraftTag(draftId);
  await tx.query(
    `INSERT INTO manual_reward_reservations (draft_id, customer_id, reward_id, points, value_pence, cancellation_tag)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [draftId, customerId, reward.id, reward.cost, amount,
      draft.tags?.includes(expectedTag) ? expectedTag : null],
  );
  const consumed = await consumeLotsFifo(customerId, reward.cost, tx, undefined, legacyPool());
  for (const lot of consumed.allocations) {
    await tx.query(
      "INSERT INTO manual_reward_reservation_lots (draft_id, lot_id, points) VALUES ($1, $2, $3)",
      [draftId, lot.lotId, lot.take],
    );
  }
  await repo.append({
    customerId: customerId, entryType: "spend", points: -reward.cost,
    reason: "manual_reward_reserved", sourceEventId: draftId,
  }, tx);
}

export async function withManualRewardCustomer<T>(
  db: Transactor, customerId: string, action: (tx: Queryable, shopifyCustomerId: string) => Promise<T>,
): Promise<T> {
  return db.transaction(async tx => action(tx, await lockCustomer(tx, customerId)));
}

export async function settleManualReward(
  customerId: string, draftId: string, deps: ManualReservationDeps,
): Promise<ReservationStatus> {
  validateDraftId(draftId);
  return deps.db.transaction(async tx => {
    await lockCustomer(tx, customerId);
    const reservation = await findReservation(tx, draftId);
    if (!reservation || reservation.customer_id !== customerId) {
      throw new ManualReservationError("No reservation exists for this customer and draft.");
    }
    if (reservation.status !== "reserved") return reservation.status;

    const outcome = await deps.checkout.readOutcome(draftId);
    if (outcome === "unknown") return "reserved";
    if (outcome === "paid") {
      await tx.query(
        "UPDATE manual_reward_reservations SET status = 'paid', settled_at = now() WHERE draft_id = $1",
        [draftId],
      );
      return "paid";
    }

    const restored = await tx.query<{ points: number | string }>(
      `UPDATE point_lots AS lot SET remaining_points = lot.remaining_points + used.points
       FROM manual_reward_reservation_lots AS used
       WHERE used.draft_id = $1 AND lot.id = used.lot_id AND lot.customer_id = $2
         AND (lot.expires_at IS NULL OR lot.expires_at > clock_timestamp())
       RETURNING used.points`, [draftId, customerId],
    );
    // Refund to the original, still-valid lots. A cancellation must preserve their expiry.
    const returned = restored.rows.reduce((total, row) => total + Number(row.points), 0);
    if (returned > 0) {
      await deps.repo.append({
        customerId, entryType: "adjust", points: returned,
        reason: "manual_reward_cancelled", sourceEventId: draftId,
      }, tx);
    }
    await tx.query(
      "UPDATE manual_reward_reservations SET status = 'cancelled', settled_at = now() WHERE draft_id = $1",
      [draftId],
    );
    return "cancelled";
  });
}
