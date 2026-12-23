/**
 * Shared bottle pool: catalogue, allocation rules and the two pure calculations
 * (reconciliation and allocation) the rebalancer is built on.
 *
 * WHY POOLS. The store is on Shopify Basic, so no checkout Function can enforce a
 * shared stock rule, and native bundles drop out of the Meta/TikTok/Pinterest
 * feeds. Instead every purchase option (single, Buy 2, Buy 3, House Collection)
 * keeps its own tracked, stop-at-zero stock, and the pools are kept DISJOINT:
 * for every fragrance, the bottles advertised across all options plus the bottles
 * already committed to orders never exceed the physical bottles. Shopify's own
 * per-item checkout reservation then makes overselling impossible, including for
 * simultaneous orders. The backend only moves bottles between pools.
 *
 * UNITS. Shopify counts option UNITS (one Buy 2 = one unit). A unit of option o
 * contains `bottles[f]` bottles of fragrance f. Every calculation here converts
 * units to bottles per fragrance.
 *
 * Nothing in this file performs I/O.
 */
import { z } from "zod";

export const FRAGRANCES = ["GDA", "OLM", "IDE"] as const;
export type Fragrance = (typeof FRAGRANCES)[number];
export const FRAGRANCE_NAMES: Readonly<Record<Fragrance, string>> = { GDA: "Gissah D’Aura", OLM: "Old Money", IDE: "Identity" };

export interface PoolOption {
  key: string;
  sku: string;
  label: string;
  /** Bottles of each fragrance in ONE unit of this option. */
  bottles: Partial<Record<Fragrance, number>>;
  /** Singles absorb whatever bottles the other pools do not use. */
  single: boolean;
}

/** The store's purchase options. SKUs are identical on staging and production; ids are resolved at run time. */
export const CATALOGUE: readonly PoolOption[] = [
  { key: "GDA-1", sku: "MAL-GDA-50ML", label: "Gissah D’Aura · single", bottles: { GDA: 1 }, single: true },
  { key: "GDA-2", sku: "MAL-GDA-50ML-X2", label: "Gissah D’Aura · Buy 2", bottles: { GDA: 2 }, single: false },
  { key: "GDA-3", sku: "MAL-GDA-50ML-X3", label: "Gissah D’Aura · Buy 3", bottles: { GDA: 3 }, single: false },
  { key: "OLM-1", sku: "MAL-OLM-50ML", label: "Old Money · single", bottles: { OLM: 1 }, single: true },
  { key: "OLM-2", sku: "MAL-OLM-50ML-X2", label: "Old Money · Buy 2", bottles: { OLM: 2 }, single: false },
  { key: "OLM-3", sku: "MAL-OLM-50ML-X3", label: "Old Money · Buy 3", bottles: { OLM: 3 }, single: false },
  { key: "IDE-1", sku: "MAL-IDE-50ML", label: "Identity · single", bottles: { IDE: 1 }, single: true },
  { key: "IDE-2", sku: "MAL-IDE-50ML-X2", label: "Identity · Buy 2", bottles: { IDE: 2 }, single: false },
  { key: "IDE-3", sku: "MAL-IDE-50ML-X3", label: "Identity · Buy 3", bottles: { IDE: 3 }, single: false },
  { key: "HOUSE", sku: "MAL-HOUSE-3X50ML", label: "House Collection", bottles: { GDA: 1, OLM: 1, IDE: 1 }, single: false },
];
export const OPTION_BY_KEY: ReadonlyMap<string, PoolOption> = new Map(CATALOGUE.map((o) => [o.key, o]));
export const OPTION_BY_SKU: ReadonlyMap<string, PoolOption> = new Map(CATALOGUE.map((o) => [o.sku, o]));
const PACK_KEYS = CATALOGUE.filter((o) => !o.single).map((o) => o.key) as [string, ...string[]];

export type ByFragrance = Record<Fragrance, number>;
export const zeroByFragrance = (): ByFragrance => ({ GDA: 0, OLM: 0, IDE: 0 });
const b = (o: PoolOption, f: Fragrance): number => o.bottles[f] ?? 0;

/** Bottles per fragrance held by a set of unit counts. */
export function bottlesOf(units: Readonly<Record<string, number>>): ByFragrance {
  const t = zeroByFragrance();
  for (const o of CATALOGUE) for (const f of FRAGRANCES) t[f] += (units[o.key] ?? 0) * b(o, f);
  return t;
}

// ---------------------------------------------------------------------------
// Allocation rules (owner-configurable, validated)
// ---------------------------------------------------------------------------
const count = z.number().int().min(0).max(1000);
const PackRule = z.object({ enabled: z.boolean(), target: count, max: count }).strict()
  .refine((r) => r.max >= r.target, { message: "max must be at least target" });
export const RulesSchema = z.object({
  /** When true the rebalancer still tracks stock but writes nothing to Shopify. */
  paused: z.boolean(),
  /** Bottles of each fragrance always left to singles before any pack is filled. */
  singlesReserve: z.object({ GDA: count, OLM: count, IDE: count }).strict(),
  /** Below this many free bottles of a fragrance, every pack and House set using it is emptied into singles. */
  lowStockBottles: count,
  /** At or below this many free bottles of a fragrance, a low-stock alert is raised. */
  alertBottles: count,
  pools: z.record(z.enum(PACK_KEYS), PackRule),
  /** Order in which packs are filled when bottles are short. */
  priority: z.array(z.enum(PACK_KEYS)).min(1),
  /** Demand: a pack's target rises to cover `coverDays` of the sales rate seen over `windowDays`, up to its max. */
  demand: z.object({ windowDays: z.number().int().min(1).max(90), coverDays: z.number().int().min(0).max(60) }).strict(),
}).strict().superRefine((r, ctx) => {
  for (const k of PACK_KEYS) if (!r.pools[k]) ctx.addIssue({ code: "custom", path: ["pools", k], message: "missing pool rule" });
  if (new Set(r.priority).size !== r.priority.length || r.priority.length !== PACK_KEYS.length) ctx.addIssue({ code: "custom", path: ["priority"], message: "priority must list every pack exactly once" });
});
export type PoolRules = z.infer<typeof RulesSchema>;

/** Defaults reproduce the owner's approved split of the 74 bottles (15/3/1, 9/3/1, 14/3/1, House 3). */
export const DEFAULT_RULES: PoolRules = {
  paused: true,
  singlesReserve: { GDA: 6, OLM: 6, IDE: 6 },
  lowStockBottles: 6,
  alertBottles: 10,
  pools: {
    "GDA-2": { enabled: true, target: 3, max: 6 }, "OLM-2": { enabled: true, target: 3, max: 6 }, "IDE-2": { enabled: true, target: 3, max: 6 },
    "GDA-3": { enabled: true, target: 1, max: 3 }, "OLM-3": { enabled: true, target: 1, max: 3 }, "IDE-3": { enabled: true, target: 1, max: 3 },
    HOUSE: { enabled: true, target: 3, max: 6 },
  },
  priority: ["HOUSE", "GDA-2", "OLM-2", "IDE-2", "GDA-3", "OLM-3", "IDE-3"],
  demand: { windowDays: 14, coverDays: 7 },
};

/** The pack target after demand: never below the configured target, never above max. */
export function demandTarget(rule: { target: number; max: number }, unitsSold: number, demand: PoolRules["demand"]): number {
  const wanted = Math.ceil((Math.max(0, unitsSold) * demand.coverDays) / demand.windowDays);
  return Math.min(rule.max, Math.max(rule.target, wanted));
}

/**
 * Splits FREE bottles (physical minus bottles committed to orders) into pool targets.
 * Guarantee: for every fragrance, the bottles in the returned units equal `free`
 * exactly (singles take the remainder), so the split can never exceed it.
 */
export function allocate(free: ByFragrance, rules: PoolRules, unitsSold: Readonly<Record<string, number>> = {}): Record<string, number> {
  const rem = zeroByFragrance();
  for (const f of FRAGRANCES) rem[f] = Math.max(0, Math.floor(free[f]));
  const low = new Set(FRAGRANCES.filter((f) => rem[f] < rules.lowStockBottles));
  const reserve = zeroByFragrance();
  for (const f of FRAGRANCES) reserve[f] = Math.min(rem[f], rules.singlesReserve[f]);
  const out: Record<string, number> = {};
  for (const o of CATALOGUE) out[o.key] = 0;
  for (const key of rules.priority) {
    const o = OPTION_BY_KEY.get(key)!; const rule = rules.pools[key]!;
    const uses = FRAGRANCES.filter((f) => b(o, f) > 0);
    if (!rule.enabled || uses.some((f) => low.has(f))) continue;
    const want = demandTarget(rule, unitsSold[key] ?? 0, rules.demand);
    const afford = Math.min(...uses.map((f) => Math.floor((rem[f] - reserve[f]) / b(o, f))));
    const units = Math.max(0, Math.min(want, afford));
    out[key] = units;
    for (const f of uses) rem[f] -= units * b(o, f);
  }
  for (const o of CATALOGUE) if (o.single) out[o.key] = rem[FRAGRANCES.find((f) => b(o, f) > 0)!];
  return out;
}

// ---------------------------------------------------------------------------
// Reconciliation: what changed in Shopify since our last confirmed state
// ---------------------------------------------------------------------------
export interface OptionLevel { available: number; onHand: number }
export interface Claim { sourceKey: string; fragrance: Fragrance; remaining: number; receivedAt: Date }

export interface ReconcileInput {
  physical: ByFragrance;
  quarantined: ByFragrance;
  /** on_hand per option as of our last confirmed write or snapshot. */
  baselines: Readonly<Record<string, number>>;
  levels: Readonly<Record<string, OptionLevel>>;
  /** Restock claims (returned and restocked bottles) received before the snapshot, oldest first. */
  claims: readonly Claim[];
}
export interface ReconcileResult {
  physical: ByFragrance;
  quarantined: ByFragrance;
  /** Bottles that left Shopify's books (fulfilments, cancellations without restock, manual decreases). */
  decrease: ByFragrance;
  /** Bottle increases matched to a restock claim. */
  restocked: ByFragrance;
  /** Bottle increases with no matching claim: never trusted, held in quarantine for the owner. */
  unexplained: ByFragrance;
  /** Units changed per option, for the audit record. */
  optionDeltas: Record<string, number>;
  claimUse: Array<{ sourceKey: string; fragrance: Fragrance; used: number }>;
  /** True when a decrease would take a fragrance below zero (clamped; alert). */
  negativeClamped: Fragrance[];
}

/**
 * Applies the change in each option's on_hand since the last confirmed state.
 *
 * Decreases are accepted (bottles left: dispatch, cancellation without restock,
 * or a manual decrease; trusting a decrease can only under-sell). Increases are
 * accepted only up to matching restock claims; anything else is quarantined,
 * so a stray edit in Shopify admin can never create bottles. Our own writes move
 * the baselines when they are confirmed, so they never appear here.
 */
export function reconcile(input: ReconcileInput): ReconcileResult {
  const decrease = zeroByFragrance(), increase = zeroByFragrance(), optionDeltas: Record<string, number> = {};
  for (const o of CATALOGUE) {
    const lvl = input.levels[o.key]; const base = input.baselines[o.key];
    if (!lvl || base === undefined) continue;
    const d = lvl.onHand - base; if (d === 0) continue;
    optionDeltas[o.key] = d;
    for (const f of FRAGRANCES) { const n = d * b(o, f); if (n < 0) decrease[f] -= n; else increase[f] += n; }
  }
  const physical = { ...input.physical }, quarantined = { ...input.quarantined };
  const restocked = zeroByFragrance(), unexplained = zeroByFragrance(), negativeClamped: Fragrance[] = [];
  const claimUse: ReconcileResult["claimUse"] = [];
  for (const f of FRAGRANCES) {
    physical[f] -= decrease[f];
    if (physical[f] < 0) { negativeClamped.push(f); physical[f] = 0; }
    let inc = increase[f];
    for (const c of input.claims) {
      if (c.fragrance !== f || inc === 0 || c.remaining <= 0) continue;
      const used = Math.min(inc, c.remaining); inc -= used; restocked[f] += used;
      claimUse.push({ sourceKey: c.sourceKey, fragrance: f, used });
    }
    physical[f] += restocked[f];
    unexplained[f] = inc; quarantined[f] += inc;
  }
  return { physical, quarantined, decrease, restocked, unexplained, optionDeltas, claimUse, negativeClamped };
}

// ---------------------------------------------------------------------------
// Plan: target pools and the writes that reach them
// ---------------------------------------------------------------------------
export interface Plan {
  /** Bottles tied up per fragrance (committed to orders, reserved, or otherwise not available). */
  unavailable: ByFragrance;
  free: ByFragrance;
  targets: Record<string, number>;
  shrinks: Array<{ key: string; from: number; to: number }>;
  grows: Array<{ key: string; from: number; to: number }>;
  oversubscribed: Fragrance[];
  lowStock: Fragrance[];
}

export class InvariantError extends Error {
  constructor(message: string) { super(message); this.name = "InventoryInvariantError"; }
}

export function plan(physical: ByFragrance, levels: Readonly<Record<string, OptionLevel>>, rules: PoolRules, unitsSold: Readonly<Record<string, number>> = {}): Plan {
  const unavailableUnits: Record<string, number> = {};
  for (const o of CATALOGUE) { const l = levels[o.key]!; unavailableUnits[o.key] = Math.max(0, l.onHand - l.available); }
  const unavailable = bottlesOf(unavailableUnits);
  const free = zeroByFragrance(); const oversubscribed: Fragrance[] = [];
  for (const f of FRAGRANCES) { free[f] = physical[f] - unavailable[f]; if (free[f] < 0) { oversubscribed.push(f); free[f] = 0; } }
  const targets = allocate(free, rules, unitsSold);
  // Every option touching an oversubscribed fragrance is emptied.
  for (const o of CATALOGUE) if (oversubscribed.some((f) => b(o, f) > 0)) targets[o.key] = 0;
  assertWithinPhysical(physical, unavailableUnits, targets);
  const shrinks: Plan["shrinks"] = [], grows: Plan["grows"] = [];
  for (const o of CATALOGUE) {
    const from = levels[o.key]!.available, to = targets[o.key]!;
    if (to < from) shrinks.push({ key: o.key, from, to }); else if (to > from) grows.push({ key: o.key, from, to });
  }
  return { unavailable, free, targets, shrinks, grows, oversubscribed, lowStock: FRAGRANCES.filter((f) => free[f] <= rules.alertBottles) };
}

/** The invariant: tied-up bottles plus advertised bottles never exceed physical bottles, per fragrance. */
export function assertWithinPhysical(physical: ByFragrance, unavailableUnits: Readonly<Record<string, number>>, availableUnits: Readonly<Record<string, number>>): void {
  for (const o of CATALOGUE) if (!Number.isInteger(availableUnits[o.key]) || availableUnits[o.key]! < 0) throw new InvariantError(`negative or non-integer target for ${o.key}`);
  const tied = bottlesOf(unavailableUnits), adv = bottlesOf(availableUnits);
  for (const f of FRAGRANCES) {
    const oversubscribedOnly = tied[f] > physical[f] && adv[f] === 0;
    if (tied[f] + adv[f] > physical[f] && !oversubscribedOnly) throw new InvariantError(`${f}: ${tied[f]} tied + ${adv[f]} advertised > ${physical[f]} physical`);
  }
}
