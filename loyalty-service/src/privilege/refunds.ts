import { pendingPoints, rewards, type Basket, type Tier } from './policy.js';

/** Cumulative, verified Shopify merchandise allocations from one V4 order.
 * Shipping refunds and discretionary cash adjustments are excluded by the adapter.
 * Persist the difference from the previously settled targets under the order lock.
 */
export interface RefundLine {
  paid: number;
  reward: number;
  refundedPaid: number;
  refundedReward: number;
}

export function refundTargets(basket: Basket, tier: Tier, allocations: readonly RefundLine[]) {
  if (allocations.length !== basket.lines.length) throw Error('Missing order allocation');
  let originalReward = 0;
  let refundedReward = 0;
  const originalPaid: number[] = [];
  const retainedPaid: number[] = [];
  for (const [index, line] of allocations.entries()) {
    const amounts = [line.paid, line.reward, line.refundedPaid, line.refundedReward];
    const item = basket.lines[index]!;
    if (amounts.some(n => !Number.isSafeInteger(n) || n < 0) ||
        line.refundedPaid > line.paid || line.refundedReward > line.reward ||
        line.paid + line.reward > item.unitPrice * item.quantity) {
      throw Error('Invalid refund allocation');
    }
    originalPaid.push(line.paid);
    retainedPaid.push(line.paid - line.refundedPaid);
    originalReward += line.reward;
    refundedReward += line.refundedReward;
  }
  if (originalReward !== 0 && !Object.hasOwn(rewards, originalReward)) throw Error('Unknown reward value');
  if (basket.otherPromotion && originalReward !== 0) throw Error('Overlapping promotion');
  const originalEarned = pendingPoints(basket, tier, originalPaid);
  const retainedEarned = pendingPoints(basket, tier, retainedPaid);
  // Five pence per new point. Carry sub-point remainders across refunds of this order.
  return {
    retainedEarned,
    earnedToReverse: originalEarned - retainedEarned,
    spentToRestore: Math.floor(refundedReward / 5),
  };
}
