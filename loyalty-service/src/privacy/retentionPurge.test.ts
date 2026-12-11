import { describe, expect, it } from "vitest";
import {
  DEFAULT_RETENTION_POLICY,
  PURGE_IDEMPOTENCY_KEYS_SQL,
  PURGE_WEBHOOK_EVENTS_SQL,
  registerRetentionPurgeJob,
  RETENTION_PURGE_JOB,
  RetentionPolicyError,
  runRetentionPurge,
} from "./retentionPurge.js";

type Call = { sql: string; values: unknown[] };

/** Fake db: returns the queued rowCounts per statement in order, then 0. */
function fakeDb(counts: Record<"webhook" | "idem", number[]>) {
  const calls: Call[] = [];
  const db = {
    async query(sql: string, values: unknown[] = []) {
      calls.push({ sql, values });
      const key = sql === PURGE_WEBHOOK_EVENTS_SQL ? "webhook" : sql === PURGE_IDEMPOTENCY_KEYS_SQL ? "idem" : null;
      if (!key) throw new Error("unexpected SQL: " + sql);
      return { rows: [], rowCount: counts[key].shift() ?? 0 } as never;
    },
  };
  return { db, calls };
}

describe("retention purge", () => {
  it("deletes only processed webhook events and old idempotency keys, with bound values", async () => {
    const { db, calls } = fakeDb({ webhook: [3], idem: [2] });
    const result = await runRetentionPurge(db);
    expect(result).toEqual({ webhookEventsDeleted: 3, idempotencyKeysDeleted: 2, truncated: false });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({ sql: PURGE_WEBHOOK_EVENTS_SQL, values: [90, 500] });
    expect(calls[1]).toEqual({ sql: PURGE_IDEMPOTENCY_KEYS_SQL, values: [7, 500] });
    expect(PURGE_WEBHOOK_EVENTS_SQL).toContain("status = 'processed'");
  });

  it("never touches the ledger or customer tables", () => {
    for (const sql of [PURGE_WEBHOOK_EVENTS_SQL, PURGE_IDEMPOTENCY_KEYS_SQL]) {
      expect(sql).not.toMatch(/ledger_entries|point_lots|customers|redemptions|audit/i);
    }
  });

  it("keeps deleting full batches and stops at the first partial batch", async () => {
    const policy = { ...DEFAULT_RETENTION_POLICY, batchSize: 10 };
    const { db, calls } = fakeDb({ webhook: [10, 10, 4], idem: [0] });
    const result = await runRetentionPurge(db, policy);
    expect(result.webhookEventsDeleted).toBe(24);
    expect(calls.filter((c) => c.sql === PURGE_WEBHOOK_EVENTS_SQL)).toHaveLength(3);
    expect(result.truncated).toBe(false);
  });

  it("is bounded per run and reports truncation", async () => {
    const policy = { ...DEFAULT_RETENTION_POLICY, batchSize: 1, maxBatches: 3 };
    const { db } = fakeDb({ webhook: [1, 1, 1, 1, 1], idem: [] });
    const result = await runRetentionPurge(db, policy);
    expect(result).toMatchObject({ webhookEventsDeleted: 3, truncated: true });
  });

  it.each([
    [{ webhookEventsDays: 29 }],
    [{ idempotencyKeysDays: 1 }],
    [{ batchSize: 0 }],
    [{ batchSize: 10_000 }],
    [{ maxBatches: 0 }],
    [{ webhookEventsDays: 90.5 }],
  ])("refuses an unsafe policy %o before running any SQL", async (override) => {
    const { db, calls } = fakeDb({ webhook: [], idem: [] });
    await expect(runRetentionPurge(db, { ...DEFAULT_RETENTION_POLICY, ...override })).rejects.toBeInstanceOf(RetentionPolicyError);
    expect(calls).toHaveLength(0);
  });

  it("registers one daily job that runs the purge and reports counts", async () => {
    const { db } = fakeDb({ webhook: [1], idem: [0] });
    const jobs: Array<{ name: string; handler: () => Promise<void> }> = [];
    const results: unknown[] = [];
    await registerRetentionPurgeJob(
      { schedule: async (name, _cron, handler) => { jobs.push({ name, handler }); } },
      { db, onResult: (r) => results.push(r) },
    );
    expect(jobs.map((j) => j.name)).toEqual([RETENTION_PURGE_JOB]);
    await jobs[0]!.handler();
    expect(results).toEqual([{ webhookEventsDeleted: 1, idempotencyKeysDeleted: 0, truncated: false }]);
  });

  it("fails at registration (boot) on an unsafe policy", async () => {
    const { db } = fakeDb({ webhook: [], idem: [] });
    await expect(
      registerRetentionPurgeJob({ schedule: async () => {} }, { db, policy: { ...DEFAULT_RETENTION_POLICY, idempotencyKeysDays: 1 } }),
    ).rejects.toBeInstanceOf(RetentionPolicyError);
  });
});
