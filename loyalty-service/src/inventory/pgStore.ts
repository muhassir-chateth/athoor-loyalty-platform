/**
 * Postgres implementation of {@link InventoryStore}. Same semantics as the
 * in-memory store; see store.ts for the concurrency contract.
 *
 * Fencing: every lease-holder write runs in a transaction that first re-checks
 * (and extends) the lease row `FOR UPDATE`; if another holder took over, the
 * transaction aborts with LeaseLostError and changes nothing.
 * Fragrance rows are locked `FOR UPDATE` in a fixed order (GDA, IDE, OLM by key)
 * by every writer, so concurrent claims and runs serialise without deadlock.
 */
import type pg from "pg";
import { DEFAULT_RULES, FRAGRANCES, RulesSchema, zeroByFragrance, type ByFragrance, type Claim, type Fragrance, type PoolRules } from "./model.js";
import {
  AlreadySeededError, InventoryInputError, LeaseLostError, NotSeededError, RulesVersionError, RUN_ALERT_PREFIXES,
  type ActiveAlert, type Alert, type CommitArgs, type DemandLine, type IntentStatus, type InventoryRecord, type InventoryStore,
  type LedgerEntry, type LedgerKind, type NewClaim, type RunRecord, type WriteIntent,
} from "./store.js";

type Client = pg.PoolClient;
interface FragRow { fragrance: Fragrance; physical_bottles: number; quarantined_bottles: number }

export class PgInventoryStore implements InventoryStore {
  constructor(private readonly pool: pg.Pool) {}

  private async tx<T>(fn: (c: Client) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try { await c.query("BEGIN"); const r = await fn(c); await c.query("COMMIT"); return r; }
    catch (e) { await c.query("ROLLBACK").catch(() => undefined); throw e; }
    finally { c.release(); }
  }
  private async fence(c: Client, holder: string): Promise<void> {
    const r = await c.query(`SELECT 1 FROM inventory_pool_state WHERE id = 1 AND lease_holder = $1 AND lease_expires_at > now() FOR UPDATE`, [holder]);
    if (!r.rowCount) throw new LeaseLostError();
  }
  private async lockFragrances(c: Client): Promise<Record<Fragrance, FragRow>> {
    const r = await c.query<FragRow>(`SELECT fragrance, physical_bottles, quarantined_bottles FROM inventory_fragrance ORDER BY fragrance FOR UPDATE`);
    return Object.fromEntries(r.rows.map((x) => [x.fragrance, x])) as Record<Fragrance, FragRow>;
  }
  private async move(c: Client, row: FragRow, kind: LedgerKind, physicalDelta: number, quarantineDelta: number, e: { sourceKey?: string | null; actor: string; runId?: string | null; detail?: Record<string, unknown> }): Promise<void> {
    row.physical_bottles += physicalDelta; row.quarantined_bottles += quarantineDelta;
    await c.query(`UPDATE inventory_fragrance SET physical_bottles = $2, quarantined_bottles = $3, updated_at = now() WHERE fragrance = $1`, [row.fragrance, row.physical_bottles, row.quarantined_bottles]);
    await c.query(`INSERT INTO inventory_ledger (fragrance, kind, physical_delta, quarantine_delta, physical_after, quarantine_after, source_key, actor, run_id, detail) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [row.fragrance, kind, physicalDelta, quarantineDelta, row.physical_bottles, row.quarantined_bottles, e.sourceKey ?? null, e.actor, e.runId ?? null, JSON.stringify(e.detail ?? {})]);
  }

  async acquireLease(holder: string, ttlMs: number): Promise<boolean> {
    const r = await this.pool.query(`UPDATE inventory_pool_state SET lease_holder = $1, lease_expires_at = now() + ($2 || ' milliseconds')::interval
      WHERE id = 1 AND (lease_holder IS NULL OR lease_expires_at <= now() OR lease_holder = $1)`, [holder, String(ttlMs)]);
    return (r.rowCount ?? 0) > 0;
  }
  async renewLease(holder: string, ttlMs: number): Promise<boolean> {
    const r = await this.pool.query(`UPDATE inventory_pool_state SET lease_expires_at = now() + ($2 || ' milliseconds')::interval WHERE id = 1 AND lease_holder = $1 AND lease_expires_at > now()`, [holder, String(ttlMs)]);
    return (r.rowCount ?? 0) > 0;
  }
  async releaseLease(holder: string): Promise<void> {
    await this.pool.query(`UPDATE inventory_pool_state SET lease_holder = NULL, lease_expires_at = NULL WHERE id = 1 AND lease_holder = $1`, [holder]);
  }
  async clock(): Promise<Date> { return (await this.pool.query(`SELECT clock_timestamp() AS t`)).rows[0].t; }
  async requestRun(): Promise<void> { await this.pool.query(`UPDATE inventory_pool_state SET requested_at = clock_timestamp() WHERE id = 1`); }
  async requestedAfter(t: Date): Promise<boolean> {
    const r = await this.pool.query(`SELECT 1 FROM inventory_pool_state WHERE id = 1 AND requested_at > $1`, [t]); return (r.rowCount ?? 0) > 0;
  }
  async load(): Promise<InventoryRecord> {
    const [s, f, b] = await Promise.all([
      this.pool.query(`SELECT seeded, rules, rules_version FROM inventory_pool_state WHERE id = 1`),
      this.pool.query<FragRow>(`SELECT fragrance, physical_bottles, quarantined_bottles FROM inventory_fragrance`),
      this.pool.query<{ option_key: string; on_hand: number }>(`SELECT option_key, on_hand FROM inventory_option_baseline`),
    ]);
    const physical = zeroByFragrance(), quarantined = zeroByFragrance();
    for (const r of f.rows) { physical[r.fragrance] = r.physical_bottles; quarantined[r.fragrance] = r.quarantined_bottles; }
    const parsed = s.rows[0].rules ? RulesSchema.safeParse(s.rows[0].rules) : null;
    // Stored rules that no longer validate fall back to the safe defaults, which are PAUSED.
    const rules: PoolRules = parsed?.success ? parsed.data : structuredClone(DEFAULT_RULES);
    return { seeded: s.rows[0].seeded, physical, quarantined, baselines: Object.fromEntries(b.rows.map((r) => [r.option_key, r.on_hand])), rules, rulesVersion: s.rows[0].rules_version };
  }
  async pendingIntents(): Promise<WriteIntent[]> {
    const r = await this.pool.query(`SELECT * FROM inventory_write_intent WHERE status = 'pending' ORDER BY created_at`);
    return r.rows.map((x) => ({ id: x.id, runId: x.run_id, optionKey: x.option_key, inventoryItemId: x.inventory_item_id, phase: x.phase, from: x.from_available, to: x.to_available, status: x.status, createdAt: x.created_at }));
  }
  async claimsBefore(t: Date): Promise<Claim[]> {
    const r = await this.pool.query(`SELECT source_key, fragrance, remaining, received_at FROM inventory_restock_claim WHERE status = 'awaiting' AND received_at < $1 ORDER BY received_at, source_key`, [t]);
    return r.rows.map((x) => ({ sourceKey: x.source_key, fragrance: x.fragrance, remaining: x.remaining, receivedAt: x.received_at }));
  }
  async commitReconciliation(holder: string, a: CommitArgs): Promise<void> {
    await this.tx(async (c) => {
      await this.fence(c, holder);
      const rows = await this.lockFragrances(c); const r = a.result; const sys = { actor: "system:rebalancer", runId: a.runId };
      for (const f of FRAGRANCES) {
        const row = rows[f];
        if (r.decrease[f]) await this.move(c, row, "shopify_decrease", -Math.min(r.decrease[f], row.physical_bottles), 0, { ...sys, detail: { optionDeltas: r.optionDeltas, observed: r.decrease[f] } });
        if (r.restocked[f]) await this.move(c, row, "return_restock", r.restocked[f], 0, { ...sys, detail: { claims: r.claimUse.filter((u) => u.fragrance === f) } });
        if (r.unexplained[f]) await this.move(c, row, "quarantine_add", 0, r.unexplained[f], { ...sys, detail: { optionDeltas: r.optionDeltas } });
      }
      for (const u of r.claimUse) {
        await c.query(`UPDATE inventory_restock_claim SET remaining = remaining - $3, status = CASE WHEN remaining - $3 <= 0 THEN 'matched' ELSE status END, resolved_at = CASE WHEN remaining - $3 <= 0 THEN now() ELSE resolved_at END WHERE source_key = $1 AND fragrance = $2 AND status = 'awaiting'`, [u.sourceKey, u.fragrance, u.used]);
      }
      await c.query(`UPDATE inventory_restock_claim SET status = 'expired', resolved_at = now() WHERE status = 'awaiting' AND received_at < $1`, [a.snapshotAt]);
      const late = await c.query(`SELECT source_key, fragrance, remaining FROM inventory_restock_claim WHERE status = 'awaiting' ORDER BY received_at, source_key`);
      for (const cl of late.rows) await this.consumeQuarantine(c, rows[cl.fragrance as Fragrance], cl.source_key, cl.remaining, a.runId);
      await c.query(`DELETE FROM inventory_option_baseline`);
      for (const [k, v] of Object.entries(a.snapshotOnHand)) await c.query(`INSERT INTO inventory_option_baseline (option_key, on_hand) VALUES ($1, $2)`, [k, v]);
    });
  }
  private async consumeQuarantine(c: Client, row: FragRow, sourceKey: string, remaining: number, runId: string | null): Promise<void> {
    const take = Math.min(remaining, row.quarantined_bottles); if (take <= 0) return;
    await this.move(c, row, "return_restock", take, -take, { actor: "system:webhook", runId, detail: { claim: sourceKey, fromQuarantine: true } });
    await c.query(`UPDATE inventory_restock_claim SET remaining = remaining - $3, status = CASE WHEN remaining - $3 <= 0 THEN 'matched' ELSE status END, resolved_at = CASE WHEN remaining - $3 <= 0 THEN now() ELSE resolved_at END WHERE source_key = $1 AND fragrance = $2`, [sourceKey, row.fragrance, take]);
  }
  async addIntent(holder: string, i: WriteIntent): Promise<void> {
    await this.tx(async (c) => {
      await this.fence(c, holder);
      await c.query(`INSERT INTO inventory_write_intent (id, run_id, option_key, inventory_item_id, phase, from_available, to_available, status) VALUES ($1,$2,$3,$4,$5,$6,$7,'pending')`, [i.id, i.runId, i.optionKey, i.inventoryItemId, i.phase, i.from, i.to]);
    });
  }
  async resolveIntent(holder: string, id: string, status: Exclude<IntentStatus, "pending">): Promise<void> {
    await this.tx(async (c) => {
      await this.fence(c, holder);
      const r = await c.query(`UPDATE inventory_write_intent SET status = $2, resolved_at = now() WHERE id = $1 AND status = 'pending' RETURNING option_key, from_available, to_available`, [id, status]);
      if (!r.rowCount || (status !== "applied" && status !== "assumed_applied")) return;
      const x = r.rows[0];
      await c.query(`UPDATE inventory_option_baseline SET on_hand = on_hand + $2, updated_at = now() WHERE option_key = $1`, [x.option_key, x.to_available - x.from_available]);
    });
  }
  async recordRun(run: RunRecord): Promise<void> {
    await this.pool.query(`INSERT INTO inventory_run (id, trigger, outcome, started_at, finished_at, detail) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING`, [run.id, run.trigger.slice(0, 80), run.outcome, run.startedAt, run.finishedAt, JSON.stringify(run.detail)]);
    // Keep the run log bounded (a sweep every 5 minutes); ledger and intents are kept.
    await this.pool.query(`DELETE FROM inventory_run WHERE finished_at < now() - interval '30 days'`);
  }
  async setAlerts(active: Alert[], scope: "run" | "all"): Promise<void> {
    await this.tx(async (c) => {
      const keys = active.map((a) => a.key);
      const prefixes = RUN_ALERT_PREFIXES.map((p) => p.replace(/[%_\\]/g, "\\$&") + "%");
      await c.query(scope === "all" ? `DELETE FROM inventory_alert WHERE NOT (key = ANY($1))` : `DELETE FROM inventory_alert WHERE NOT (key = ANY($1)) AND key LIKE ANY($2)`, scope === "all" ? [keys] : [keys, prefixes]);
      for (const a of active) await c.query(`INSERT INTO inventory_alert (key, level, message) VALUES ($1,$2,$3) ON CONFLICT (key) DO UPDATE SET level = EXCLUDED.level, message = EXCLUDED.message, last_seen_at = now()`, [a.key, a.level, a.message.slice(0, 500)]);
    });
  }
  async recordClaims(claims: NewClaim[]): Promise<number> {
    if (!claims.length) return 0;
    return this.tx(async (c) => {
      const seeded = (await c.query(`SELECT seeded FROM inventory_pool_state WHERE id = 1`)).rows[0].seeded as boolean;
      const rows = await this.lockFragrances(c); let n = 0;
      for (const cl of claims) {
        if (cl.bottles <= 0) continue;
        const ins = await c.query(`INSERT INTO inventory_restock_claim (source_key, fragrance, bottles, remaining, status, received_at) VALUES ($1,$2,$3,$3,'awaiting', clock_timestamp()) ON CONFLICT DO NOTHING RETURNING remaining`, [cl.sourceKey, cl.fragrance, cl.bottles]);
        if (!ins.rowCount) continue; n++;
        if (seeded) await this.consumeQuarantine(c, rows[cl.fragrance], cl.sourceKey, cl.bottles, null);
      }
      return n;
    });
  }
  async recordDemand(lines: DemandLine[]): Promise<void> {
    for (const l of lines) await this.pool.query(`INSERT INTO inventory_demand (source_key, option_key, units, occurred_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [l.sourceKey, l.optionKey, l.units, l.at]);
  }
  async unitsSoldSince(t: Date): Promise<Record<string, number>> {
    const r = await this.pool.query(`SELECT option_key, SUM(units)::int AS units FROM inventory_demand WHERE occurred_at >= $1 GROUP BY option_key`, [t]);
    return Object.fromEntries(r.rows.map((x) => [x.option_key, x.units]));
  }
  async seed(holder: string, counts: ByFragrance, onHand: Record<string, number>, actor: string, reason: string): Promise<void> {
    await this.tx(async (c) => {
      await this.fence(c, holder);
      if ((await c.query(`SELECT seeded FROM inventory_pool_state WHERE id = 1`)).rows[0].seeded) throw new AlreadySeededError();
      const rows = await this.lockFragrances(c);
      for (const f of FRAGRANCES) await this.move(c, rows[f], "seed", counts[f] - rows[f].physical_bottles, -rows[f].quarantined_bottles, { actor, detail: { reason } });
      await c.query(`DELETE FROM inventory_option_baseline`);
      for (const [k, v] of Object.entries(onHand)) await c.query(`INSERT INTO inventory_option_baseline (option_key, on_hand) VALUES ($1, $2)`, [k, v]);
      await c.query(`UPDATE inventory_pool_state SET seeded = true, updated_at = now() WHERE id = 1`);
    });
  }
  async adjust(holder: string, f: Fragrance, delta: number, kind: "stock_take" | "manual_adjustment", actor: string, reason: string, sourceKey: string) {
    return this.tx(async (c) => {
      await this.fence(c, holder);
      if (!(await c.query(`SELECT seeded FROM inventory_pool_state WHERE id = 1`)).rows[0].seeded) throw new NotSeededError();
      const rows = await this.lockFragrances(c);
      if ((await c.query(`SELECT 1 FROM inventory_ledger WHERE source_key = $1 AND fragrance = $2`, [sourceKey, f])).rowCount) return { physical: rows[f].physical_bottles, replay: true };
      if (rows[f].physical_bottles + delta < 0) throw new InventoryInputError("That would take the count below zero.");
      await this.move(c, rows[f], kind, delta, 0, { sourceKey, actor, detail: { reason } });
      return { physical: rows[f].physical_bottles, replay: false };
    });
  }
  async resolveQuarantine(holder: string, f: Fragrance, action: "accept" | "discard", bottles: number, actor: string, reason: string, sourceKey: string) {
    return this.tx(async (c) => {
      await this.fence(c, holder);
      const rows = await this.lockFragrances(c);
      if ((await c.query(`SELECT 1 FROM inventory_ledger WHERE source_key = $1 AND fragrance = $2`, [sourceKey, f])).rowCount) return { replay: true };
      if (!Number.isInteger(bottles) || bottles <= 0 || bottles > rows[f].quarantined_bottles) throw new InventoryInputError(`Only ${rows[f].quarantined_bottles} bottle(s) are held for review.`);
      await this.move(c, rows[f], action === "accept" ? "quarantine_accept" : "quarantine_discard", action === "accept" ? bottles : 0, -bottles, { sourceKey, actor, detail: { reason } });
      return { replay: false };
    });
  }
  async setRules(rules: PoolRules, expected: number, actor: string): Promise<number> {
    const r = await this.pool.query(`UPDATE inventory_pool_state SET rules = $1, rules_version = rules_version + 1, rules_updated_by = $3, updated_at = now() WHERE id = 1 AND rules_version = $2 RETURNING rules_version`, [JSON.stringify(rules), expected, actor]);
    if (!r.rowCount) throw new RulesVersionError();
    return r.rows[0].rules_version;
  }
  async recentLedger(limit: number): Promise<LedgerEntry[]> {
    const r = await this.pool.query(`SELECT * FROM inventory_ledger ORDER BY id DESC LIMIT $1`, [limit]);
    return r.rows.map((x) => ({ fragrance: x.fragrance, kind: x.kind, physicalDelta: x.physical_delta, quarantineDelta: x.quarantine_delta, physicalAfter: x.physical_after, quarantineAfter: x.quarantine_after, sourceKey: x.source_key, actor: x.actor, runId: x.run_id, detail: x.detail, at: x.created_at }));
  }
  async recentRuns(limit: number): Promise<RunRecord[]> {
    const r = await this.pool.query(`SELECT * FROM inventory_run ORDER BY finished_at DESC LIMIT $1`, [limit]);
    return r.rows.map((x) => ({ id: x.id, trigger: x.trigger, outcome: x.outcome, startedAt: x.started_at, finishedAt: x.finished_at, detail: x.detail }));
  }
  async activeAlerts(): Promise<ActiveAlert[]> {
    const r = await this.pool.query(`SELECT * FROM inventory_alert ORDER BY level, key`);
    return r.rows.map((x) => ({ key: x.key, level: x.level, message: x.message, firstSeenAt: x.first_seen_at, lastSeenAt: x.last_seen_at }));
  }
}
