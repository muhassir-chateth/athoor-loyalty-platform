import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import PgBoss from "pg-boss";
import type { AppConfig } from "./config.js";

/**
 * Job-queue factory (pg-boss, backed by the same Postgres instance — no extra
 * infra). All outbound Admin API and email work is deferred here rather than
 * run synchronously in request/webhook handlers (Requirement 13.2).
 *
 * TLS: pg-boss constructs a pg.Pool directly from the config object, so the
 * ssl option is the only way to supply CA trust.  See db.ts for why sslmode
 * must be stripped from the connection string when ssl.ca is provided.
 * rejectUnauthorized must never be false (Req 11.11).
 *
 * task-1.1 establishes the factory only; job registration/backoff policies are
 * added by later tasks (e.g. discount-code generation in task 5.3).
 */

function loadCA(): string | undefined {
  const repoCA = join(dirname(fileURLToPath(import.meta.url)), "..", "supabase-stage-root.crt");
  if (existsSync(repoCA)) return readFileSync(repoCA, "utf8");
  const envCA = process.env.NODE_EXTRA_CA_CERTS;
  if (envCA && existsSync(envCA)) return readFileSync(envCA, "utf8");
  return undefined;
}

function stripSslMode(connStr: string): string {
  try {
    const u = new URL(connStr);
    u.searchParams.delete("sslmode");
    return u.toString();
  } catch {
    return connStr;
  }
}

export function createQueue(config: AppConfig): PgBoss {
  const ca = config.database.ssl ? loadCA() : undefined;

  let connectionString =
    config.database.connectionString ??
    `postgres://${config.database.user ?? ""}:${config.database.password ?? ""}` +
      `@${config.database.host ?? "localhost"}:${config.database.port ?? 5432}` +
      `/${config.database.database ?? ""}`;

  // Strip sslmode so pg uses the ssl object for certificate verification.
  if (ca && config.database.connectionString) {
    connectionString = stripSslMode(connectionString);
  }

  const ssl = config.database.ssl
    ? ca
      ? { rejectUnauthorized: true as const, ca }
      : true
    : undefined;

  const boss = new PgBoss({
    connectionString,
    ...(ssl ? { ssl } : {}),
    ...QUEUE_IDLE_POLICY,
  });
  enableLocalWakeups(boss);
  return boss;
}

/**
 * IDLE TRAFFIC POLICY.
 *
 * WHY: on the zero-cost host every byte this service sends to the external
 * database counts against Render's 5 GB/month outbound allowance, and an
 * overage is billed. pg-boss's defaults poll each queue every 2 s and run a
 * cron monitor and cron worker, so an IDLE process sent ~16-28 MB/hour
 * (production: 3.48 GB in the first 212 awake hours of December). Kept awake
 * around the clock that is ~12 GB/month.
 *
 * - `pollingIntervalSeconds: 30` cuts idle polling 15x. Latency is preserved by
 *   `enableLocalWakeups`: every job this process publishes wakes its worker
 *   at once, and a worker that received a full batch fetches again
 *   immediately, so a backlog drains continuously rather than one batch per
 *   interval. Only jobs created elsewhere, delayed jobs (`startAfter`) and
 *   retries wait for the next poll (at most 30 s).
 * - `schedule: false` disables pg-boss's cron timekeeper. Nothing uses pg-boss
 *   cron: recurring work is persisted due work (src/scheduling/dueWork.ts),
 *   and `unschedule` still works because it is a plain SQL call.
 * - Supervision/maintenance (expiry, retry, archival) is left at its default.
 */
export const QUEUE_IDLE_POLICY = {
  pollingIntervalSeconds: 30,
  schedule: false,
} as const;

type WorkHandler = (jobs: unknown[]) => unknown;

/** The slice of pg-boss that {@link enableLocalWakeups} wraps. */
export interface WakeableBoss {
  work(name: string, ...args: unknown[]): Promise<string>;
  send(...args: unknown[]): Promise<string | null>;
  notifyWorker(workerId: string): void;
}

/**
 * Makes in-process publishing wake the matching worker immediately, and makes
 * a worker that received a full batch fetch again without waiting for the
 * polling interval. Mutates and returns the same instance so every existing
 * call site (enqueuers, schedulers, registrations) is covered without change.
 */
export function enableLocalWakeups<T extends WakeableBoss>(boss: T): T {
  const workersByQueue = new Map<string, Set<string>>();
  const originalWork = boss.work.bind(boss);
  const originalSend = boss.send.bind(boss);

  boss.work = (async (name: string, ...args: unknown[]): Promise<string> => {
    const handlerIndex = args.findIndex((a) => typeof a === "function");
    const options =
      handlerIndex > 0 && typeof args[0] === "object" && args[0] !== null
        ? (args[0] as { batchSize?: number })
        : {};
    const batchSize = options.batchSize ?? 1;
    let workerId: string | undefined;
    if (handlerIndex >= 0) {
      const handler = args[handlerIndex] as WorkHandler;
      args[handlerIndex] = async (jobs: unknown[]) => {
        try {
          return await handler(jobs);
        } finally {
          // A full batch suggests more are waiting: skip the polling delay.
          if (workerId && Array.isArray(jobs) && jobs.length >= batchSize) {
            boss.notifyWorker(workerId);
          }
        }
      };
    }
    workerId = await originalWork(name, ...args);
    let ids = workersByQueue.get(name);
    if (!ids) workersByQueue.set(name, (ids = new Set()));
    ids.add(workerId);
    return workerId;
  }) as T["work"];

  boss.send = (async (...args: unknown[]): Promise<string | null> => {
    const id = await originalSend(...args);
    const first = args[0];
    const queue =
      typeof first === "string"
        ? first
        : typeof first === "object" && first !== null
          ? (first as { name?: string }).name
          : undefined;
    // null = not created (e.g. singletonKey dedupe): nothing new to fetch.
    if (id !== null && queue) {
      for (const workerId of workersByQueue.get(queue) ?? []) boss.notifyWorker(workerId);
    }
    return id;
  }) as T["send"];

  return boss;
}
