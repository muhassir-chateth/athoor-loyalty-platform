import { describe,it,expect } from 'vitest';
import {marketingDecision,referralReview,type MarketingRequest,type ReferralCheck} from './communications.js';
const day=86400000,now=200*day;
const request:MarketingRequest={now,key:'abandoned-72h',hasMarketingBasis:true,optedOut:false,deliverable:true,stopped:false,holdout:false,consentForTopic:true,incentive:true,activeWelcomeOrBirthday:false,marginApproved:true,history:[]};
const sent=(days:number,key:string,incentive=false)=>({sentAt:now-days*day,key,incentive,marketing:true});
describe('marketing gates',()=>{
 for(const change of [{optedOut:true},{deliverable:false},{hasMarketingBasis:false},{consentForTopic:false},{stopped:true},{holdout:true},{activeWelcomeOrBirthday:true},{marginApproved:false}])it(JSON.stringify(change),()=>expect(marketingDecision({...request,...change})).not.toBe('eligible_for_review'));
 it('caps the third recovery contact',()=>expect(marketingDecision({...request,history:[sent(3,'one'),sent(2,'two')]})).toBe('weekly_cap'));
 it('allows transactional history outside the cap and honours the 90 day boundary',()=>{expect(marketingDecision({...request,history:[{...sent(1,'order'),marketing:false},sent(90,'offer',true)]})).toBe('eligible_for_review');expect(marketingDecision({...request,history:[sent(89,'offer',true)]})).toBe('incentive_suppressed');});
 it('deduplicates a repeated event',()=>expect(marketingDecision({...request,history:[sent(12,request.key)]})).toBe('duplicate'));
});
const referral:ReferralCheck={netPence:3800,deliveredAt:0,now:30*day,paid:true,returnedOrDisputed:false,firstEligibleOrder:true,independentCustomer:true,previouslyCredited:false,successfulThisCalendarMonth:4};
describe('referral review',()=>{
 it('requires £38 and a confirmed 30-day window',()=>{expect(referralReview(referral)).toBe('eligible_for_50_points');expect(referralReview({...referral,netPence:3799})).toBe('ineligible');expect(referralReview({...referral,deliveredAt:null})).toBe('pending');expect(referralReview({...referral,now:30*day-1})).toBe('pending');});
 it('holds the sixth referral and rejects a repeat, self-referral or return',()=>{expect(referralReview({...referral,successfulThisCalendarMonth:5})).toBe('manual_review');for(const change of [{independentCustomer:false},{previouslyCredited:true},{returnedOrDisputed:true}])expect(referralReview({...referral,...change})).toBe('ineligible');});
});
