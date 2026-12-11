/**
 * Retention purge for operational records (compliance draft 2, "Retention schedule").
 *
 * Deletes ONLY two operational tables, and only rows past their retention period:
 *   - webhook_events with status 'processed' older than `webhookEventsDays`
 *     (default 90). Rows that are still 'received' or 'failed' are kept for
 *     investigation; the table stores a payload HASH, never the payload, so no
 *     personal data is held here in the first place.
 *   - idempotency_keys older than `idempotencyKeysDays` (default 7). The replay
 *     window is 24 hours (IDEMPOTENCY_WINDOW_HOURS), so a week is a wide margin.
 *
 * Never touches the ledger, point lots, customers or any audit table.
 * Deletes in bounded batches so a large backlog cannot hold long locks, and
 * refuses a policy shorter than the safety floors (a misconfiguration must not
 * be able to delete webhook dedupe anchors that Shopify could still retry, or
 * idempotency keys inside their replay window).
 */
import type { Queryable } from "../ledger/repository.js";
import type { RecurringScheduler } from "../scheduler.js";

export const RETENTION_PURGE_JOB = "retention-purge" as const;

export interface RetentionPolicy {
  webhookEventsDays: number;
  idempotencyKeysDays: number;
  batchSize: number;
  /** Upper bound on batches per table per run, so one run always terminates. */
  maxBatches: number;
}

export const DEFAULT_RETENTION_POLICY: Readonly<RetentionPolicy> = Object.freeze({
  webhookEventsDays: 90,
  idempotencyKeysDays: 7,
  batchSize: 500,
  maxBatches: 200,
});

/** Shopify retries a failed delivery for up to 48 hours; keep dedupe anchors well beyond that. */
export const MIN_WEBHOOK_EVENTS_DAYS = 30;
/** Never delete inside (or right at the edge of) the 24-hour idempotency replay window. */
export const MIN_IDEMPOTENCY_KEYS_DAYS = 2;

export interface RetentionPurgeResult {
  webhookEventsDeleted: number;
  idempotencyKeysDeleted: number;
  /** True when a table hit `maxBatches`; the remainder is purged on the next run. */
  truncated: boolean;
}

export class RetentionPolicyError extends Error {}

export function validateRetentionPolicy(policy: RetentionPolicy): void {
  const intOk = (n: number) => Number.isSafeInteger(n) && n > 0;
  if (!intOk(policy.webhookEventsDays) || policy.webhookEventsDays < MIN_WEBHOOK_EVENTS_DAYS) {
    throw new RetentionPolicyError(`webhookEventsDays must be an integer >= ${MIN_WEBHOOK_EVENTS_DAYS}`);
  }
  if (!intOk(policy.idempotencyKeysDays) || policy.idempotencyKeysDays < MIN_IDEMPOTENCY_KEYS_DAYS) {
    throw new RetentionPolicyError(`idempotencyKeysDays must be an integer >= ${MIN_IDEMPOTENCY_KEYS_DAYS}`);
  }
  if (!intOk(policy.batchSize) || policy.batchSize > 5000) {
    throw new RetentionPolicyError("batchSize must be an integer between 1 and 5000");
  }
  if (!intOk(policy.maxBatches)) {
    throw new RetentionPolicyError("maxBatches must be a positive integer");
  }
}

// Parameterised and fixed SQL: table and column names are constants, values are bound.
export const PURGE_WEBHOOK_EVENTS_SQL = `
  DELETE FROM webhook_events
   WHERE id IN (
     SELECT id FROM webhook_events
      WHERE status = 'processed'
        AND received_at < now() - make_interval(days => $1::int)
      ORDER BY received_at
      LIMIT $2::int)`;

export const PURGE_IDEMPOTENCY_KEYS_SQL = `
  DELETE FROM idempotency_keys
   WHERE key IN (
     SELECT key FROM idempotency_keys
      WHERE created_at < now() - make_interval(days => $1::int)
      ORDER BY created_at
      LIMIT $2::int)`;

async function purgeInBatches(
  db: Queryable,
  sql: string,
  days: number,
  policy: RetentionPolicy,
): Promise<{ deleted: number; truncated: boolean }> {
  let deleted = 0;
  for (let i = 0; i < policy.maxBatches; i++) {
    const res = await db.query(sql, [days, policy.batchSize]);
    const n = res.rowCount ?? 0;
    deleted += n;
    if (n < policy.batchSize) return { deleted, truncated: false };
  }
  return { deleted, truncated: true };
}

export async function runRetentionPurge(
  db: Queryable,
  policy: RetentionPolicy = DEFAULT_RETENTION_POLICY,
): Promise<RetentionPurgeResult> {
  validateRetentionPolicy(policy);
  const webhooks = await purgeInBatches(db, PURGE_WEBHOOK_EVENTS_SQL, policy.webhookEventsDays, policy);
  const idem = await purgeInBatches(db, PURGE_IDEMPOTENCY_KEYS_SQL, policy.idempotencyKeysDays, policy);
  return {
    webhookEventsDeleted: webhooks.deleted,
    idempotencyKeysDeleted: idem.deleted,
    truncated: webhooks.truncated || idem.truncated,
  };
}

export interface RetentionPurgeJobDeps {
  db: Queryable;
  policy?: RetentionPolicy;
  /** Counts only; never logs row contents. */
  onResult?: (result: RetentionPurgeResult) => void;
}

/** Registers the daily purge on the due-work scheduler (cadence from `scheduled_runs`, default daily). */
export async function registerRetentionPurgeJob(
  scheduler: RecurringScheduler,
  deps: RetentionPurgeJobDeps,
): Promise<void> {
  const policy = deps.policy ?? DEFAULT_RETENTION_POLICY;
  validateRetentionPolicy(policy); // fail at boot, not at 3 a.m.
  await scheduler.schedule(RETENTION_PURGE_JOB, "30 4 * * *", async () => {
    const result = await runRetentionPurge(deps.db, policy);
    deps.onResult?.(result);
  });
}
