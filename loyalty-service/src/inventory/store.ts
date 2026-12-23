/**
 * Durable state for the shared bottle pool, behind one interface with an
 * in-memory implementation (tests, simulator) and a Postgres one (pgStore.ts).
 *
 * The single authoritative physical record is `physical` per fragrance (bottles
 * in the building, including bottles already committed to unfulfilled orders —
 * the same meaning as Shopify's on_hand). Every change to it is also written as
 * an append-only ledger entry in the same transaction.
 *
 * Concurrency contract:
 *   - Anything that can LOWER physical stock or write to Shopify (rebalance runs,
 *     owner adjustments) holds the lease. Every lease-holder write is fenced: it
 *     fails with {@link LeaseLostError} if the lease expired or moved.
 *   - Restock claims (from webhooks) only ever RAISE physical stock, out of
 *     quarantine, so they need no lease; they serialise with lease holders on the
 *     fragrance rows.
 */
import { randomUUID } from "node:crypto";
import { CATALOGUE, DEFAULT_RULES, FRAGRANCES, zeroByFragrance, type ByFragrance, type Claim, type Fragrance, type PoolRules, type ReconcileResult } from "./model.js";

export type IntentStatus = "pending" | "applied" | "not_applied" | "assumed_applied" | "assumed_not_applied";
export interface WriteIntent {
  id: string; runId: string; optionKey: string; inventoryItemId: string; phase: "shrink" | "grow";
  from: number; to: number; status: IntentStatus; createdAt: Date;
}
export type LedgerKind = "seed" | "stock_take" | "manual_adjustment" | "shopify_decrease" | "return_restock" | "quarantine_add" | "quarantine_accept" | "quarantine_discard";
export interface LedgerEntry {
  fragrance: Fragrance; kind: LedgerKind; physicalDelta: number; quarantineDelta: number;
  physicalAfter: number; quarantineAfter: number; sourceKey: string | null; actor: string; runId: string | null;
  detail: Record<string, unknown>; at: Date;
}
export interface InventoryRecord {
  seeded: boolean; physical: ByFragrance; quarantined: ByFragrance;
  baselines: Record<string, number>; rules: PoolRules; rulesVersion: number;
}
export interface RunRecord { id: string; trigger: string; startedAt: Date; finishedAt: Date; outcome: string; detail: Record<string, unknown> }
export interface Alert { key: string; level: "warning" | "critical"; message: string }
export interface ActiveAlert extends Alert { firstSeenAt: Date; lastSeenAt: Date }
export interface NewClaim { sourceKey: string; fragrance: Fragrance; bottles: number }
export interface DemandLine { sourceKey: string; optionKey: string; units: number; at: Date }

export class LeaseLostError extends Error { constructor() { super("inventory lease lost"); this.name = "LeaseLostError"; } }
export class NotSeededError extends Error { code = "inventory_not_seeded"; status = 409; constructor() { super("Set the physical count first."); } }
export class AlreadySeededError extends Error { code = "inventory_already_seeded"; status = 409; constructor() { super("The physical count is already set; use a stock take instead."); } }
export class RulesVersionError extends Error { code = "rules_changed"; status = 409; constructor() { super("The rules were changed by someone else; reload and try again."); } }
export class InventoryInputError extends Error { code = "invalid_request"; status = 400; constructor(m: string) { super(m); } }

export interface CommitArgs { runId: string; result: ReconcileResult; snapshotOnHand: Record<string, number>; snapshotAt: Date }

export interface InventoryStore {
  acquireLease(holder: string, ttlMs: number): Promise<boolean>;
  renewLease(holder: string, ttlMs: number): Promise<boolean>;
  releaseLease(holder: string): Promise<void>;
  /** The store's clock (claims are timestamped with it), read just BEFORE a Shopify snapshot. */
  clock(): Promise<Date>;
  requestRun(): Promise<void>;
  requestedAfter(t: Date): Promise<boolean>;
  load(): Promise<InventoryRecord>;
  pendingIntents(): Promise<WriteIntent[]>;
  claimsBefore(t: Date): Promise<Claim[]>;
  /** Applies a reconciliation (fenced): physical/quarantine deltas, claim use and expiry, new baselines, ledger. */
  commitReconciliation(holder: string, args: CommitArgs): Promise<void>;
  addIntent(holder: string, intent: WriteIntent): Promise<void>;
  /** Resolves an intent and, when it was applied, moves that option's baseline by `to - from` (fenced). */
  resolveIntent(holder: string, id: string, status: Exclude<IntentStatus, "pending">): Promise<void>;
  recordRun(run: RunRecord): Promise<void>;
  setAlerts(active: Alert[], scope: "run" | "all"): Promise<void>;
  recordClaims(claims: NewClaim[]): Promise<number>;
  recordDemand(lines: DemandLine[]): Promise<void>;
  unitsSoldSince(t: Date): Promise<Record<string, number>>;
  seed(holder: string, counts: ByFragrance, snapshotOnHand: Record<string, number>, actor: string, reason: string): Promise<void>;
  adjust(holder: string, fragrance: Fragrance, delta: number, kind: "stock_take" | "manual_adjustment", actor: string, reason: string, sourceKey: string): Promise<{ physical: number; replay: boolean }>;
  resolveQuarantine(holder: string, fragrance: Fragrance, action: "accept" | "discard", bottles: number, actor: string, reason: string, sourceKey: string): Promise<{ replay: boolean }>;
  setRules(rules: PoolRules, expectedVersion: number, actor: string): Promise<number>;
  recentLedger(limit: number): Promise<LedgerEntry[]>;
  recentRuns(limit: number): Promise<RunRecord[]>;
  activeAlerts(): Promise<ActiveAlert[]>;
}

export const newRunId = (): string => randomUUID();

/** Alerts owned by runs are replaced each run; other alerts (e.g. webhook parsing) persist until cleared. */
export const RUN_ALERT_PREFIXES = ["low_stock:", "oversubscribed:", "quarantine:", "negative:", "catalogue:", "not_seeded", "unsettled", "intent_", "invariant", "error"];

/** In-memory store with the same semantics as the Postgres one (single-threaded JS makes each method atomic). */
export class InMemoryInventoryStore implements InventoryStore {
  seeded = false; physical = zeroByFragrance(); quarantined = zeroByFragrance();
  baselines: Record<string, number> = {}; rules: PoolRules = structuredClone(DEFAULT_RULES); rulesVersion = 1;
  lease: { holder: string; expiresAt: number } | null = null; requestedAt = 0;
  intents = new Map<string, WriteIntent>(); claims = new Map<string, Claim & { bottles: number; status: string }>();
  demand = new Map<string, DemandLine>(); ledger: LedgerEntry[] = []; runs: RunRecord[] = []; alerts = new Map<string, ActiveAlert>();
  constructor(private readonly now: () => number = Date.now) {}

  private fence(holder: string): void { if (!this.lease || this.lease.holder !== holder || this.lease.expiresAt <= this.now()) throw new LeaseLostError(); }
  private entry(e: Omit<LedgerEntry, "physicalAfter" | "quarantineAfter" | "at">): void {
    this.ledger.push({ ...e, physicalAfter: this.physical[e.fragrance], quarantineAfter: this.quarantined[e.fragrance], at: new Date(this.now()) });
  }
  async acquireLease(holder: string, ttlMs: number) { if (this.lease && this.lease.expiresAt > this.now() && this.lease.holder !== holder) return false; this.lease = { holder, expiresAt: this.now() + ttlMs }; return true; }
  async renewLease(holder: string, ttlMs: number) { try { this.fence(holder); } catch { return false; } this.lease!.expiresAt = this.now() + ttlMs; return true; }
  async releaseLease(holder: string) { if (this.lease?.holder === holder) this.lease = null; }
  async clock() { return new Date(this.now()); }
  async requestRun() { this.requestedAt = this.now(); }
  async requestedAfter(t: Date) { return this.requestedAt > t.getTime(); }
  async load(): Promise<InventoryRecord> {
    return { seeded: this.seeded, physical: { ...this.physical }, quarantined: { ...this.quarantined }, baselines: { ...this.baselines }, rules: structuredClone(this.rules), rulesVersion: this.rulesVersion };
  }
  async pendingIntents() { return [...this.intents.values()].filter((i) => i.status === "pending").map((i) => ({ ...i })); }
  async claimsBefore(t: Date) {
    return [...this.claims.values()].filter((c) => c.status === "awaiting" && c.receivedAt < t).sort((a, b) => +a.receivedAt - +b.receivedAt).map((c) => ({ sourceKey: c.sourceKey, fragrance: c.fragrance, remaining: c.remaining, receivedAt: c.receivedAt }));
  }
  async commitReconciliation(holder: string, a: CommitArgs) {
    this.fence(holder);
    const r = a.result;
    for (const f of FRAGRANCES) {
      if (r.decrease[f]) { const before = this.physical[f]; this.physical[f] = Math.max(0, before - r.decrease[f]); this.entry({ fragrance: f, kind: "shopify_decrease", physicalDelta: this.physical[f] - before, quarantineDelta: 0, sourceKey: null, actor: "system:rebalancer", runId: a.runId, detail: { optionDeltas: r.optionDeltas } }); }
      if (r.restocked[f]) { this.physical[f] += r.restocked[f]; this.entry({ fragrance: f, kind: "return_restock", physicalDelta: r.restocked[f], quarantineDelta: 0, sourceKey: null, actor: "system:rebalancer", runId: a.runId, detail: { claims: r.claimUse.filter((c) => c.fragrance === f) } }); }
      if (r.unexplained[f]) { this.quarantined[f] += r.unexplained[f]; this.entry({ fragrance: f, kind: "quarantine_add", physicalDelta: 0, quarantineDelta: r.unexplained[f], sourceKey: null, actor: "system:rebalancer", runId: a.runId, detail: { optionDeltas: r.optionDeltas } }); }
    }
    for (const u of r.claimUse) { const c = this.claims.get(u.sourceKey + "|" + u.fragrance); if (c) { c.remaining -= u.used; if (c.remaining <= 0) c.status = "matched"; } }
    for (const c of this.claims.values()) {
      if (c.status !== "awaiting") continue;
      if (c.receivedAt < a.snapshotAt) { c.status = "expired"; continue; }
      this.consumeQuarantine(c, a.runId);
    }
    this.baselines = { ...a.snapshotOnHand };
  }
  private consumeQuarantine(c: Claim & { status: string }, runId: string | null) {
    const take = Math.min(c.remaining, this.quarantined[c.fragrance]); if (take <= 0) return;
    this.quarantined[c.fragrance] -= take; this.physical[c.fragrance] += take; c.remaining -= take; if (c.remaining === 0) c.status = "matched";
    this.entry({ fragrance: c.fragrance, kind: "return_restock", physicalDelta: take, quarantineDelta: -take, sourceKey: null, actor: "system:webhook", runId, detail: { claim: c.sourceKey, fromQuarantine: true } });
  }
  async addIntent(holder: string, i: WriteIntent) { this.fence(holder); this.intents.set(i.id, { ...i }); }
  async resolveIntent(holder: string, id: string, status: Exclude<IntentStatus, "pending">) {
    this.fence(holder);
    const i = this.intents.get(id); if (!i || i.status !== "pending") return;
    i.status = status;
    if ((status === "applied" || status === "assumed_applied") && this.baselines[i.optionKey] !== undefined) this.baselines[i.optionKey]! += i.to - i.from;
  }
  async recordRun(run: RunRecord) { this.runs.push(run); }
  async setAlerts(active: Alert[], scope: "run" | "all") {
    const t = new Date(this.now()); const keep = new Set(active.map((a) => a.key));
    for (const k of [...this.alerts.keys()]) if (!keep.has(k) && (scope === "all" || RUN_ALERT_PREFIXES.some((p) => k.startsWith(p)))) this.alerts.delete(k);
    for (const a of active) { const prev = this.alerts.get(a.key); this.alerts.set(a.key, { ...a, firstSeenAt: prev?.firstSeenAt ?? t, lastSeenAt: t }); }
  }
  async recordClaims(claims: NewClaim[]) {
    let n = 0;
    for (const nc of claims) {
      const k = nc.sourceKey + "|" + nc.fragrance; if (this.claims.has(k) || nc.bottles <= 0) continue;
      const c = { sourceKey: nc.sourceKey, fragrance: nc.fragrance, remaining: nc.bottles, bottles: nc.bottles, receivedAt: new Date(this.now()), status: "awaiting" };
      this.claims.set(k, c); n++;
      if (this.seeded) this.consumeQuarantine(c, null);
    }
    return n;
  }
  async recordDemand(lines: DemandLine[]) { for (const l of lines) if (!this.demand.has(l.sourceKey)) this.demand.set(l.sourceKey, l); }
  async unitsSoldSince(t: Date) { const out: Record<string, number> = {}; for (const l of this.demand.values()) if (l.at >= t) out[l.optionKey] = (out[l.optionKey] ?? 0) + l.units; return out; }
  async seed(holder: string, counts: ByFragrance, onHand: Record<string, number>, actor: string, reason: string) {
    this.fence(holder); if (this.seeded) throw new AlreadySeededError();
    for (const f of FRAGRANCES) { const d = counts[f] - this.physical[f]; this.physical[f] = counts[f]; this.quarantined[f] = 0; this.entry({ fragrance: f, kind: "seed", physicalDelta: d, quarantineDelta: 0, sourceKey: null, actor, runId: null, detail: { reason } }); }
    this.baselines = { ...onHand }; this.seeded = true;
  }
  async adjust(holder: string, f: Fragrance, delta: number, kind: "stock_take" | "manual_adjustment", actor: string, reason: string, sourceKey: string) {
    this.fence(holder); if (!this.seeded) throw new NotSeededError();
    if (this.ledger.some((e) => e.sourceKey === sourceKey && e.fragrance === f)) return { physical: this.physical[f], replay: true };
    if (this.physical[f] + delta < 0) throw new InventoryInputError("That would take the count below zero.");
    this.physical[f] += delta; this.entry({ fragrance: f, kind, physicalDelta: delta, quarantineDelta: 0, sourceKey, actor, runId: null, detail: { reason } });
    return { physical: this.physical[f], replay: false };
  }
  async resolveQuarantine(holder: string, f: Fragrance, action: "accept" | "discard", bottles: number, actor: string, reason: string, sourceKey: string) {
    this.fence(holder);
    if (this.ledger.some((e) => e.sourceKey === sourceKey && e.fragrance === f)) return { replay: true };
    if (bottles <= 0 || bottles > this.quarantined[f]) throw new InventoryInputError("Only " + this.quarantined[f] + " bottles are held for review.");
    this.quarantined[f] -= bottles; if (action === "accept") this.physical[f] += bottles;
    this.entry({ fragrance: f, kind: action === "accept" ? "quarantine_accept" : "quarantine_discard", physicalDelta: action === "accept" ? bottles : 0, quarantineDelta: -bottles, sourceKey, actor, runId: null, detail: { reason } });
    return { replay: false };
  }
  async setRules(rules: PoolRules, expected: number, _actor: string) { if (expected !== this.rulesVersion) throw new RulesVersionError(); this.rules = structuredClone(rules); return ++this.rulesVersion; }
  async recentLedger(limit: number) { return this.ledger.slice(-limit).reverse(); }
  async recentRuns(limit: number) { return this.runs.slice(-limit).reverse(); }
  async activeAlerts() { return [...this.alerts.values()]; }
}

/** Every option must have a baseline once seeded (used by checks and tests). */
export const ALL_OPTION_KEYS = CATALOGUE.map((o) => o.key);
