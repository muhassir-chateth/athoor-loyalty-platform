/**
 * Stage A: durable duplicate protection, erasure tombstone and automatic customers/redact on real Postgres.
 * Runs when V4_TEST_DATABASE_URL points at a throwaway, fully migrated database.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { reserveStaffOperation, OperationReplayError, PossibleDuplicateError, OperationKeyMismatchError, adjustmentFingerprint } from "./adjustments.js";
import { handleComplianceJob } from "../privacy/complianceWebhooks.js";
import { pgTransactor } from "./staffOps.js";
const url = process.env.V4_TEST_DATABASE_URL;
const RUN = Math.random().toString(36).slice(2, 10); // keys are durable across runs by design
const k = (name: string) => `stagea-${RUN}-${name}`;
const d = url ? describe : describe.skip;
d("Stage A on Postgres", () => {
  let pool: pg.Pool; let customerId: string; const sid = String(990000000000000 + Math.floor(Math.random() * 1e9));
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 6 });
    customerId = (await pool.query(`INSERT INTO customers (shopify_customer_id, email, enrolled_at) VALUES ($1, 'stagea@example.test', now()) RETURNING id::text`, [sid])).rows[0].id;
  });
  afterAll(async () => { await pool?.end(); });
  // Simulates the ledger transaction: reserve, then insert a ledger row, then link — commit or rollback together.
  const op = async (key: string, points: number, staffRef: string, opts: { confirm?: boolean; crashBeforeCommit?: boolean } = {}) => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await reserveStaffOperation(c, "adjustment", customerId, adjustmentFingerprint(points, "Stage A test"), { key, staffRef, confirmDuplicate: opts.confirm });
      const e = await c.query(`INSERT INTO ledger_entries (customer_id, entry_type, points, reason, source_event_id) VALUES ($1, 'adjust', $2, 'Stage A test', $3) RETURNING id::text`, [customerId, points, staffRef]);
      await c.query("UPDATE staff_operation_keys SET ledger_entry_id = $2::uuid WHERE key = $1", [key, e.rows[0].id]);
      if (opts.crashBeforeCommit) { await c.query("ROLLBACK"); return "crashed"; }
      await c.query("COMMIT"); return e.rows[0].id as string;
    } catch (err) { await c.query("ROLLBACK").catch(() => {}); throw err; } finally { c.release(); }
  };
  const ledgerCount = async () => Number((await pool.query("SELECT COUNT(*) FROM ledger_entries WHERE customer_id = $1", [customerId])).rows[0].count);
  it("a crash before commit leaves neither key nor ledger; the retry then posts exactly once", async () => {
    expect(await op(k("crash1"), 11, "staff:a", { crashBeforeCommit: true })).toBe("crashed");
    expect(await ledgerCount()).toBe(0);
    const id = await op(k("crash1"), 11, "staff:a");
    expect(await ledgerCount()).toBe(1);
    // network failure after success / restart / redeploy: the same key replays the committed entry
    await expect(op(k("crash1"), 11, "staff:a")).rejects.toMatchObject({ ledgerEntryId: id });
    expect(await ledgerCount()).toBe(1);
  });
  it("concurrent requests on separate connections (multiple instances) post once", async () => {
    const results = await Promise.allSettled([1, 2, 3, 4, 5].map(() => op(k("conc01"), 22, "staff:a")));
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
    expect(results.filter((r) => r.status === "rejected" && (r as PromiseRejectedResult).reason instanceof OperationReplayError).length).toBe(4);
    expect(await ledgerCount()).toBe(2);
  });
  it("a different staff member submitting the same action is held as a possible duplicate until confirmed", async () => {
    await expect(op(k("staffb1"), 22, "staff:b")).rejects.toBeInstanceOf(PossibleDuplicateError);
    expect(await ledgerCount()).toBe(2);
    await op(k("staffb1"), 22, "staff:b", { confirm: true }); // legitimate separate transaction
    expect(await ledgerCount()).toBe(3);
    expect((await pool.query("SELECT confirmed_duplicate FROM staff_operation_keys WHERE key = $1", [k("staffb1")])).rows[0].confirmed_duplicate).toBe(true);
    await expect(op(k("staffb1"), 99, "staff:b")).rejects.toBeInstanceOf(OperationKeyMismatchError);
  });
  it("customers/redact anonymises automatically, is idempotent on retry, and erased data cannot be written back", async () => {
    const log = { warn: () => {}, error: () => {}, info: () => {} } as any;
    const deps = { db: pool, log, autoRedact: { transactor: pgTransactor(pool as any) } };
    const job = { webhookId: k("wh1"), topic: "customers/redact", payload: { customer: { id: Number(sid) } } } as any;
    expect((await handleComplianceJob(job, deps))?.status).toBe("redacted");
    expect((await pool.query("SELECT email FROM customers WHERE id = $1", [customerId])).rows[0].email).toBeNull();
    expect((await handleComplianceJob(job, deps))?.status).toBe("already_redacted"); // retry/replay: no new request row
    expect(Number((await pool.query("SELECT COUNT(*) FROM customer_erasure_requests WHERE customer_id = $1", [customerId])).rows[0].count)).toBe(1);
    expect((await pool.query("SELECT status FROM customer_erasure_requests WHERE customer_id = $1", [customerId])).rows.every((r) => r.status === "completed")).toBe(true);
    await pool.query("UPDATE customers SET email = 'recreated@example.test' WHERE id = $1", [customerId]); // e.g. a later sync
    expect((await pool.query("SELECT email FROM customers WHERE id = $1", [customerId])).rows[0].email).toBeNull();
    expect(await ledgerCount()).toBe(3); // financial records retained
  });
});
