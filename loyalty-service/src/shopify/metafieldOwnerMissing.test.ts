/**
 * Regression tests for the recurring daily `metafieldCache` user_error failures
 * (production /health: 7 per day, every day, all class `user_error`, all inside
 * the rolling-24h reconciliation pass that currently lands at ~16:13–16:15 UTC).
 *
 * ROOT CAUSE: reconciliation walks EVERY `customers` row and refreshes the
 * Shopify metafield cache for each. Shopify's own event log shows 9 customers
 * that were created and later deleted in Shopify; the loyalty rows (and their
 * ledgers) correctly remain. `metafieldsSet` against a deleted owner returns a
 * userError, which the writer retried 5 times (1+2+4+8 s backoff, ~16.3 s per
 * customer, visible as 16.3 s gaps between successful writes) and then counted
 * as a cache failure, every day, forever.
 *
 * FIX: userErrors are deterministic, so they are not retried; after one, a
 * read-only `customer(id)` lookup tells "deleted in Shopify" (skip, counted
 * separately) from a real fault (still recorded as a failure, still alerts).
 */
import { describe, expect, it } from "vitest";
import type { Sleeper } from "./adminGateway.js";
import { ShopifyThrottleError } from "./adminGateway.js";
import { ShopifyGraphqlMetafieldClient } from "./adminClient.js";
import { ShopifyAdminRequestError, type FetchLike } from "./graphqlClient.js";
import {
  InMemoryFailureRecorder,
  isPermanentWriteRejection,
  MetafieldCacheWriter,
  processMetafieldCacheJob,
  type CacheSnapshot,
  type CustomerMetafieldClient,
  type MetafieldWriteInput,
} from "./metafieldCache.js";
import { CountingMetafieldFailureRecorder } from "./metafieldFailureMonitor.js";
import type { Queryable } from "../ledger/repository.js";

const GID = "gid://shopify/Customer/9001";
const SNAPSHOT: CacheSnapshot = {
  pointsBalance: 50,
  balance: 50,
  tier: "bronze",
  lifetimeSpendGBP: 0,
  progressToNextTierGBP: 300,
  referralCode: "ATH-TEST-0001",
  computedAt: "2026-12-21T16:14:00.000Z",
};

const ownerUserError = () =>
  new ShopifyAdminRequestError("Shopify metafieldsSet returned userErrors.", {
    userErrors: [{ field: ["metafields", "0", "ownerId"], message: "Owner does not exist." }],
  });

/** Fake client that always throws `error`, with a scripted existence answer. */
class RejectingClient implements CustomerMetafieldClient {
  writes = 0;
  lookups = 0;
  constructor(
    private readonly error: () => unknown,
    private readonly exists?: () => Promise<boolean | null>,
  ) {
    if (exists) {
      this.customerExists = async () => {
        this.lookups++;
        return exists();
      };
    }
  }
  customerExists?: (gid: string) => Promise<boolean | null>;
  async writeCustomerMetafields(_input: MetafieldWriteInput): Promise<void> {
    this.writes++;
    throw this.error();
  }
}

function sleeper(): { sleep: Sleeper; delays: number[] } {
  const delays: number[] = [];
  return { sleep: async (ms) => void delays.push(ms), delays };
}

describe("isPermanentWriteRejection", () => {
  it("is true only for Shopify userErrors", () => {
    expect(isPermanentWriteRejection(ownerUserError())).toBe(true);
    expect(isPermanentWriteRejection(new ShopifyAdminRequestError("x", { statusCode: 503 }))).toBe(false);
    expect(isPermanentWriteRejection(new ShopifyAdminRequestError("x", { userErrors: [] }))).toBe(false);
    expect(isPermanentWriteRejection(new ShopifyThrottleError("throttled"))).toBe(false);
    expect(isPermanentWriteRejection(new Error("socket hang up"))).toBe(false);
  });
});

describe("MetafieldCacheWriter — customer deleted in Shopify", () => {
  it("skips after ONE attempt, no backoff, and records owner-missing instead of a failure", async () => {
    const client = new RejectingClient(ownerUserError, async () => false);
    const recorder = new CountingMetafieldFailureRecorder(() => 1_000, () => {});
    const { sleep, delays } = sleeper();
    const writer = new MetafieldCacheWriter(client, { sleep, recorder });

    const outcome = await writer.write(GID, SNAPSHOT);

    expect(outcome).toEqual({ status: "skipped_owner_missing", attempts: 1 });
    expect(client.writes).toBe(1);
    expect(client.lookups).toBe(1);
    expect(delays).toEqual([]);
    expect(recorder.snapshot()).toMatchObject({
      failuresSinceBoot: 0,
      failuresLast24h: 0,
      ownerMissingSinceBoot: 1,
      ownerMissingLast24h: 1,
    });
  });

  it("still records a real user_error (customer exists) as a failure, without retrying", async () => {
    const client = new RejectingClient(ownerUserError, async () => true);
    const recorder = new InMemoryFailureRecorder();
    const { sleep, delays } = sleeper();
    const outcome = await new MetafieldCacheWriter(client, { sleep, recorder }).write(GID, SNAPSHOT);

    expect(outcome.status).toBe("preserved_last_known_good");
    expect(outcome.attempts).toBe(1);
    expect(client.writes).toBe(1);
    expect(delays).toEqual([]);
    expect(recorder.failures).toHaveLength(1);
    expect(recorder.failures[0]?.attempts).toBe(1);
  });

  it.each([
    ["the lookup is inconclusive (null)", async () => null],
    ["the lookup throws", async () => {
      throw new Error("network");
    }],
  ])("treats a userError as a failure when %s — an outage is never read as a deletion", async (_l, exists) => {
    const client = new RejectingClient(ownerUserError, exists as () => Promise<boolean | null>);
    const recorder = new InMemoryFailureRecorder();
    const outcome = await new MetafieldCacheWriter(client, { sleep: sleeper().sleep, recorder }).write(GID, SNAPSHOT);
    expect(outcome.status).toBe("preserved_last_known_good");
    expect(recorder.failures).toHaveLength(1);
  });

  it("keeps the original behaviour for clients without an existence check (one attempt, failure recorded)", async () => {
    const client = new RejectingClient(ownerUserError);
    const recorder = new InMemoryFailureRecorder();
    const outcome = await new MetafieldCacheWriter(client, { sleep: sleeper().sleep, recorder }).write(GID, SNAPSHOT);
    expect(outcome.status).toBe("preserved_last_known_good");
    expect(client.writes).toBe(1);
    expect(recorder.failures).toHaveLength(1);
  });

  it("keeps the full 5-attempt backoff for throttling and outages, and never looks the customer up", async () => {
    for (const err of [() => new ShopifyThrottleError("THROTTLED"), () => new ShopifyAdminRequestError("x", { statusCode: 503 })]) {
      const client = new RejectingClient(err, async () => false);
      const recorder = new InMemoryFailureRecorder();
      const { sleep, delays } = sleeper();
      const outcome = await new MetafieldCacheWriter(client, { sleep, recorder }).write(GID, SNAPSHOT);
      expect(outcome.status).toBe("preserved_last_known_good");
      expect(client.writes).toBe(5);
      expect(delays).toEqual([1000, 2000, 4000, 8000]);
      expect(client.lookups).toBe(0);
      expect(recorder.failures).toHaveLength(1);
    }
  });

  it("a recorder whose recordOwnerMissing throws cannot make the write fatal", async () => {
    const client = new RejectingClient(ownerUserError, async () => false);
    const recorder = {
      recordFailure: async () => {},
      recordOwnerMissing: async () => {
        throw new Error("boom");
      },
    };
    await expect(new MetafieldCacheWriter(client, { sleep: sleeper().sleep, recorder }).write(GID, SNAPSHOT)).resolves.toEqual({
      status: "skipped_owner_missing",
      attempts: 1,
    });
  });
});

describe("processMetafieldCacheJob — deleted Shopify customer", () => {
  it("reports skipped_owner_missing for the reconciliation pass", async () => {
    const db: Queryable = {
      async query(text: string) {
        let rows: unknown[] = [];
        if (text.includes("FROM customers")) rows = [{ shopify_customer_id: 9001, tier: "bronze", lifetime_spend_gbp: "0", referral_code: "ATH-TEST-0001" }];
        else if (text.includes("SUM(points)")) rows = [{ balance: "50" }];
        else if (text.includes("SUM(remaining_points)")) rows = [{ spendable: "50" }];
        return { rows, rowCount: rows.length, command: "SELECT", oid: 0, fields: [] } as never;
      },
    };
    const writer = new MetafieldCacheWriter(new RejectingClient(ownerUserError, async () => false), { sleep: sleeper().sleep });
    const outcome = await processMetafieldCacheJob("cust-1", { writer, db });
    expect(outcome).toEqual({ status: "skipped_owner_missing", customerId: "cust-1", attempts: 1 });
  });
});

describe("ShopifyGraphqlMetafieldClient.customerExists (read-only)", () => {
  const SHOP = "example.myshopify.com";
  const json = (body: unknown): FetchLike => async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  });

  it("issues a read-only customer query, never a mutation", async () => {
    let sent = "";
    const fetch: FetchLike = async (_url, init) => {
      sent = String(init.body);
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ data: { customer: null } }) };
    };
    await new ShopifyGraphqlMetafieldClient(SHOP, "t", fetch).customerExists(GID);
    const parsed = JSON.parse(sent) as { query: string; variables: { id: string } };
    expect(parsed.query).toMatch(/^\s*query\b/);
    expect(parsed.query).not.toMatch(/mutation/i);
    expect(parsed.variables).toEqual({ id: GID });
  });

  it("false when Shopify has no such customer, true when it does", async () => {
    expect(await new ShopifyGraphqlMetafieldClient(SHOP, "t", json({ data: { customer: null } })).customerExists(GID)).toBe(false);
    expect(await new ShopifyGraphqlMetafieldClient(SHOP, "t", json({ data: { customer: { id: GID } } })).customerExists(GID)).toBe(true);
  });

  it.each([
    ["access denied (missing read_customers)", { errors: [{ message: "Access denied for customer field." }], data: { customer: null } }],
    ["any other top-level GraphQL error", { errors: [{ message: "Internal error" }], data: null }],
    ["an unexpected shape (no customer key)", { data: {} }],
    ["a customer object without an id", { data: { customer: {} } }],
  ])("null (unknown, never 'deleted') on %s", async (_l, body) => {
    expect(await new ShopifyGraphqlMetafieldClient(SHOP, "t", json(body)).customerExists(GID)).toBeNull();
  });

  it.each([401, 403, 500, 502])("null (unknown) on HTTP %s", async (status) => {
    const f: FetchLike = async () => ({ ok: false, status, headers: { get: () => null }, text: async () => "{}" });
    expect(await new ShopifyGraphqlMetafieldClient(SHOP, "t", f).customerExists(GID)).toBeNull();
  });

  it("null (unknown) when the lookup fails", async () => {
    const down: FetchLike = async () => {
      throw new Error("ECONNRESET");
    };
    expect(await new ShopifyGraphqlMetafieldClient(SHOP, "t", down).customerExists(GID)).toBeNull();
    const err503: FetchLike = async () => ({ ok: false, status: 503, headers: { get: () => null }, text: async () => "" });
    expect(await new ShopifyGraphqlMetafieldClient(SHOP, "t", err503).customerExists(GID)).toBeNull();
  });
});

describe("end to end through the real client: only a deleted customer is classified missing", () => {
  const SHOP = "example.myshopify.com";
  /** Scripted Shopify: answers metafieldsSet and the customer lookup separately. */
  function shopify(opts: { write: unknown; writeStatus?: number; lookup?: unknown; lookupStatus?: number }) {
    const calls: string[] = [];
    const fetch: FetchLike = async (_u, init) => {
      const q = (JSON.parse(String(init.body)) as { query: string }).query;
      const isWrite = /metafieldsSet/.test(q);
      calls.push(isWrite ? "write" : "lookup");
      const status = (isWrite ? opts.writeStatus : opts.lookupStatus) ?? 200;
      const body = isWrite ? opts.write : opts.lookup;
      return { ok: status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body) };
    };
    return { fetch, calls };
  }
  const run = async (s: ReturnType<typeof shopify>) => {
    const recorder = new CountingMetafieldFailureRecorder(() => 1_000, () => {});
    const writer = new MetafieldCacheWriter(new ShopifyGraphqlMetafieldClient(SHOP, "t", s.fetch), { sleep: async () => {}, recorder });
    const outcome = await writer.write(GID, SNAPSHOT);
    return { outcome, health: recorder.snapshot() };
  };
  const ownerError = { data: { metafieldsSet: { metafields: null, userErrors: [{ field: ["metafields", "0", "ownerId"], message: "Owner does not exist." }] } } };

  it("deleted customer: one write, one lookup, counted as ownerMissing, zero failures", async () => {
    const s = shopify({ write: ownerError, lookup: { data: { customer: null } } });
    const { outcome, health } = await run(s);
    expect(outcome.status).toBe("skipped_owner_missing");
    expect(s.calls).toEqual(["write", "lookup"]);
    expect(health).toMatchObject({ failuresSinceBoot: 0, ownerMissingSinceBoot: 1 });
  });

  it.each([
    ["permission (write_customers missing)", { write: { errors: [{ message: "Access denied for metafieldsSet field. Required access: `write_customers` access scope." }] } }, "access_denied"],
    ["authentication (HTTP 401)", { write: {}, writeStatus: 401 }, "unauthorized"],
    ["Shopify outage (HTTP 503)", { write: {}, writeStatus: 503 }, "throttled_or_unavailable"],
  ])("%s stays a visible failure with full retries and no lookup", async (_l, script, cls) => {
    const s = shopify(script as never);
    const { outcome, health } = await run(s);
    expect(outcome.status).toBe("preserved_last_known_good");
    expect(s.calls.filter((c) => c === "lookup")).toHaveLength(0);
    expect(s.calls).toHaveLength(5);
    expect(health).toMatchObject({ failuresSinceBoot: 1, ownerMissingSinceBoot: 0, lastFailureClass: cls });
  });

  it("userError for a customer who still exists stays a visible user_error failure", async () => {
    const s = shopify({ write: ownerError, lookup: { data: { customer: { id: GID } } } });
    const { outcome, health } = await run(s);
    expect(outcome.status).toBe("preserved_last_known_good");
    expect(health).toMatchObject({ failuresSinceBoot: 1, ownerMissingSinceBoot: 0, lastFailureClass: "user_error" });
  });

  it("userError while the lookup is denied stays a visible failure (never guessed as deleted)", async () => {
    const s = shopify({ write: ownerError, lookup: { errors: [{ message: "Access denied for customer field." }] } });
    const { health } = await run(s);
    expect(health).toMatchObject({ failuresSinceBoot: 1, ownerMissingSinceBoot: 0 });
  });
});

describe("CountingMetafieldFailureRecorder — owner-missing window", () => {
  it("ages owner-missing skips out of the 24 h count without touching failures", async () => {
    let now = 0;
    const r = new CountingMetafieldFailureRecorder(() => now, () => {});
    await r.recordOwnerMissing("gid://shopify/Customer/1");
    now = 24 * 60 * 60 * 1000 + 1;
    expect(r.snapshot()).toMatchObject({ ownerMissingSinceBoot: 1, ownerMissingLast24h: 0, failuresSinceBoot: 0 });
  });
});

describe("userError classification per MetafieldsSetUserErrorCode (review fix)", () => {
  const ue = (...errs: Array<{ field?: string[]; code?: string; message?: string }>) => () =>
    new ShopifyAdminRequestError("Shopify metafieldsSet returned userErrors.", {
      userErrors: errs.map((e) => ({ field: e.field ?? null, code: e.code ?? null, message: e.message ?? "x" })),
    });
  const owner = { field: ["metafields", "0", "ownerId"], code: "INVALID_VALUE", message: "Owner does not exist." };
  const run = async (err: () => unknown, exists: () => Promise<boolean | null> = async () => false) => {
    const client = new RejectingClient(err, exists);
    const recorder = new CountingMetafieldFailureRecorder(() => 1_000, () => {});
    const { sleep, delays } = sleeper();
    const outcome = await new MetafieldCacheWriter(client, { sleep, recorder }).write(GID, SNAPSHOT);
    return { outcome, client, delays, health: recorder.snapshot() };
  };

  it("INTERNAL_ERROR is transient: full 5 attempts with backoff, no lookup, visible failure", async () => {
    const r = await run(ue({ field: ["metafields", "0", "value"], code: "INTERNAL_ERROR" }));
    expect(r.client.writes).toBe(5);
    expect(r.delays).toEqual([1000, 2000, 4000, 8000]);
    expect(r.client.lookups).toBe(0);
    expect(r.outcome.status).toBe("preserved_last_known_good");
    expect(r.health).toMatchObject({ failuresSinceBoot: 1, ownerMissingSinceBoot: 0 });
  });

  it("STALE_OBJECT is transient and keeps retries", async () => {
    const r = await run(ue({ field: ["metafields", "0", "value"], code: "STALE_OBJECT" }));
    expect(r.client.writes).toBe(5);
    expect(r.client.lookups).toBe(0);
  });

  it("mixed owner + INTERNAL_ERROR: retried as transient, never classified missing", async () => {
    const r = await run(ue(owner, { field: ["metafields", "1", "value"], code: "INTERNAL_ERROR" }));
    expect(r.client.writes).toBe(5);
    expect(r.client.lookups).toBe(0);
    expect(r.health).toMatchObject({ failuresSinceBoot: 1, ownerMissingSinceBoot: 0 });
  });

  it.each(["INVALID_VALUE", "INVALID_TYPE", "TOO_LONG", "BLANK", "CAPABILITY_VIOLATION", "APP_NOT_AUTHORIZED"])(
    "deterministic %s on a non-owner field: one attempt, no lookup, visible user_error failure",
    async (code) => {
      const r = await run(ue({ field: ["metafields", "2", "value"], code }));
      expect(r.client.writes).toBe(1);
      expect(r.client.lookups).toBe(0);
      expect(r.outcome.status).toBe("preserved_last_known_good");
      expect(r.health).toMatchObject({ failuresSinceBoot: 1, ownerMissingSinceBoot: 0, lastFailureClass: "user_error" });
    },
  );

  it("mixed owner + deterministic validation error: visible failure, not skipped", async () => {
    const r = await run(ue(owner, { field: ["metafields", "3", "value"], code: "INVALID_TYPE" }));
    expect(r.client.writes).toBe(1);
    expect(r.client.lookups).toBe(0);
    expect(r.health).toMatchObject({ failuresSinceBoot: 1, ownerMissingSinceBoot: 0 });
  });

  it("owner errors on every metafield + confirmed missing: skipped, counted separately", async () => {
    const r = await run(ue(owner, { ...owner, field: ["metafields", "1", "ownerId"] }));
    expect(r.outcome.status).toBe("skipped_owner_missing");
    expect(r.client.lookups).toBe(1);
    expect(r.health).toMatchObject({ failuresSinceBoot: 0, ownerMissingSinceBoot: 1, ownerMissingLast24h: 1 });
  });

  it("owner error but customer exists: visible failure (existing customers are never skipped)", async () => {
    const r = await run(ue(owner), async () => true);
    expect(r.outcome.status).toBe("preserved_last_known_good");
    expect(r.health).toMatchObject({ failuresSinceBoot: 1, ownerMissingSinceBoot: 0 });
  });

  it("owner error with an inconclusive lookup: visible failure, never a confirmed deletion", async () => {
    const r = await run(ue(owner), async () => null);
    expect(r.outcome.status).toBe("preserved_last_known_good");
    expect(r.health).toMatchObject({ failuresSinceBoot: 1, ownerMissingSinceBoot: 0 });
  });

  it("userError without a code or field: deterministic, visible, no lookup", async () => {
    const r = await run(ue({}));
    expect(r.client.writes).toBe(1);
    expect(r.client.lookups).toBe(0);
    expect(r.health).toMatchObject({ failuresSinceBoot: 1, ownerMissingSinceBoot: 0 });
  });
});
