import { describe, expect, it } from 'vitest';
import { refundTargets } from './refunds.js';
const item = { variant:'51365116510547', quantity:1, unitPrice:4500, compareAt:null, merchandise:true };
const order = { lines:[item,item,item], currency:'GBP', otherPromotion:false };
const original = [166,167,167].map(reward=>({paid:4500-reward,reward,refundedPaid:0,refundedReward:0}));
const refunded = (count:number)=>original.map((l,i)=>i<count?{...l,refundedPaid:l.paid,refundedReward:l.reward}:l);
describe('V4 cumulative refund targets for new points', () => {
  it('restores fractions carried across partial refunds and all points after full cancellation',()=>{
    expect([0,1,2,3].map(n=>refundTargets(order,'Bronze',refunded(n)).spentToRestore)).toEqual([0,33,66,100]);
    expect(refundTargets(order,'Bronze',refunded(3))).toMatchObject({retainedEarned:0,earnedToReverse:115});
  });
  it('returns the same settlement target when Shopify repeats a refund snapshot',()=>{
    const first=refundTargets(order,'Silver',refunded(2));
    expect(refundTargets(order,'Silver',refunded(2))).toEqual(first);
    expect(refundTargets(order,'Silver',refunded(3)).spentToRestore-first.spentToRestore).toBe(34);
  });
  it('rejects over-refunds, missing allocations and a discount outside the V4 bands',()=>{
    expect(()=>refundTargets(order,'Bronze',[])).toThrow();
    expect(()=>refundTargets(order,'Bronze',[{...original[0]!,refundedPaid:5000},...original.slice(1)])).toThrow();
    expect(()=>refundTargets(order,'Bronze',[{...original[0]!,reward:0},...original.slice(1)])).toThrow();
  });
});
