import { describe, expect, it } from "vitest";
import { ShopifyAdminRequestError } from "./graphqlClient.js";
import { MetafieldCacheWriter } from "./metafieldCache.js";
import {
  CountingMetafieldFailureRecorder,
  METAFIELD_FAILURE_WINDOW_MS,
  classifyMetafieldFailure,
} from "./metafieldFailureMonitor.js";
import { buildApp } from "../app.js";
import { loadConfig } from "../config.js";

const accessDenied = () =>
  new ShopifyAdminRequestError("Shopify Admin API returned GraphQL errors.", {
    graphqlErrors: ["Access denied for metafieldsSet field. Required access: `write_customers` access scope."],
  });

const snapshot = {
  pointsBalance: 595,
  balance: 595,
  tier: "bronze",
  lifetimeSpendGBP: 95,
  progressToNextTierGBP: 205,
  computedAt: "2026-12-10T22:00:00.000Z",
  referralCode: "ATH-TEST",
} as never;

describe("classifyMetafieldFailure", () => {
  it.each([
    [accessDenied(), "access_denied"],
    [new ShopifyAdminRequestError("x", { statusCode: 401 }), "unauthorized"],
    [new ShopifyAdminRequestError("x", { userErrors: [{ field: ["value"], message: "bad" }] }), "user_error"],
    [new ShopifyAdminRequestError("x", { statusCode: 503 }), "throttled_or_unavailable"],
    [new ShopifyAdminRequestError("x"), "request_failed"],
    [new Error("socket hang up"), "unknown"],
  ])("%s → %s", (err, cls) => {
    expect(classifyMetafieldFailure(err)).toBe(cls);
  });
});

describe("CountingMetafieldFailureRecorder", () => {
  it("counts failures, keeps a 24 h window and logs the class only", async () => {
    let t = Date.parse("2026-12-10T00:00:00Z");
    const lines: string[] = [];
    const r = new CountingMetafieldFailureRecorder(() => t, (l) => lines.push(l));
    const failure = { customerGid: "gid://shopify/Customer/9037455327431", attempted: snapshot, lastKnownGood: null, attempts: 5, error: accessDenied() };
    await r.recordFailure(failure as never);
    t += 1000;
    await r.recordFailure(failure as never);
    expect(r.snapshot()).toMatchObject({
      failuresSinceBoot: 2,
      failuresLast24h: 2,
      lastFailureClass: "access_denied",
      byClass: { access_denied: 2 },
      lastFailureAt: "2026-12-10T00:00:01.000Z",
    });
    t += METAFIELD_FAILURE_WINDOW_MS;
    expect(r.snapshot()).toMatchObject({ failuresSinceBoot: 2, failuresLast24h: 0 });
    expect(lines.join("")).not.toMatch(/9037455327431|Customer|write_customers|595/);
  });

  it("never throws, even when logging fails", async () => {
    const r = new CountingMetafieldFailureRecorder(Date.now, () => {
      throw new Error("stderr closed");
    });
    await expect(r.recordFailure({ error: accessDenied(), attempts: 1 } as never)).resolves.toBeUndefined();
  });
});

describe("end to end: an access-denied write becomes visible", () => {
  it("the writer stays non-fatal and the recorder counts the failure", async () => {
    const recorder = new CountingMetafieldFailureRecorder(Date.now, () => {});
    const writer = new MetafieldCacheWriter(
      { writeCustomerMetafields: async () => { throw accessDenied(); } },
      { recorder, sleep: async () => {} },
    );
    const outcome = await writer.write("gid://shopify/Customer/1", snapshot);
    expect(outcome.status).toBe("preserved_last_known_good");
    expect(recorder.snapshot()).toMatchObject({ failuresLast24h: 1, lastFailureClass: "access_denied" });
  });

  it("/health publishes the counters without identifiers", async () => {
    const recorder = new CountingMetafieldFailureRecorder(Date.now, () => {});
    await recorder.recordFailure({ customerGid: "gid://shopify/Customer/42", attempts: 5, error: accessDenied() } as never);
    const app = buildApp(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), { metafieldCacheHealth: recorder });
    const res = await app.inject({ url: "/health" });
    const body = res.json();
    expect(body.metafieldCache).toMatchObject({ failuresSinceBoot: 1, failuresLast24h: 1, lastFailureClass: "access_denied" });
    expect(res.body).not.toMatch(/Customer\/42|write_customers/);
    await app.close();
  });
});
