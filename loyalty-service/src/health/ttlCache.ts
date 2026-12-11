/**
 * Tiny TTL memo for the DATABASE-BACKED blocks of `/health`.
 *
 * WHY: Render's platform health check polls `/health` every few seconds, and
 * each call ran six queries (scheduling, backups, market config x3, channels).
 * Measured on staging that was ~9,500 round-trips per idle hour — the largest
 * remaining source of outbound traffic after the queue fix, on a host whose
 * 5 GB/month outbound allowance is shared with everything else.
 *
 * SEMANTICS (unchanged for every consumer):
 * - Only SUCCESSFUL results are cached. A failed lookup is never stored, so the
 *   block is omitted exactly as before and retried on the next call.
 * - A value is at most `ttlMs` old. The default 60 s is far inside every grace
 *   period a monitor reads (overdue jobs: hours; backup staleness: 26 h).
 * - Concurrent callers during a refresh share one in-flight lookup.
 * - External pingers (every 5–10 min) always miss the cache, so they still
 *   exercise the database — which is what keeps a free Supabase project active.
 */
export const HEALTH_BLOCK_TTL_MS = 60_000;

export interface TtlCache {
  get<T>(key: string, load: () => Promise<T>): Promise<T>;
}

export function createTtlCache(ttlMs: number = HEALTH_BLOCK_TTL_MS, now: () => number = Date.now): TtlCache {
  const values = new Map<string, { value: unknown; at: number }>();
  const inflight = new Map<string, Promise<unknown>>();
  return {
    async get<T>(key: string, load: () => Promise<T>): Promise<T> {
      const hit = values.get(key);
      if (hit && now() - hit.at < ttlMs) return hit.value as T;
      const running = inflight.get(key);
      if (running) return running as Promise<T>;
      const p = (async () => {
        try {
          const value = await load();
          values.set(key, { value, at: now() });
          return value;
        } finally {
          inflight.delete(key);
        }
      })();
      inflight.set(key, p);
      return p;
    },
  };
}
