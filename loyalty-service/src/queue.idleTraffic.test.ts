import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { QUEUE_IDLE_POLICY, enableLocalWakeups, type WakeableBoss } from "./queue.js";

// The REAL pg-boss worker loop (v10), so these tests exercise its actual
// delay/notify semantics rather than a re-implementation of them.
const require = createRequire(import.meta.url);
const Worker = require("pg-boss/src/worker.js") as new (args: {
  id: string;
  name: string;
  options: object;
  interval: number;
  fetch: () => Promise<unknown[] | null>;
  onFetch: (jobs: unknown[]) => Promise<void>;
  onError: (e: unknown) => void;
}) => { start(): Promise<void>; stop(): void; notify(): void };

const POLL_MS = 30_000;

/** In-memory boss: real Worker loops, in-memory queues, counted fetches. */
function fakeBoss() {
  const queues = new Map<string, unknown[]>();
  const workers = new Map<string, InstanceType<typeof Worker>>();
  const fetches = new Map<string, number>();
  let seq = 0;
  const boss: WakeableBoss & { stopAll(): void } = {
    async work(name: string, ...args: unknown[]) {
      const handler = args.find((a) => typeof a === "function") as (j: unknown[]) => Promise<void>;
      const opts = (typeof args[0] === "object" ? args[0] : {}) as { batchSize?: number };
      const id = `w${++seq}`;
      const w = new Worker({
        id,
        name,
        options: {},
        interval: POLL_MS,
        fetch: async () => {
          fetches.set(name, (fetches.get(name) ?? 0) + 1);
          const q = queues.get(name) ?? [];
          const jobs = q.splice(0, opts.batchSize ?? 1);
          return jobs.length ? jobs : null;
        },
        onFetch: async (jobs) => {
          await handler(jobs);
        },
        onError: () => {},
      });
      workers.set(id, w);
      void w.start();
      return id;
    },
    async send(...args: unknown[]) {
      const [name, data, options] = args as [string, unknown, { singletonKey?: string }?];
      const q = queues.get(name) ?? [];
      if (options?.singletonKey && q.some((j) => (j as { k?: string }).k === options.singletonKey)) {
        return null;
      }
      q.push({ data, k: options?.singletonKey });
      queues.set(name, q);
      return `job${q.length}`;
    },
    notifyWorker(id: string) {
      workers.get(id)?.notify();
    },
    stopAll() {
      for (const w of workers.values()) w.stop();
    },
  };
  return { boss, queues, fetches };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

describe("queue idle-traffic policy", () => {
  it("polls every 30 s and disables pg-boss cron", () => {
    expect(QUEUE_IDLE_POLICY).toEqual({ pollingIntervalSeconds: 30, schedule: false });
  });

  it("an idle worker fetches once and then waits for the polling interval", async () => {
    const { boss, fetches } = fakeBoss();
    enableLocalWakeups(boss);
    await boss.work("q", async () => {});
    await tick(100);
    expect(fetches.get("q")).toBe(1);
    boss.stopAll();
  });

  it("a job published in-process is processed immediately, not after 30 s", async () => {
    const { boss } = fakeBoss();
    enableLocalWakeups(boss);
    const seen: unknown[] = [];
    await boss.work("q", async (jobs: unknown[]) => {
      seen.push(...jobs);
    });
    await tick();
    await boss.send("q", { n: 1 });
    await tick();
    expect(seen).toHaveLength(1);
    boss.stopAll();
  });

  it("a backlog drains continuously (full batch → fetch again without delay)", async () => {
    const { boss, queues } = fakeBoss();
    enableLocalWakeups(boss);
    queues.set("q", [1, 2, 3, 4, 5].map((n) => ({ data: { n } })));
    const seen: unknown[] = [];
    await boss.work("q", async (jobs: unknown[]) => {
      seen.push(...jobs);
    });
    await tick(100);
    expect(seen).toHaveLength(5);
    boss.stopAll();
  });

  it("a failing handler still drains the backlog", async () => {
    const { boss, queues } = fakeBoss();
    enableLocalWakeups(boss);
    queues.set("q", [1, 2, 3].map((n) => ({ data: { n } })));
    let calls = 0;
    await boss.work("q", async () => {
      calls++;
      throw new Error("boom");
    });
    await tick(100);
    expect(calls).toBe(3);
    boss.stopAll();
  });

  it("wakes on created jobs only, for the published queue, in both send forms", async () => {
    const woken: string[] = [];
    let nextId: string | null = "job1";
    const raw: WakeableBoss = {
      work: async (name: string) => `worker-${name}`,
      send: async () => nextId,
      notifyWorker: (id: string) => {
        woken.push(id);
      },
    };
    const boss = enableLocalWakeups(raw);
    await boss.work("a", async () => {});
    await boss.work("b", async () => {});
    await boss.send("a", {});
    await boss.send({ name: "b", data: {} });
    nextId = null; // singletonKey dedupe: nothing was created
    await boss.send("a", {}, { singletonKey: "x" });
    expect(woken).toEqual(["worker-a", "worker-b"]);
  });

  it("does not notify on a partial batch (queue is drained)", async () => {
    const woken: string[] = [];
    let handler: ((jobs: unknown[]) => Promise<unknown>) | undefined;
    const raw: WakeableBoss = {
      work: async (_n: string, ...args: unknown[]) => {
        handler = args.find((a) => typeof a === "function") as typeof handler;
        return "w1";
      },
      send: async () => "j",
      notifyWorker: (id: string) => {
        woken.push(id);
      },
    };
    const boss = enableLocalWakeups(raw);
    await boss.work("q", { batchSize: 5 }, async () => {});
    await handler!([1, 2]);
    expect(woken).toEqual([]);
    await handler!([1, 2, 3, 4, 5]);
    expect(woken).toEqual(["w1"]);
  });
});
