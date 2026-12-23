import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { CATALOGUE, DEFAULT_RULES, FRAGRANCES, allocate, bottlesOf, plan, reconcile, type ByFragrance, type PoolRules } from "./model.js";
import { InMemoryInventoryStore } from "./store.js";
import { runRebalance, type RebalanceDeps } from "./rebalancer.js";
import { InventoryPoolService, claimsFromRefund, demandFromOrder } from "./service.js";
import { FakeInventoryShopify } from "../testing/fakeInventoryShopify.js";

const COUNT: ByFragrance = { GDA: 27, OLM: 21, IDE: 26 };
/** The approved temporary allocation now live in production. */
const TEMP = { "GDA-1": 15, "GDA-2": 3, "GDA-3": 1, "OLM-1": 9, "OLM-2": 3, "OLM-3": 1, "IDE-1": 14, "IDE-2": 3, "IDE-3": 1, HOUSE: 3 };
const ACTIVE: PoolRules = { ...structuredClone(DEFAULT_RULES), paused: false };

async function setup(opts: { available?: Record<string, number>; real?: ByFragrance; rules?: PoolRules } = {}) {
  const shop = new FakeInventoryShopify(opts.available ?? TEMP, opts.real ?? COUNT);
  const store = new InMemoryInventoryStore();
  store.rules = structuredClone(opts.rules ?? ACTIVE);
  const queued: string[] = [];
  const deps: RebalanceDeps = { store, gateway: shop };
  const svc = new InventoryPoolService({ ...deps, enqueueRebalance: async (t) => { queued.push(t); }, leaseWaitMs: 2000 });
  await svc.seed(opts.real ?? COUNT, "owner", "physical count 23 Dec");
  return { shop, store, deps, svc, queued, run: (t = "test") => runRebalance(deps, t) };
}
const advertisedBottles = (shop: FakeInventoryShopify) => bottlesOf(shop.availableAll());

describe("allocation rules", () => {
  it("default rules reproduce the owner-approved split of the 74 bottles", () => {
    expect(allocate(COUNT, ACTIVE)).toEqual(TEMP);
    expect(bottlesOf(TEMP)).toEqual(COUNT);
  });
  it("property: the split always uses exactly the free bottles, never more, and never negative units", () => {
    const rulesArb = fc.record({ reserve: fc.nat(10), low: fc.nat(12), t2: fc.nat(6), t3: fc.nat(4), th: fc.nat(6), cover: fc.nat(30) });
    fc.assert(fc.property(fc.record({ GDA: fc.nat(200), OLM: fc.nat(200), IDE: fc.nat(200) }), rulesArb, fc.dictionary(fc.constantFrom(...CATALOGUE.map((o) => o.key)), fc.nat(100)), (free, r, sold) => {
      const rules = structuredClone(ACTIVE);
      rules.singlesReserve = { GDA: r.reserve, OLM: r.reserve, IDE: r.reserve }; rules.lowStockBottles = r.low; rules.demand.coverDays = r.cover;
      for (const k of Object.keys(rules.pools)) rules.pools[k] = { enabled: true, target: k === "HOUSE" ? r.th : k.endsWith("-2") ? r.t2 : r.t3, max: 10 };
      const t = allocate(free, rules, sold);
      expect(bottlesOf(t)).toEqual(free);
      for (const v of Object.values(t)) expect(v >= 0 && Number.isInteger(v)).toBe(true);
      for (const [k, v] of Object.entries(t)) if (!k.endsWith("-1")) expect(v).toBeLessThanOrEqual(10);
    }), { numRuns: 400 });
  });
  it("below the low-stock threshold a fragrance's packs and the House Collection go back to singles", () => {
    const t = allocate({ GDA: 5, OLM: 21, IDE: 26 }, ACTIVE);
    expect(t["GDA-2"]).toBe(0); expect(t["GDA-3"]).toBe(0); expect(t.HOUSE).toBe(0); expect(t["GDA-1"]).toBe(5);
    expect(t["OLM-2"]).toBe(3);
  });
  it("demand raises a pack's pool up to its maximum", () => {
    expect(allocate(COUNT, ACTIVE, { "GDA-2": 12 })["GDA-2"]).toBe(6);
  });
  it("refunds without restock and unexplained increases never create bottles", () => {
    const r = reconcile({ physical: COUNT, quarantined: { GDA: 0, OLM: 0, IDE: 0 }, baselines: TEMP, levels: Object.fromEntries(Object.entries(TEMP).map(([k, v]) => [k, { available: k === "GDA-2" ? v + 5 : v, onHand: k === "GDA-2" ? v + 5 : v }])), claims: [] });
    expect(r.physical).toEqual(COUNT); expect(r.unexplained.GDA).toBe(10); expect(r.quarantined.GDA).toBe(10);
  });
  it("the plan refuses to advertise more than physical minus committed", () => {
    const levels = Object.fromEntries(CATALOGUE.map((o) => [o.key, { available: 0, onHand: 0 }]));
    levels["GDA-2"] = { available: 0, onHand: 14 }; // 28 bottles committed against 27 physical
    const p = plan(COUNT, levels, ACTIVE);
    expect(p.oversubscribed).toContain("GDA"); expect(p.targets["GDA-1"]).toBe(0); expect(p.targets.HOUSE).toBe(0);
  });
});

describe("rebalancer", () => {
  it("seeded from the live temporary allocation, the first run changes nothing", async () => {
    const { shop, run } = await setup();
    const r = await run();
    expect(r.outcome).toBe("settled"); expect(r.writes).toBe(0); expect(shop.availableAll()).toEqual(TEMP);
  });

  it("a Buy 2 sale refills the Buy 2 pool from singles: donor shrink is confirmed before the recipient grows", async () => {
    const { shop, store, run } = await setup();
    const id = shop.checkout("GDA-2"); expect(id).not.toBeNull();
    const r = await run();
    expect(r.outcome).toBe("settled");
    expect(shop.available("GDA-2")).toBe(3); expect(shop.available("GDA-1")).toBe(13);
    const order = shop.writes.map((w) => w.key + ":" + (w.to > w.from ? "grow" : "shrink"));
    expect(order).toEqual(["GDA-1:shrink", "GDA-2:grow"]);
    expect(shop.violations).toEqual([]);
    shop.fulfil(id!); await run();
    expect(store.physical.GDA).toBe(25); expect(shop.violations).toEqual([]);
  });

  it("House Collection deducts one bottle of each fragrance", async () => {
    const { shop, store, run } = await setup();
    const id = shop.checkout("HOUSE")!; await run(); shop.fulfil(id); await run();
    expect(store.physical).toEqual({ GDA: 26, OLM: 20, IDE: 25 });
    expect(advertisedBottles(shop)).toEqual({ GDA: 26, OLM: 20, IDE: 25 });
  });

  it("simultaneous orders on different options can never oversell, even while a rebalance is writing", async () => {
    for (let seed = 1; seed <= 25; seed++) {
      const small = { GDA: 9, OLM: 7, IDE: 8 };
      const { shop, run } = await setup({ available: allocate(small, ACTIVE), real: small });
      let rnd = seed; const next = () => (rnd = (rnd * 48271) % 2147483647) / 2147483647;
      const keys = CATALOGUE.map((o) => o.key);
      const customers = Array.from({ length: 40 }, async () => {
        await new Promise((r) => setTimeout(r, Math.floor(next() * 20)));
        const id = shop.checkout(keys[Math.floor(next() * keys.length)]!);
        if (id && next() < 0.5) shop.fulfil(id);
      });
      const runs = Array.from({ length: 6 }, async (_, i) => { await new Promise((r) => setTimeout(r, i * 4)); return run("race"); });
      await Promise.all([...customers, ...runs]);
      await run("final");
      expect(shop.violations, "seed " + seed).toEqual([]);
    }
  });

  it("a checkout landing between plan and write makes the write stale; the run re-plans instead of overwriting", async () => {
    const { shop, deps } = await setup();
    shop.checkout("GDA-2");
    let raced = false;
    const r = await runRebalance({ ...deps, beforeWrite: (w) => { if (!raced && w.key === "GDA-1") { raced = true; shop.checkout("GDA-1"); } } }, "t");
    expect(r.outcome).toBe("settled");
    expect(shop.writes.some((w) => w.outcome === "stale")).toBe(true);
    expect(shop.available("GDA-1")).toBe(12); expect(shop.available("GDA-2")).toBe(3);
    expect(shop.violations).toEqual([]);
  });

  it("checkout reservations (draft orders) count as tied-up stock", async () => {
    const { shop, run } = await setup();
    expect(shop.reserve("OLM-1", 2)).toBe(true);
    await run();
    expect(advertisedBottles(shop).OLM).toBe(19); expect(shop.violations).toEqual([]);
    shop.release("OLM-1", 2); await run();
    expect(advertisedBottles(shop).OLM).toBe(21);
  });

  it("interrupted before the write: the pending intent is re-sent once by the next run", async () => {
    const { shop, store, deps, run } = await setup();
    shop.checkout("IDE-2");
    const r1 = await runRebalance({ ...deps, beforeWrite: (w) => { if (w.phase === "shrink") throw new Error("crash"); } }, "t");
    expect(r1.outcome).toBe("error");
    expect((await store.pendingIntents()).length).toBe(1);
    const r2 = await run();
    expect(r2.outcome).toBe("settled");
    expect(await store.pendingIntents()).toEqual([]);
    expect(shop.available("IDE-2")).toBe(3); expect(shop.available("IDE-1")).toBe(12);
    expect(store.quarantined).toEqual({ GDA: 0, OLM: 0, IDE: 0 }); expect(shop.violations).toEqual([]);
  });

  it("interrupted after Shopify applied a write but before we saw the reply: idempotent replay, no double count", async () => {
    const { shop, store, run } = await setup();
    shop.checkout("OLM-3");
    shop.faults.push("lost_response", "lost_response", "lost_response"); // every retry of the first write loses its reply
    const r1 = await run();
    expect(r1.outcome).toBe("error");
    expect(shop.writes.filter((w) => w.outcome === "applied").length).toBe(1);
    const r2 = await run();
    expect(r2.outcome).toBe("settled");
    expect(store.quarantined).toEqual({ GDA: 0, OLM: 0, IDE: 0 });
    expect(store.physical.OLM).toBe(21); expect(advertisedBottles(shop).OLM).toBe(18); // 3 bottles committed to the order
    expect(shop.violations).toEqual([]);
  });

  it("throttling and transient API failures are retried; a failed snapshot writes nothing", async () => {
    const { shop, run } = await setup();
    shop.checkout("GDA-3"); shop.faults.push("throttle");
    expect((await run()).outcome).toBe("settled"); expect(shop.available("GDA-3")).toBe(1);
    shop.snapshotFault = new Error("502"); shop.checkout("GDA-3");
    const before = shop.writes.length; const r = await run();
    expect(r.outcome).toBe("error"); expect(shop.writes.length).toBe(before);
    shop.snapshotFault = null; expect((await run()).outcome).toBe("settled");
  });

  it("refund without restock changes nothing; cancellation with restock frees the bottles", async () => {
    const { shop, store, svc, run } = await setup();
    const a = shop.checkout("GDA-1")!; await run(); shop.fulfil(a); await run();
    await svc.onWebhook({ topic: "refunds/create", payload: { id: 1, refund_line_items: [{ id: 11, quantity: 1, restock_type: "no_restock", line_item: { sku: "MAL-GDA-50ML" } }] } });
    await run(); expect(store.physical.GDA).toBe(26);
    const b = shop.checkout("GDA-2")!; await run(); shop.cancel(b, true); await run();
    expect(store.physical.GDA).toBe(26); expect(advertisedBottles(shop).GDA).toBe(26);
  });

  it("returns restocked in Shopify restore bottles, in either webhook order, and duplicates count once", async () => {
    for (const order of ["webhook_first", "sweep_first"] as const) {
      const { shop, store, svc, run } = await setup();
      const id = shop.checkout("IDE-2")!; await run(); shop.fulfil(id); await run();
      expect(store.physical.IDE).toBe(24);
      shop.returnRestock(id, 1);
      const refund = { topic: "refunds/create", payload: { id: 5, refund_line_items: [{ id: 51, quantity: 1, restock_type: "return", line_item: { sku: "MAL-IDE-50ML-X2" } }] } };
      if (order === "webhook_first") { await svc.onWebhook(refund); await svc.onWebhook(refund); await run(); }
      else { await run(); expect(store.quarantined.IDE).toBe(2); await svc.onWebhook(refund); await svc.onWebhook(refund); await run(); }
      expect(store.physical.IDE, order).toBe(26); expect(store.quarantined.IDE, order).toBe(0);
      expect(advertisedBottles(shop).IDE, order).toBe(26); expect(shop.violations, order).toEqual([]);
    }
  });

  it("a stock edit made directly in Shopify admin is quarantined and taken off sale, then can be accepted", async () => {
    const { shop, store, svc, run } = await setup();
    shop.manualSet("OLM-2", 10); // +7 units = +14 bottles that do not exist
    const r = await run();
    expect(r.outcome).toBe("settled");
    expect(store.physical.OLM).toBe(21); expect(store.quarantined.OLM).toBe(14);
    expect(advertisedBottles(shop).OLM).toBe(21);
    expect((await store.activeAlerts()).some((a) => a.key === "quarantine:OLM")).toBe(true);
    await svc.resolveQuarantine({ fragrance: "OLM", action: "discard", bottles: 14, reason: "typo in admin" }, "owner", "k1");
    await run(); expect(store.quarantined.OLM).toBe(0);
    expect((await store.activeAlerts()).some((a) => a.key === "quarantine:OLM")).toBe(false);
  });

  it("owner stock take and adjustments go through the ledger and are idempotent per request", async () => {
    const { shop, store, svc, run } = await setup();
    await svc.adjust({ fragrance: "GDA", mode: "add", bottles: 12, reason: "supplier delivery" }, "owner", "delivery-1");
    await svc.adjust({ fragrance: "GDA", mode: "add", bottles: 12, reason: "supplier delivery" }, "owner", "delivery-1");
    await svc.adjust({ fragrance: "OLM", mode: "set", bottles: 20, reason: "stock take" }, "owner", "take-1");
    await run();
    expect(store.physical).toEqual({ GDA: 39, OLM: 20, IDE: 26 });
    shop.realBottles.GDA += 12; shop.realBottles.OLM -= 1;
    expect(advertisedBottles(shop)).toEqual({ GDA: 39, OLM: 20, IDE: 26 });
    for (const f of FRAGRANCES) expect(store.ledger.filter((e) => e.fragrance === f).reduce((t, e) => t + e.physicalDelta, 0)).toBe(store.physical[f]);
  });

  it("an owner decrease shrinks Shopify's pools BEFORE the lower count is recorded", async () => {
    const { shop, store, svc, deps } = await setup();
    const seen: number[] = []; // recorded count at the moment of each Shopify write
    const gw = deps.gateway;
    (svc as unknown as { deps: RebalanceDeps }).deps.gateway = { snapshot: () => gw.snapshot(), setAvailable: async (w) => { seen.push(store.physical.GDA); return gw.setAvailable(w); } };
    shop.realBottles.GDA -= 3; // three bottles broke; the owner records it
    await svc.adjust({ fragrance: "GDA", mode: "remove", bottles: 3, reason: "broken" }, "owner", "brk-1");
    expect(store.physical.GDA).toBe(24);
    expect(advertisedBottles(shop).GDA).toBeLessThanOrEqual(24); // already fits, no rebalance needed
    expect(seen.length).toBeGreaterThan(0); expect(seen.every((n) => n === 27)).toBe(true); // writes happened before the record changed
    expect(shop.violations.filter((v) => !v.startsWith("init"))).toEqual([]);
  });

  it("an owner adjustment waits for a running rebalance (one writer at a time)", async () => {
    const { store, svc, deps } = await setup();
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const running = runRebalance({ ...deps, gateway: { snapshot: async () => { await gate; return deps.gateway.snapshot(); }, setAvailable: (w) => deps.gateway.setAvailable(w) } }, "slow");
    await new Promise((r) => setTimeout(r, 5));
    const adj = svc.adjust({ fragrance: "IDE", mode: "remove", bottles: 1, reason: "damaged" }, "owner", "dmg-1");
    await new Promise((r) => setTimeout(r, 300));
    expect(store.physical.IDE).toBe(26); // still waiting for the lease
    release(); await running; await adj;
    expect(store.physical.IDE).toBe(25);
  });

  it("a run whose lease expired cannot write its reconciliation", async () => {
    let t = 1_000_000; const store = new InMemoryInventoryStore(() => t);
    expect(await store.acquireLease("a", 1000)).toBe(true);
    t += 2000; expect(await store.acquireLease("b", 1000)).toBe(true);
    await expect(store.addIntent("a", { id: "x", runId: "a", optionKey: "GDA-1", inventoryItemId: "i", phase: "grow", from: 0, to: 1, status: "pending", createdAt: new Date() })).rejects.toThrow("lease");
  });

  it("untracked or continue-selling options stop all writes", async () => {
    const { shop, run } = await setup();
    shop.items.get("GDA-3")!.tracked = false; shop.checkout("GDA-2");
    const before = shop.writes.length; const r = await run();
    expect(r.outcome).toBe("catalogue_invalid"); expect(shop.writes.length).toBe(before);
  });

  it("paused: stock is still tracked, nothing is written", async () => {
    const { shop, store, run } = await setup({ rules: { ...structuredClone(ACTIVE), paused: true } });
    const id = shop.checkout("GDA-2")!; shop.fulfil(id);
    const r = await run(); expect(r.outcome).toBe("paused"); expect(shop.writes.length).toBe(0); expect(store.physical.GDA).toBe(25);
  });

  it("low stock: alerts, and packs drain to singles", async () => {
    const small = { GDA: 5, OLM: 21, IDE: 26 };
    const { shop, store, run } = await setup({ available: allocate(small, ACTIVE), real: small });
    await run();
    expect(shop.available("GDA-2")).toBe(0); expect(shop.available("HOUSE")).toBe(0); expect(shop.available("GDA-1")).toBe(5);
    expect((await store.activeAlerts()).map((a) => a.key)).toContain("low_stock:GDA");
  });

  it("webhook parsing: only restocked refund lines become claims; demand is per line", () => {
    expect(claimsFromRefund({ refund_line_items: [{ id: 1, quantity: 1, restock_type: "return", line_item: { sku: "MAL-HOUSE-3X50ML" } }, { id: 2, quantity: 1, restock_type: "no_restock", line_item: { sku: "MAL-GDA-50ML" } }, { id: 3, quantity: 1, restock_type: "cancel", line_item: { sku: "MAL-GDA-50ML" } }] as never }))
      .toEqual([{ sourceKey: "refund_line:1", fragrance: "GDA", bottles: 1 }, { sourceKey: "refund_line:1", fragrance: "OLM", bottles: 1 }, { sourceKey: "refund_line:1", fragrance: "IDE", bottles: 1 }]);
    expect(demandFromOrder({ line_items: [{ id: 9, sku: "MAL-OLM-50ML-X3", quantity: 2 }, { id: 10, sku: "OTHER", quantity: 1 }] } as never).map((d) => [d.optionKey, d.units])).toEqual([["OLM-3", 2]]);
  });

  it("property: random orders, dispatches, cancellations, returns and runs never oversell and the count matches reality", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.tuple(fc.nat(5), fc.nat(9), fc.boolean()), { minLength: 5, maxLength: 60 }), async (ops) => {
      const small = { GDA: 12, OLM: 10, IDE: 11 };
      const { shop, store, svc, run } = await setup({ available: allocate(small, ACTIVE), real: small });
      const open: string[] = [], done: string[] = []; let line = 0;
      for (const [op, k, flag] of ops) {
        const key = CATALOGUE[k]!.key;
        if (op === 0 || op === 1) { const id = shop.checkout(key); if (id) open.push(id); }
        else if (op === 2 && open.length) { const id = open.shift()!; shop.fulfil(id); done.push(id); }
        else if (op === 3 && open.length) shop.cancel(open.pop()!, flag);
        else if (op === 4 && done.length) { const id = done.shift()!; const o = shop.orders.get(id)!; shop.returnRestock(id, 1);
          await svc.onWebhook({ topic: "refunds/create", payload: { id: ++line, refund_line_items: [{ id: "r" + line, quantity: 1, restock_type: "return", line_item: { sku: CATALOGUE.find((c) => c.key === o.key)!.sku } }] } }); }
        else await run();
      }
      await run(); await run();
      expect(shop.violations).toEqual([]);
      // cancellations without restock are written off by Shopify, so the record may be lower than the shelf, never higher
      for (const f of FRAGRANCES) expect(store.physical[f]).toBeLessThanOrEqual(shop.realBottles[f]);
      expect(store.quarantined).toEqual({ GDA: 0, OLM: 0, IDE: 0 });
    }), { numRuns: 120 });
  });
});
