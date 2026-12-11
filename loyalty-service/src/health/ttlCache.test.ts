import { describe, expect, it } from "vitest";
import { createTtlCache, HEALTH_BLOCK_TTL_MS } from "./ttlCache.js";
import { buildApp } from "../app.js";
import { loadConfig } from "../config.js";

describe("health TTL cache", () => {
  it("defaults to 60 s", () => {
    expect(HEALTH_BLOCK_TTL_MS).toBe(60_000);
  });

  it("serves a cached value within the TTL and reloads after it", async () => {
    let t = 0;
    let loads = 0;
    const c = createTtlCache(60_000, () => t);
    const load = async () => ++loads;
    expect(await c.get("k", load)).toBe(1);
    t = 59_999;
    expect(await c.get("k", load)).toBe(1);
    t = 60_000;
    expect(await c.get("k", load)).toBe(2);
  });

  it("never caches a failure", async () => {
    let fail = true;
    let loads = 0;
    const c = createTtlCache(60_000, () => 0);
    const load = async () => {
      loads++;
      if (fail) throw new Error("db down");
      return "ok";
    };
    await expect(c.get("k", load)).rejects.toThrow("db down");
    fail = false;
    expect(await c.get("k", load)).toBe("ok");
    expect(loads).toBe(2);
  });

  it("shares one in-flight load between concurrent callers", async () => {
    let loads = 0;
    const c = createTtlCache(60_000, () => 0);
    const load = () => new Promise<number>((r) => setTimeout(() => r(++loads), 10));
    const [a, b] = await Promise.all([c.get("k", load), c.get("k", load)]);
    expect([a, b, loads]).toEqual([1, 1, 1]);
  });

  it("keys are independent", async () => {
    const c = createTtlCache(60_000, () => 0);
    expect(await c.get("a", async () => "A")).toBe("A");
    expect(await c.get("b", async () => "B")).toBe("B");
  });
});

describe("/health uses the cache for its DB-backed blocks", () => {
  function appWith(ttl?: number) {
    const calls = { scheduling: 0, backups: 0, market: 0, channels: 0 };
    const app = buildApp(loadConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv), {
      ...(ttl === undefined ? {} : { healthBlockTtlMs: ttl }),
      dueWorkStatus: { listOverdue: async () => (calls.scheduling++, []) },
      backupStatus: { getLatestSuccessful: async () => (calls.backups++, null) },
      marketConfigDrift: { report: async () => (calls.market++, { source: "constants" }) },
      channelReachability: { report: async () => (calls.channels++, { reachable: { web: true } }) },
    } as never);
    return { app, calls };
  }

  it("repeated polls within 60 s query each source once, with the same body", async () => {
    const { app, calls } = appWith();
    const bodies = [];
    for (let i = 0; i < 5; i++) bodies.push((await app.inject({ url: "/health" })).json());
    expect(calls).toEqual({ scheduling: 1, backups: 1, market: 1, channels: 1 });
    expect(bodies[4].scheduling).toEqual({ overdue: [] });
    expect(bodies[4].backups.stale).toBe(true);
    expect(bodies[4].status).toBe("ok");
    await app.close();
  });

  it("a TTL of 0 queries on every poll (pre-cache behaviour)", async () => {
    const { app, calls } = appWith(0);
    for (let i = 0; i < 3; i++) await app.inject({ url: "/health" });
    expect(calls.scheduling).toBe(3);
    await app.close();
  });
});
