import { ShopifyAdminRequestError } from "./graphqlClient.js";
import type { MetafieldFailureRecorder, MetafieldWriteFailure } from "./metafieldCache.js";

/**
 * Makes exhausted metafield-cache writes VISIBLE (Req 15.6 "record the failure").
 *
 * WHY: the writer is non-fatal by design — the ledger stays authoritative and the
 * job completes — and the default recorder kept failures only in memory, where
 * nothing read them. On staging that hid a permission gap for months: every
 * write was denied (missing `write_customers`), every job reported "completed",
 * and the storefront showed July's balance. This recorder counts failures and
 * publishes the counts on `/health`, where the daily watchdog alerts on them.
 *
 * PRIVACY: publishes counts, a timestamp and a closed-set error CLASS only. No
 * customer id or GID, no snapshot values, no error message text (Admin messages
 * can echo identifiers). One stderr line per failure carries the class only.
 */
export type MetafieldFailureClass =
  | "access_denied"
  | "unauthorized"
  | "user_error"
  | "throttled_or_unavailable"
  | "request_failed"
  | "unknown";

export const METAFIELD_FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Bound on retained timestamps; beyond this the 24 h count saturates (reported as such). */
const MAX_TRACKED = 1000;

export interface MetafieldCacheHealth {
  failuresSinceBoot: number;
  failuresLast24h: number;
  /** True when more than MAX_TRACKED failures fell inside the window. */
  last24hSaturated: boolean;
  lastFailureAt: string | null;
  lastFailureClass: MetafieldFailureClass | null;
  byClass: Partial<Record<MetafieldFailureClass, number>>;
  /**
   * Writes SKIPPED because the Shopify customer no longer exists (deleted in
   * Shopify; the loyalty row and ledger correctly remain). Expected data, not a
   * failure: kept out of `failures*` so the watchdog only alerts on real faults.
   */
  ownerMissingSinceBoot: number;
  ownerMissingLast24h: number;
}

export function classifyMetafieldFailure(error: unknown): MetafieldFailureClass {
  if (error instanceof ShopifyAdminRequestError) {
    if ((error.graphqlErrors ?? []).some((m) => /access denied/i.test(m))) return "access_denied";
    if (error.statusCode === 401 || error.statusCode === 403) return "unauthorized";
    if ((error.userErrors ?? []).length > 0) return "user_error";
    if (error.statusCode !== undefined && (error.statusCode === 429 || error.statusCode >= 500)) {
      return "throttled_or_unavailable";
    }
    return "request_failed";
  }
  if (error instanceof Error && /throttl/i.test(error.name + " " + error.message)) {
    return "throttled_or_unavailable";
  }
  return "unknown";
}

export class CountingMetafieldFailureRecorder implements MetafieldFailureRecorder {
  private total = 0;
  private readonly recent: number[] = [];
  private saturated = false;
  private lastAt: number | null = null;
  private lastClass: MetafieldFailureClass | null = null;
  private readonly byClass: Partial<Record<MetafieldFailureClass, number>> = {};
  private ownerMissingTotal = 0;
  private readonly ownerMissingRecent: number[] = [];

  constructor(
    private readonly now: () => number = Date.now,
    private readonly log: (line: string) => void = (l) => process.stderr.write(l),
  ) {}

  async recordFailure(failure: MetafieldWriteFailure): Promise<void> {
    try {
      const cls = classifyMetafieldFailure(failure.error);
      const at = this.now();
      this.total++;
      this.byClass[cls] = (this.byClass[cls] ?? 0) + 1;
      this.lastAt = at;
      this.lastClass = cls;
      this.recent.push(at);
      if (this.recent.length > MAX_TRACKED) {
        this.recent.shift();
        this.saturated = true;
      }
      this.log(`[metafieldCache] write failed after ${failure.attempts} attempts: ${cls}\n`);
    } catch {
      // MUST NOT throw (see MetafieldFailureRecorder).
    }
  }

  async recordOwnerMissing(_customerGid: string): Promise<void> {
    try {
      this.ownerMissingTotal++;
      this.ownerMissingRecent.push(this.now());
      if (this.ownerMissingRecent.length > MAX_TRACKED) this.ownerMissingRecent.shift();
      this.log(`[metafieldCache] write skipped: customer no longer exists in Shopify\n`);
    } catch {
      // MUST NOT throw.
    }
  }
  snapshot(): MetafieldCacheHealth {
    const cutoff = this.now() - METAFIELD_FAILURE_WINDOW_MS;
    while (this.ownerMissingRecent.length && this.ownerMissingRecent[0]! <= cutoff) this.ownerMissingRecent.shift();
    while (this.recent.length && this.recent[0]! <= cutoff) {
      this.recent.shift();
      this.saturated = false;
    }
    return {
      failuresSinceBoot: this.total,
      failuresLast24h: this.recent.length,
      last24hSaturated: this.saturated,
      lastFailureAt: this.lastAt === null ? null : new Date(this.lastAt).toISOString(),
      lastFailureClass: this.lastClass,
      byClass: { ...this.byClass },
      ownerMissingSinceBoot: this.ownerMissingTotal,
      ownerMissingLast24h: this.ownerMissingRecent.length,
    };
  }
}
