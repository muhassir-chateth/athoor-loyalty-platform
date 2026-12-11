/** Screening for the staging outbox. A caller must reserve each send and its cap slot
 * in the same database transaction before a real provider can be connected. */
const day=86_400_000;
export interface ContactHistory { sentAt:number; marketing:boolean; incentive:boolean; key:string; }
export interface MarketingRequest {
  key:string; now:number; hasMarketingBasis:boolean; optedOut:boolean; deliverable:boolean;
  stopped:boolean; holdout:boolean; consentForTopic:boolean; incentive:boolean;
  activeWelcomeOrBirthday:boolean; marginApproved:boolean; history:readonly ContactHistory[];
}
export function marketingDecision(r: MarketingRequest) {
  if (!r.key || !Number.isSafeInteger(r.now) || r.history.some(h=>!Number.isSafeInteger(h.sentAt)||h.sentAt>r.now)) return 'invalid';
  if (!r.deliverable || r.optedOut || !r.hasMarketingBasis || !r.consentForTopic) return 'suppressed';
  if (r.stopped || r.holdout) return 'stopped';
  if(r.history.some(h=>h.key===r.key)) return 'duplicate';
  if(r.history.filter(h=>h.marketing && h.sentAt>r.now-7*day).length>=2) return 'weekly_cap';
  if(r.incentive && (r.activeWelcomeOrBirthday || !r.marginApproved || r.history.some(h=>h.incentive && h.sentAt>r.now-90*day))) return 'incentive_suppressed';
  return 'eligible_for_review';
}
export interface ReferralCheck {
  netPence:number; deliveredAt:number|null; now:number; paid:boolean; returnedOrDisputed:boolean;
  firstEligibleOrder:boolean; independentCustomer:boolean; previouslyCredited:boolean; successfulThisCalendarMonth:number;
}
export function referralReview(r:ReferralCheck) {
  if(!Number.isSafeInteger(r.netPence)||!Number.isSafeInteger(r.now)||!Number.isSafeInteger(r.successfulThisCalendarMonth)||r.successfulThisCalendarMonth<0||!r.independentCustomer||!r.firstEligibleOrder||r.previouslyCredited||!r.paid||r.returnedOrDisputed||r.netPence<3800)return 'ineligible';
  if(r.deliveredAt===null || !Number.isSafeInteger(r.deliveredAt) || r.now<r.deliveredAt+30*day)return 'pending';
  return r.successfulThisCalendarMonth>=5?'manual_review':'eligible_for_50_points';
}
