/**
 * Bottle pool on real Postgres: fencing, row locking across connections ("instances"),
 * idempotent claims, append-only ledger, and the end-to-end scenarios.
 * Runs when INVENTORY_TEST_DATABASE_URL points at a throwaway, fully migrated database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { CATALOGUE, DEFAULT_RULES, FRAGRANCES, allocate, bottlesOf, type ByFragrance } from "./model.js";
import { PgInventoryStore } from "./pgStore.js";
import { runRebalance } from "./rebalancer.js";
import { InventoryPoolService } from "./service.js";
import { FakeInventoryShopify } from "../testing/fakeInventoryShopify.js";

const url = process.env.INVENTORY_TEST_DATABASE_URL;
const d = url ? describe : describe.skip;
const COUNT: ByFragrance = { GDA: 27, OLM: 21, IDE: 26 };
const ACTIVE = { ...structuredClone(DEFAULT_RULES), paused: false };

d("bottle pool on Postgres", () => {
  let poolA: pg.Pool, poolB: pg.Pool;
  beforeAll(() => { poolA = new pg.Pool({ connectionString: url, max: 8 }); poolB = new pg.Pool({ connectionString: url, max: 8 }); });
  afterAll(async () => { await poolA?.end(); await poolB?.end(); });
  beforeEach(async () => {
    await poolA.query(`TRUNCATE inventory_ledger, inventory_restock_claim, inventory_write_intent, inventory_demand, inventory_run, inventory_alert, inventory_option_baseline`);
    await poolA.query(`UPDATE inventory_fragrance SET physical_bottles = 0, quarantined_bottles = 0`);
    await poolA.query(`UPDATE inventory_pool_state SET seeded = false, rules = $1, rules_version = 1, requested_at = NULL, lease_holder = NULL, lease_expires_at = NULL`, [JSON.stringify(ACTIVE)]);
  });
  async function setup(real: ByFragrance = COUNT) {
    const shop = new FakeInventoryShopify(allocate(real, ACTIVE), real);
    const storeA = new PgInventoryStore(poolA), storeB = new PgInventoryStore(poolB);
    const svc = new InventoryPoolService({ store: storeA, gateway: shop, enqueueRebalance: async () => {}, leaseWaitMs: 10_000 });
    await svc.seed(real, "owner", "count");
    return { shop, storeA, storeB, svc, runA: () => runRebalance({ store: storeA, gateway: shop }, "A"), runB: () => runRebalance({ store: storeB, gateway: shop }, "B") };
  }
  const ledgerSums = async () => Object.fromEntries((await poolA.query(`SELECT fragrance, SUM(physical_delta)::int AS p, SUM(quarantine_delta)::int AS q FROM inventory_ledger GROUP BY fragrance`)).rows.map((r) => [r.fragrance, [r.p, r.q]]));

  it("seeds from the physical count and the first run makes no writes", async () => {
    const { shop, storeA, runA } = await setup();
    expect((await runA()).outcome).toBe("settled"); expect(shop.writes).toEqual([]);
    expect((await storeA.load()).physical).toEqual(COUNT);
  });

  it("two instances racing: one writer at a time, customers never oversold, count follows dispatches", async () => {
    const { shop, storeA, runA, runB } = await setup({ GDA: 10, OLM: 9, IDE: 8 });
    const keys = CATALOGUE.map((o) => o.key); let i = 0;
    const customers = Array.from({ length: 30 }, async (_, n) => { await new Promise((r) => setTimeout(r, n * 3)); const id = shop.checkout(keys[(i++ * 7) % keys.length]!); if (id && n % 2) shop.fulfil(id); });
    const runs = Array.from({ length: 10 }, async (_, n) => { await new Promise((r) => setTimeout(r, n * 9)); return n % 2 ? runA() : runB(); });
    const results = await Promise.all([...runs, ...customers]);
    await runA();
    expect(shop.violations).toEqual([]);
    expect(results.filter((r) => r && (r as { outcome: string }).outcome === "busy").length).toBeGreaterThan(0);
    const rec = await storeA.load();
    for (const f of FRAGRANCES) expect(rec.physical[f]).toBe(shop.realBottles[f]);
    const sums = await ledgerSums(); for (const f of FRAGRANCES) expect(sums[f]![0]).toBe(rec.physical[f]);
  });

  it("an expired lease is fenced: the old holder's writes are rejected", async () => {
    const { storeA, storeB } = await setup();
    expect(await storeA.acquireLease("11111111-1111-1111-1111-111111111111", 60_000)).toBe(true);
    expect(await storeB.acquireLease("22222222-2222-2222-2222-222222222222", 60_000)).toBe(false);
    await poolA.query(`UPDATE inventory_pool_state SET lease_expires_at = now() - interval '1 second'`);
    expect(await storeB.acquireLease("22222222-2222-2222-2222-222222222222", 60_000)).toBe(true);
    await expect(storeA.addIntent("11111111-1111-1111-1111-111111111111", { id: "33333333-3333-3333-3333-333333333333", runId: "11111111-1111-1111-1111-111111111111", optionKey: "GDA-1", inventoryItemId: "x", phase: "grow", from: 0, to: 1, status: "pending", createdAt: new Date() })).rejects.toThrow("lease");
    expect((await poolA.query(`SELECT count(*)::int AS n FROM inventory_write_intent`)).rows[0].n).toBe(0);
  });

  it("duplicate refund webhooks delivered concurrently to both instances restock once", async () => {
    const { shop, storeA, storeB, runA } = await setup();
    const id = shop.checkout("HOUSE")!; await runA(); shop.fulfil(id); await runA();
    shop.returnRestock(id, 1);
    await runA(); // the sweep sees the restock before the webhook: quarantined
    expect((await storeA.load()).quarantined).toEqual({ GDA: 1, OLM: 1, IDE: 1 });
    const claim = [{ sourceKey: "refund_line:77", fragrance: "GDA" as const, bottles: 1 }, { sourceKey: "refund_line:77", fragrance: "OLM" as const, bottles: 1 }, { sourceKey: "refund_line:77", fragrance: "IDE" as const, bottles: 1 }];
    const n = await Promise.all([storeA.recordClaims(claim), storeB.recordClaims(claim), storeA.recordClaims(claim), storeB.recordClaims(claim)]);
    expect(n.reduce((a, b) => a + b, 0)).toBe(3);
    await runA();
    const rec = await storeA.load();
    expect(rec.physical).toEqual(COUNT); expect(rec.quarantined).toEqual({ GDA: 0, OLM: 0, IDE: 0 });
    expect(bottlesOf(shop.availableAll())).toEqual(COUNT); expect(shop.violations).toEqual([]);
  });

  it("the ledger is append-only and owner requests are idempotent by key", async () => {
    const { svc } = await setup();
    await svc.adjust({ fragrance: "OLM", mode: "remove", bottles: 2, reason: "damaged in transit" }, "owner", "dmg-77");
    await svc.adjust({ fragrance: "OLM", mode: "remove", bottles: 2, reason: "damaged in transit" }, "owner", "dmg-77");
    expect((await ledgerSums()).OLM![0]).toBe(19);
    await expect(poolA.query(`UPDATE inventory_ledger SET physical_delta = 0`)).rejects.toThrow("append-only");
    await expect(poolA.query(`DELETE FROM inventory_ledger`)).rejects.toThrow("append-only");
  });

  it("a crash after Shopify applied a write is resolved on restart without double counting", async () => {
    const { shop, storeA, runA } = await setup();
    shop.checkout("OLM-2");
    shop.faults.push("lost_response", "lost_response", "lost_response");
    expect((await runA()).outcome).toBe("error");
    expect((await storeA.pendingIntents()).length).toBe(1);
    expect((await runA()).outcome).toBe("settled");
    const rec = await storeA.load();
    expect(rec.quarantined).toEqual({ GDA: 0, OLM: 0, IDE: 0 }); expect(rec.physical).toEqual(COUNT);
    expect(shop.available("OLM-2")).toBe(3); expect(shop.violations).toEqual([]);
  });

  it("rules are versioned (no lost update) and invalid stored rules fall back to paused defaults", async () => {
    const { svc, storeA } = await setup();
    const v = (await storeA.load()).rulesVersion;
    await svc.setRules({ ...ACTIVE, alertBottles: 8 }, v, "owner");
    await expect(svc.setRules({ ...ACTIVE, alertBottles: 9 }, v, "owner")).rejects.toThrow("changed");
    await poolA.query(`UPDATE inventory_pool_state SET rules = '{"paused": false}'`);
    expect((await storeA.load()).rules.paused).toBe(true);
  });
});
