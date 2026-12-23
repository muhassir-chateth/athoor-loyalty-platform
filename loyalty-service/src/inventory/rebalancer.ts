/**
 * The bottle-pool rebalancer: one serialised run that brings Shopify's pools in
 * line with the authoritative physical count.
 *
 * Order of every run (all under the durable lease):
 *   1. Resolve write intents left pending by an interrupted run.
 *   2. Read Shopify, refuse to write if any option is untracked/continue-selling.
 *   3. Reconcile (fulfilments lower the count; increases need a restock claim).
 *   4. Plan targets from free bottles and the allocation rules.
 *   5. SHRINK donor pools (compare-and-set), confirm, then re-read and re-plan.
 *   6. Only when a fresh plan needs no shrink, GROW recipient pools.
 * Steps 5–6 mean recipient pools are never increased until the donor reductions
 * are confirmed, so advertised bottles never exceed physical bottles, even part
 * way through. A checkout that lands mid-run makes the next write "stale"; the run
 * then re-reads and re-plans instead of overwriting.
 *
 * Recovery of a pending intent re-sends the same idempotent write. If Shopify will
 * not confirm it, a shrink is assumed applied and a grow assumed not applied: both
 * guesses can only make a later reconciliation see MORE stock than expected, which
 * is quarantined, never sold, so a wrong guess cannot oversell or silently lose
 * the count.
 */
import { randomUUID } from "node:crypto";
import { CATALOGUE, FRAGRANCES, FRAGRANCE_NAMES, InvariantError, plan as makePlan, reconcile, type ByFragrance, type OptionLevel, type Plan } from "./model.js";
import type { InventoryGateway, Snapshot } from "./gateway.js";
import { LeaseLostError, newRunId, type Alert, type InventoryStore, type RunRecord, type WriteIntent } from "./store.js";

export const LEASE_TTL_MS = 120_000;
const MAX_PASSES = 8;
const WRITE_ATTEMPTS = 3;

export interface RebalanceDeps {
  store: InventoryStore;
  gateway: InventoryGateway;
  now?: () => Date;
  log?: (event: Record<string, unknown>) => void;
  /** Test hook: called before every Shopify write; throwing simulates a crash at that point. */
  beforeWrite?: (w: { key: string; phase: "shrink" | "grow"; from: number; to: number }) => Promise<void> | void;
}
export type RunOutcome = "settled" | "paused" | "busy" | "not_seeded" | "catalogue_invalid" | "unsettled" | "lease_lost" | "error";
export interface RunResult { runId: string; outcome: RunOutcome; writes: number; passes: number; plan?: Plan; error?: string }

const levelsOf = (s: Snapshot): Record<string, OptionLevel> => Object.fromEntries(Object.entries(s.options).map(([k, v]) => [k, { available: v.available, onHand: v.onHand }]));
const onHandOf = (s: Snapshot): Record<string, number> => Object.fromEntries(Object.entries(s.options).map(([k, v]) => [k, v.onHand]));

async function demandSince(deps: RebalanceDeps, windowDays: number): Promise<Record<string, number>> {
  const now = (deps.now ?? (() => new Date()))();
  return deps.store.unitsSoldSince(new Date(now.getTime() - windowDays * 86_400_000));
}

/** Computes what the next run would do, without writing anything (console preview). */
export async function previewPlan(deps: RebalanceDeps): Promise<{ snapshot: Snapshot; plan: Plan | null; physical: ByFragrance; problems: string[] }> {
  const rec = await deps.store.load();
  const boundary = await deps.store.clock();
  const snap = await deps.gateway.snapshot();
  if (snap.problems.length || !rec.seeded) return { snapshot: snap, plan: null, physical: rec.physical, problems: rec.seeded ? snap.problems : ["not_seeded", ...snap.problems] };
  const r = reconcile({ physical: rec.physical, quarantined: rec.quarantined, baselines: rec.baselines, levels: levelsOf(snap), claims: await deps.store.claimsBefore(boundary) });
  return { snapshot: snap, plan: makePlan(r.physical, levelsOf(snap), rec.rules, await demandSince(deps, rec.rules.demand.windowDays)), physical: r.physical, problems: [] };
}

export async function runRebalance(deps: RebalanceDeps, trigger: string): Promise<RunResult> {
  const { store } = deps; const now = deps.now ?? (() => new Date()); const log = deps.log ?? (() => {});
  const runId = newRunId(); const startedAt = now();
  if (!(await store.acquireLease(runId, LEASE_TTL_MS))) { await store.requestRun(); return { runId, outcome: "busy", writes: 0, passes: 0 }; }
  let writes = 0, passes = 0, lastPlan: Plan | undefined, outcome: RunOutcome = "unsettled", error: string | undefined;
  const alerts: Alert[] = [];
  try {
    for (; passes < MAX_PASSES; passes++) {
      const passStart = now();
      if (!(await store.renewLease(runId, LEASE_TTL_MS))) throw new LeaseLostError();
      const rec = await store.load();
      if (!rec.seeded) { alerts.push({ key: "not_seeded", level: "warning", message: "Bottle pool not started: set the physical count in the console." }); outcome = "not_seeded"; break; }
      // (1) interrupted writes
      await recoverPending(deps, runId, alerts);
      // (2) read Shopify. Claims recorded before `boundary` describe restocks Shopify had already applied.
      const boundary = await store.clock();
      const snap = await deps.gateway.snapshot();
      if (snap.problems.length) {
        for (const p of snap.problems) alerts.push({ key: "catalogue:" + p.split(" ")[0], level: "critical", message: p + ". No stock was moved." });
        outcome = "catalogue_invalid"; break;
      }
      // (3) reconcile against the confirmed baselines
      const after = await store.load();
      const r = reconcile({ physical: after.physical, quarantined: after.quarantined, baselines: after.baselines, levels: levelsOf(snap), claims: await store.claimsBefore(boundary) });
      const changed = Object.keys(r.optionDeltas).length > 0 || r.claimUse.length > 0;
      if (changed || CATALOGUE.some((o) => after.baselines[o.key] === undefined)) {
        await store.commitReconciliation(runId, { runId, result: r, snapshotOnHand: onHandOf(snap), snapshotAt: boundary });
        if (changed) log({ inventoryReconcile: { runId, decrease: r.decrease, restocked: r.restocked, unexplained: r.unexplained, optionDeltas: r.optionDeltas } });
      }
      const fresh = await store.load();
      for (const f of r.negativeClamped) alerts.push({ key: "negative:" + f, level: "critical", message: `${FRAGRANCE_NAMES[f]}: Shopify showed more bottles leaving than were recorded. Count clamped at 0; please do a stock take.` });
      for (const f of FRAGRANCES) if (fresh.quarantined[f] > 0) alerts.push({ key: "quarantine:" + f, level: "warning", message: `${FRAGRANCE_NAMES[f]}: ${fresh.quarantined[f]} bottle(s) appeared in Shopify without a recorded restock. They are not on sale. Accept them in the console if they are real.` });
      // (4) plan
      const p = makePlan(fresh.physical, levelsOf(snap), fresh.rules, await demandSince(deps, fresh.rules.demand.windowDays));
      lastPlan = p;
      for (const f of p.oversubscribed) alerts.push({ key: "oversubscribed:" + f, level: "critical", message: `${FRAGRANCE_NAMES[f]}: orders hold more bottles than the physical count. All its options are paused; check the count.` });
      for (const f of p.lowStock) alerts.push({ key: "low_stock:" + f, level: "warning", message: `${FRAGRANCE_NAMES[f]}: ${p.free[f]} bottle(s) free (alert at ${fresh.rules.alertBottles}).` });
      if (fresh.rules.paused) { outcome = "paused"; break; }
      // (5) shrink donors first
      if (p.shrinks.length) {
        const res = await applyWrites(deps, runId, snap, p.shrinks, "shrink");
        writes += res.applied;
        continue; // always re-read before any grow
      }
      // (6) grow recipients, only from a plan that needed no shrink
      if (p.grows.length) {
        const res = await applyWrites(deps, runId, snap, p.grows, "grow");
        writes += res.applied;
        continue; // verify on the next pass
      }
      if (await store.requestedAfter(passStart)) continue;
      outcome = "settled"; break;
    }
    if (outcome === "unsettled") alerts.push({ key: "unsettled", level: "warning", message: "Stock kept changing during a rebalance; it will retry automatically." });
  } catch (e) {
    if (e instanceof LeaseLostError) outcome = "lease_lost";
    else { outcome = "error"; error = String((e as Error).message ?? e).slice(0, 300); alerts.push({ key: e instanceof InvariantError ? "invariant" : "error", level: "critical", message: (e instanceof InvariantError ? "Safety check stopped the rebalance: " : "Rebalance failed; it will retry: ") + error }); }
  } finally {
    const finishedAt = now();
    const run: RunRecord = { id: runId, trigger, startedAt, finishedAt, outcome, detail: { writes, passes, error, targets: lastPlan?.targets, free: lastPlan?.free } };
    await store.recordRun(run).catch(() => undefined);
    if (outcome !== "lease_lost") await store.setAlerts(alerts, "run").catch(() => undefined);
    await store.releaseLease(runId).catch(() => undefined);
    log({ inventoryRebalance: { runId, trigger, outcome, writes, passes, error } });
  }
  return { runId, outcome, writes, passes, plan: lastPlan, error };
}

/**
 * Before an owner LOWERS a count (damage, stock take, removal), shrink Shopify's
 * pools so they already fit the lower count; only then may the caller commit it.
 * Without this, Shopify would advertise the old pools until the next run. The
 * caller holds the lease. Throws if the pools cannot be made to fit (the caller
 * then refuses the request, leaving the count and Shopify unchanged).
 */
export async function shrinkBeforeDecrease(deps: RebalanceDeps, holder: string, fragrance: import("./model.js").Fragrance, delta: number): Promise<void> {
  if (delta >= 0) return;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const rec = await deps.store.load();
    if (!rec.seeded || rec.rules.paused) return; // nothing is written while paused
    const boundary = await deps.store.clock();
    const snap = await deps.gateway.snapshot();
    if (snap.problems.length) throw new InvariantError("Shopify set-up is not safe: " + snap.problems.join("; "));
    const r = reconcile({ physical: rec.physical, quarantined: rec.quarantined, baselines: rec.baselines, levels: levelsOf(snap), claims: await deps.store.claimsBefore(boundary) });
    if (Object.keys(r.optionDeltas).length || r.claimUse.length) await deps.store.commitReconciliation(holder, { runId: holder, result: r, snapshotOnHand: onHandOf(snap), snapshotAt: boundary });
    const fresh = await deps.store.load();
    const lowered = { ...fresh.physical, [fragrance]: Math.max(0, fresh.physical[fragrance] + delta) };
    const p = makePlan(lowered, levelsOf(snap), fresh.rules, await demandSince(deps, fresh.rules.demand.windowDays));
    if (!p.shrinks.length) return;
    await applyWrites(deps, holder, snap, p.shrinks, "shrink");
  }
  throw new InvariantError("stock kept changing; the decrease was not recorded, please retry");
}

/** Applies one phase. Stops at the first stale write (the caller re-reads). Returns how many applied. */
async function applyWrites(deps: RebalanceDeps, runId: string, snap: Snapshot, list: Plan["shrinks"], phase: "shrink" | "grow"): Promise<{ applied: number; stale: boolean }> {
  let applied = 0;
  for (const w of list) {
    const opt = snap.options[w.key]!;
    const intent: WriteIntent = { id: randomUUID(), runId, optionKey: w.key, inventoryItemId: opt.inventoryItemId, phase, from: w.from, to: w.to, status: "pending", createdAt: (deps.now ?? (() => new Date()))() };
    await deps.store.addIntent(runId, intent);
    await deps.beforeWrite?.({ key: w.key, phase, from: w.from, to: w.to });
    const outcome = await sendWithRetry(deps, intent);
    if (outcome === "applied") { await deps.store.resolveIntent(runId, intent.id, "applied"); applied++; continue; }
    await deps.store.resolveIntent(runId, intent.id, "not_applied");
    return { applied, stale: true };
  }
  return { applied, stale: false };
}

async function sendWithRetry(deps: RebalanceDeps, i: WriteIntent): Promise<"applied" | "stale"> {
  let last: unknown;
  for (let a = 0; a < WRITE_ATTEMPTS; a++) {
    try {
      return await deps.gateway.setAvailable({ inventoryItemId: i.inventoryItemId, from: i.from, to: i.to, idempotencyKey: i.id, reference: `athoor://inventory-pool/${i.runId}/${i.phase}/${i.optionKey}` });
    } catch (e) { last = e; await new Promise((r) => setTimeout(r, 50 * 2 ** a)); }
  }
  throw last; // intent stays pending; the next run resolves it
}

/**
 * Resolves every pending intent. Re-sending a pending GROW is safe only because
 * nothing lowers free bottles while one is pending: orders make the write stale,
 * dispatches leave free bottles unchanged, and owner decreases call this first.
 */
export async function recoverPending(deps: RebalanceDeps, holder: string, alerts: Alert[] = []): Promise<void> {
  for (const i of await deps.store.pendingIntents()) await recoverIntent(deps, holder, i, alerts);
}

async function recoverIntent(deps: RebalanceDeps, runId: string, i: WriteIntent, alerts: Alert[]): Promise<void> {
  const outcome = await sendWithRetry(deps, i);
  if (outcome === "applied") { await deps.store.resolveIntent(runId, i.id, "applied"); return; }
  // Shopify will not confirm: choose the guess that can only surface as quarantine (never an oversell or a silent loss).
  const status = i.phase === "shrink" ? "assumed_applied" : "assumed_not_applied";
  await deps.store.resolveIntent(runId, i.id, status);
  alerts.push({ key: "intent_" + status, level: "warning", message: `An interrupted ${i.phase} of ${i.optionKey} could not be confirmed; treated as ${status === "assumed_applied" ? "applied" : "not applied"}. Any difference is held for review.` });
}
