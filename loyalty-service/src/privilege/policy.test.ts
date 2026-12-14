import { describe, it, expect } from 'vitest';
import { catalogue, quote, pendingPoints, tiers, type Basket, type Line, type Tier } from './policy.js';
const entries = Object.entries(catalogue);
function line(id: string, units = 1): Line { return {variant:id,quantity:units,unitPrice:catalogue[id]!.price,compareAt:null,merchandise:true}; }
const ident = line('51365109432659'), old = line('51365116510547'), pack = line('54335785992531'), house = line('53326393966931');
const cart = (...lines:Line[]):Basket => ({currency:'GBP',otherPromotion:false,lines});
describe('Privilege v4 proposals, isolated from existing points',()=>{
  for(const [id,rule] of entries) for(const [name,tier] of Object.entries(tiers)) {
    it(`${rule.name}, ${name}`,()=>{ const l=line(id,2); if(rule.floor===null) l.compareAt=l.unitPrice+1000; expect(pendingPoints(cart(l),name as Tier,[2*rule.price])).toBe(Math.floor(2*rule.points*tier.fifths/5)); });
  }
  it('has lower earning per pound on each permanent pack, at every tier',()=>{for (const [id,p] of entries){ if(p.floor!==null) continue;const single = p.name.startsWith('Identity') ? ident : old; expect(p.points/p.price).toBeLessThan(catalogue[single.variant]!.points/single.unitPrice);}});
  it('accepts exactly £45 eligible merchandise and £90 for £10',()=>{expect(quote(cart(old),500,100)).toEqual({ok:true,points:100,discount:500,lineDiscounts:[500]});expect(quote(cart({...old,quantity:2}),1000,200)).toMatchObject({lineDiscounts:[1000]});});
  it('rejects a penny below either threshold and excludes unknown or repriced lines',()=>{expect(quote(cart({...old,unitPrice:4499}),500,100)).toMatchObject({ok:false});expect(quote(cart(old,{...old,unitPrice:4499}),1000,200)).toMatchObject({ok:false});expect(quote(cart({...old,variant:'unknown'}),500,100)).toMatchObject({ok:false});});
  it('ignores bundles and House in mixed baskets and never crosses a floor',()=>{expect(quote(cart(pack,old,house),500,100)).toMatchObject({lineDiscounts:[0,500,0]});expect(quote(cart(house,old),1000,200)).toMatchObject({ok:false});expect(quote(cart(ident,old),1000,200)).toMatchObject({lineDiscounts:[800,200]});expect(quote(cart(house),500,100)).toMatchObject({ok:false});});
  it('rejects other promotions, markdowns, invalid balances, amounts, currency and gift cards',()=>{for(const v of [499,501,1500])expect(quote(cart(ident),v,500)).toMatchObject({reason:'amount'});expect(quote(cart(old),500,99)).toMatchObject({reason:'balance'});expect(quote({...cart(old),otherPromotion:true},500,100)).toMatchObject({reason:'promotion'});expect(quote(cart({...old,compareAt:5000}),500,100)).toMatchObject({ok:false});expect(quote(cart({...ident,merchandise:false}),500,100)).toMatchObject({ok:false});expect(()=>quote({...cart(old),currency:'USD'},500,100)).toThrow();});
  it('calculates actual paid earnings per unit then rounds only once',()=>{expect(pendingPoints(cart(old,old),'Bronze',[4000,4000])).toBe(71);expect(pendingPoints(cart(ident),'Silver',[4500])).toBe(54);expect(pendingPoints({...cart(ident),otherPromotion:true},'VIP Royal',[4250])).toBe(0);expect(pendingPoints(cart({...ident,variant:'unknown'}),'Bronze',[5000])).toBe(0);expect(pendingPoints(cart({...ident,quantity:3}),'Bronze',[15000])).toBe(150);expect(()=>pendingPoints(cart(ident),'Bronze',[5001])).toThrow();});
});
