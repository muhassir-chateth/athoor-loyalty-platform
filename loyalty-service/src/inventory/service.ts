/**
 * Owner-facing operations and webhook intake for the bottle pool.
 *
 * Owner operations that can lower the count take the same lease as the
 * rebalancer (waiting briefly if a run is in progress) and resolve any pending
 * write first, so they never race a run. Every change then queues a rebalance.
 */
import { CATALOGUE, FRAGRANCES, FRAGRANCE_NAMES, OPTION_BY_SKU, RulesSchema, type ByFragrance, type Fragrance, type PoolRules } from "./model.js";
import { LEASE_TTL_MS, previewPlan, recoverPending, shrinkBeforeDecrease, type RebalanceDeps } from "./rebalancer.js";
import { InventoryInputError, newRunId, type DemandLine, type NewClaim } from "./store.js";

export const INVENTORY_REBALANCE_JOB = "inventory.rebalance" as const;
export const INVENTORY_SWEEP_JOB = "inventoryPoolSweep" as const;
export const INVENTORY_SWEEP_SECONDS = 300;

export class InventoryBusyError extends Error { code = "inventory_busy"; status = 409; constructor() { super("A rebalance is running; try again in a moment."); } }

export interface InventoryServiceDeps extends RebalanceDeps {
  /** Queue a rebalance (coalesced). */
  enqueueRebalance: (trigger: string) => Promise<void>;
  leaseWaitMs?: number;
}

interface WebhookLike { topic: string; webhookId?: string; payload: unknown }
interface LineLike { id?: unknown; sku?: unknown; quantity?: unknown }
interface RefundLineLike { id?: unknown; quantity?: unknown; restock_type?: unknown; line_item?: LineLike | null }

/** Restock types for which Shopify returns the bottles to on_hand (fulfilled goods coming back). */
const RESTOCK_TYPES = new Set(["return", "legacy_restock"]);

export function claimsFromRefund(refund: { refund_line_items?: RefundLineLike[] | null } | null | undefined): NewClaim[] {
  const out: NewClaim[] = [];
  for (const rli of refund?.refund_line_items ?? []) {
    if (!RESTOCK_TYPES.has(String(rli.restock_type ?? ""))) continue;
    const o = OPTION_BY_SKU.get(String(rli.line_item?.sku ?? "")); const qty = Number(rli.quantity);
    if (!o || !Number.isInteger(qty) || qty <= 0 || rli.id == null) continue;
    for (const f of FRAGRANCES) { const n = (o.bottles[f] ?? 0) * qty; if (n > 0) out.push({ sourceKey: "refund_line:" + String(rli.id), fragrance: f, bottles: n }); }
  }
  return out;
}

export function demandFromOrder(order: { line_items?: LineLike[] | null; processed_at?: unknown; created_at?: unknown } | null | undefined): DemandLine[] {
  const at = new Date(String(order?.processed_at ?? order?.created_at ?? "")); const when = Number.isNaN(+at) ? new Date() : at;
  const out: DemandLine[] = [];
  for (const li of order?.line_items ?? []) {
    const o = OPTION_BY_SKU.get(String(li.sku ?? "")); const qty = Number(li.quantity);
    if (o && li.id != null && Number.isInteger(qty) && qty > 0) out.push({ sourceKey: "line:" + String(li.id), optionKey: o.key, units: qty, at: when });
  }
  return out;
}

export class InventoryPoolService {
  constructor(private readonly deps: InventoryServiceDeps) {}

  /** Webhook intake: record restock claims and demand, then queue a rebalance. Idempotent per line. */
  async onWebhook(job: WebhookLike): Promise<void> {
    const p = (job.payload ?? {}) as Record<string, unknown>;
    if (job.topic === "refunds/create") await this.deps.store.recordClaims(claimsFromRefund(p as never));
    else if (job.topic === "orders/cancelled") await this.deps.store.recordClaims(((p.refunds as unknown[] | undefined) ?? []).flatMap((r) => claimsFromRefund(r as never)));
    else if (job.topic === "orders/paid") await this.deps.store.recordDemand(demandFromOrder(p as never));
    else if (job.topic !== "orders/create" && job.topic !== "fulfillments/create") return;
    await this.deps.enqueueRebalance("webhook:" + job.topic);
  }

  private async withLease<T>(fn: (holder: string) => Promise<T>): Promise<T> {
    const holder = newRunId(); const until = Date.now() + (this.deps.leaseWaitMs ?? 15_000);
    while (!(await this.deps.store.acquireLease(holder, LEASE_TTL_MS))) {
      if (Date.now() > until) throw new InventoryBusyError();
      await new Promise((r) => setTimeout(r, 250));
    }
    try { await recoverPending(this.deps, holder); return await fn(holder); }
    finally { await this.deps.store.releaseLease(holder); }
  }

  /** First physical count. Baselines are taken from Shopify now, so later changes are measured from this moment. */
  async seed(counts: ByFragrance, actor: string, reason: string): Promise<void> {
    for (const f of FRAGRANCES) if (!Number.isInteger(counts[f]) || counts[f] < 0 || counts[f] > 100_000) throw new InventoryInputError(`Enter a whole number of ${FRAGRANCE_NAMES[f]} bottles.`);
    await this.withLease(async (holder) => {
      const snap = await this.deps.gateway.snapshot();
      if (snap.problems.length) throw new InventoryInputError("Shopify set-up is not safe yet: " + snap.problems.join("; "));
      await this.deps.store.seed(holder, counts, Object.fromEntries(Object.entries(snap.options).map(([k, v]) => [k, v.onHand])), actor, reason);
    });
    await this.deps.enqueueRebalance("owner:seed");
  }

  /** Stock take (set the count) or adjustment (add/remove bottles: delivery, damage, a return restocked by hand). */
  async adjust(input: { fragrance: Fragrance; mode: "set" | "add" | "remove"; bottles: number; reason: string }, actor: string, key: string): Promise<{ physical: number; replay: boolean }> {
    const { fragrance: f, mode, bottles, reason } = input;
    if (!Number.isInteger(bottles) || bottles < 0 || bottles > 100_000 || (mode !== "set" && bottles === 0)) throw new InventoryInputError("Enter a whole number of bottles.");
    const r = await this.withLease(async (holder) => {
      const cur = (await this.deps.store.load()).physical[f];
      const delta = mode === "set" ? bottles - cur : mode === "add" ? bottles : -bottles;
      if (cur + delta < 0) throw new InventoryInputError("That would take the count below zero.");
      // A lower count is reflected in Shopify BEFORE it is recorded, so the pools never advertise bottles that are gone.
      await shrinkBeforeDecrease(this.deps, holder, f, delta);
      return this.deps.store.adjust(holder, f, delta, mode === "set" ? "stock_take" : "manual_adjustment", actor, reason, "owner:" + key);
    });
    if (!r.replay) await this.deps.enqueueRebalance("owner:adjust");
    return r;
  }

  async resolveQuarantine(input: { fragrance: Fragrance; action: "accept" | "discard"; bottles: number; reason: string }, actor: string, key: string) {
    const r = await this.withLease((holder) => this.deps.store.resolveQuarantine(holder, input.fragrance, input.action, input.bottles, actor, input.reason, "owner:" + key));
    if (!r.replay) await this.deps.enqueueRebalance("owner:quarantine");
    return r;
  }

  async setRules(raw: unknown, expectedVersion: number, actor: string): Promise<number> {
    const parsed = RulesSchema.safeParse(raw);
    if (!parsed.success) throw new InventoryInputError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    const v = await this.deps.store.setRules(parsed.data, expectedVersion, actor);
    await this.deps.enqueueRebalance("owner:rules");
    return v;
  }

  async runNow(): Promise<void> { await this.deps.enqueueRebalance("owner:run"); }

  /** Console view: authoritative counts, what Shopify shows, what the next run would do. */
  async status() {
    const [rec, alerts, runs, ledger] = await Promise.all([this.deps.store.load(), this.deps.store.activeAlerts(), this.deps.store.recentRuns(10), this.deps.store.recentLedger(40)]);
    let preview: Awaited<ReturnType<typeof previewPlan>> | null = null; let previewError: string | null = null;
    try { preview = await previewPlan(this.deps); } catch (e) { previewError = String((e as Error).message).slice(0, 200); }
    const p = preview?.plan ?? null;
    return {
      seeded: rec.seeded, paused: rec.rules.paused, rules: rec.rules, rulesVersion: rec.rulesVersion,
      problems: preview?.problems ?? [], previewError,
      fragrances: FRAGRANCES.map((f) => ({ key: f, name: FRAGRANCE_NAMES[f], physical: rec.physical[f], quarantined: rec.quarantined[f], unavailable: p?.unavailable[f] ?? null, free: p?.free[f] ?? null })),
      options: CATALOGUE.map((o) => { const s = preview?.snapshot.options[o.key]; return { key: o.key, label: o.label, sku: o.sku, available: s?.available ?? null, onHand: s?.onHand ?? null, target: p?.targets[o.key] ?? null }; }),
      pendingWrites: p ? p.shrinks.length + p.grows.length : null,
      alerts: alerts.map((a) => ({ key: a.key, level: a.level, message: a.message, since: a.firstSeenAt.toISOString() })),
      runs: runs.map((r) => ({ trigger: r.trigger, outcome: r.outcome, startedAt: r.startedAt.toISOString(), writes: Number(r.detail.writes ?? 0) })),
      ledger: ledger.map((e) => ({ at: e.at.toISOString(), fragrance: e.fragrance, kind: e.kind, physicalDelta: e.physicalDelta, quarantineDelta: e.quarantineDelta, physicalAfter: e.physicalAfter, actor: e.actor, reason: typeof e.detail.reason === "string" ? e.detail.reason : null })),
    };
  }

  /** Compact /health block: no counts, only whether the pool needs attention. */
  async health(): Promise<{ seeded: boolean; paused: boolean; lastRunAt: string | null; lastOutcome: string | null; criticalAlerts: number; warnings: number }> {
    const [rec, alerts, runs] = await Promise.all([this.deps.store.load(), this.deps.store.activeAlerts(), this.deps.store.recentRuns(1)]);
    return { seeded: rec.seeded, paused: rec.rules.paused, lastRunAt: runs[0]?.finishedAt.toISOString() ?? null, lastOutcome: runs[0]?.outcome ?? null,
      criticalAlerts: alerts.filter((a) => a.level === "critical").length, warnings: alerts.filter((a) => a.level === "warning").length };
  }
}

export type { PoolRules };
