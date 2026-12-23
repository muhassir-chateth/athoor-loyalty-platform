/**
 * Test double for Shopify inventory with the semantics the bottle pool relies on:
 *   - checkout is atomic per item and refuses when available < quantity (DENY);
 *   - an order moves units available → committed; dispatch removes them from on_hand;
 *   - cancellation with restock returns committed → available; a restocked return adds to on_hand;
 *   - writes are compare-and-set on `available` and idempotent by key;
 *   - faults can be injected (lost request, lost response, throttling).
 *
 * `realBottles` is the ground truth the shop physically holds; every mutation checks
 * the safety invariant (advertised + tied-up bottles ≤ real bottles, per fragrance)
 * and records any violation, so a test fails if an intermediate state oversells.
 */
import { CATALOGUE, FRAGRANCES, OPTION_BY_KEY, zeroByFragrance, type ByFragrance } from "../inventory/model.js";
import type { InventoryGateway, SetAvailable, SetOutcome, Snapshot } from "../inventory/gateway.js";

interface Item { available: number; committed: number; reserved: number; onHand: number; tracked: boolean; deny: boolean }
interface Order { id: string; key: string; qty: number; state: "open" | "fulfilled" | "cancelled" }
export type Fault = "lost_request" | "lost_response" | "throttle";

export class FakeInventoryShopify implements InventoryGateway {
  items = new Map<string, Item>();
  orders = new Map<string, Order>();
  realBottles: ByFragrance = zeroByFragrance();
  violations: string[] = [];
  writes: Array<{ key: string; from: number; to: number; outcome: string }> = [];
  private idem = new Map<string, SetOutcome>();
  faults: Fault[] = [];
  snapshotFault: Error | null = null;
  private seq = 0;
  /** Yield points let concurrent "customers" interleave with the rebalancer. */
  yieldFn: () => Promise<void> = () => new Promise((r) => setImmediate(r));

  constructor(available: Record<string, number>, real: ByFragrance) {
    for (const o of CATALOGUE) this.items.set(o.key, { available: available[o.key] ?? 0, committed: 0, reserved: 0, onHand: available[o.key] ?? 0, tracked: true, deny: true });
    this.realBottles = { ...real };
    this.check("init");
  }
  private itemId(key: string) { return "gid://shopify/InventoryItem/" + (CATALOGUE.findIndex((o) => o.key === key) + 1); }
  private keyOf(itemId: string) { return CATALOGUE[Number(itemId.split("/").pop()) - 1]!.key; }

  check(where: string): void {
    const tied = zeroByFragrance(), adv = zeroByFragrance();
    for (const o of CATALOGUE) { const it = this.items.get(o.key)!;
      for (const f of FRAGRANCES) { const b = o.bottles[f] ?? 0; adv[f] += Math.max(0, it.available) * b; tied[f] += (it.committed + it.reserved) * b; } }
    for (const f of FRAGRANCES) if (adv[f] + tied[f] > this.realBottles[f]) this.violations.push(`${where}: ${f} advertised ${adv[f]} + tied ${tied[f]} > real ${this.realBottles[f]}`);
  }

  async snapshot(): Promise<Snapshot> {
    await this.yieldFn();
    if (this.snapshotFault) throw this.snapshotFault;
    const options: Snapshot["options"] = {}; const problems: string[] = [];
    for (const o of CATALOGUE) { const it = this.items.get(o.key)!;
      if (!it.tracked) problems.push(`${o.sku} is not tracked`); if (!it.deny) problems.push(`${o.sku} continues selling when out of stock`);
      options[o.key] = { variantId: "v" + o.key, inventoryItemId: this.itemId(o.key), available: it.available, onHand: it.onHand }; }
    const at = new Date();
    await this.yieldFn();
    return { at, options, problems };
  }

  async setAvailable(w: SetAvailable): Promise<SetOutcome> {
    await this.yieldFn();
    const fault = this.faults.shift();
    if (fault === "throttle" || fault === "lost_request") throw new Error(fault);
    const prior = this.idem.get(w.idempotencyKey);
    let outcome: SetOutcome;
    if (prior) outcome = prior;
    else {
      const key = this.keyOf(w.inventoryItemId); const it = this.items.get(key)!;
      if (it.available !== w.from) outcome = "stale";
      else { it.onHand += w.to - it.available; it.available = w.to; outcome = "applied"; this.check(`write ${key} ${w.from}->${w.to}`); }
      this.idem.set(w.idempotencyKey, outcome);
      this.writes.push({ key, from: w.from, to: w.to, outcome });
    }
    await this.yieldFn();
    if (fault === "lost_response") throw new Error("lost_response");
    return outcome;
  }

  /** A customer checkout. Returns the order id, or null when Shopify refuses (sold out). */
  checkout(key: string, qty = 1): string | null {
    const it = this.items.get(key)!;
    if (it.deny && it.available < qty) return null;
    it.available -= qty; it.committed += qty;
    const id = "o" + ++this.seq; this.orders.set(id, { id, key, qty, state: "open" });
    this.check("checkout " + key); return id;
  }
  /** Draft-order style reservation (available → reserved). */
  reserve(key: string, qty = 1): boolean { const it = this.items.get(key)!; if (it.available < qty) return false; it.available -= qty; it.reserved += qty; this.check("reserve"); return true; }
  release(key: string, qty = 1): void { const it = this.items.get(key)!; it.reserved -= qty; it.available += qty; this.check("release"); }
  fulfil(id: string): void {
    const o = this.orders.get(id)!; if (o.state !== "open") return; const it = this.items.get(o.key)!;
    it.committed -= o.qty; it.onHand -= o.qty; o.state = "fulfilled";
    for (const f of FRAGRANCES) this.realBottles[f] -= (OPTION_BY_KEY.get(o.key)!.bottles[f] ?? 0) * o.qty;
    this.check("fulfil");
  }
  cancel(id: string, restock: boolean): void {
    const o = this.orders.get(id)!; if (o.state !== "open") return; const it = this.items.get(o.key)!;
    it.committed -= o.qty; if (restock) it.available += o.qty; else it.onHand -= o.qty; o.state = "cancelled";
    this.check("cancel");
  }
  /** A fulfilled order comes back; with restock the bottles return to on_hand (and physically to the shelf). */
  returnRestock(id: string, qty: number): void {
    const o = this.orders.get(id)!; const it = this.items.get(o.key)!;
    it.available += qty; it.onHand += qty;
    for (const f of FRAGRANCES) this.realBottles[f] += (OPTION_BY_KEY.get(o.key)!.bottles[f] ?? 0) * qty;
    this.check("return");
  }
  /** Someone edits stock in Shopify admin (not real bottles). */
  manualSet(key: string, available: number): void { const it = this.items.get(key)!; it.onHand += available - it.available; it.available = available; }
  available(key: string): number { return this.items.get(key)!.available; }
  availableAll(): Record<string, number> { return Object.fromEntries(CATALOGUE.map((o) => [o.key, this.items.get(o.key)!.available])); }
}
