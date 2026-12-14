import { describe, expect, it } from "vitest";
import {
  handleComplianceJob,
  isComplianceTopic,
  QUEUE_SHOPIFY_REDACTION_SQL,
  ALREADY_REDACTED_SQL,
  shopifyCustomerIdFrom,
} from "./complianceWebhooks.js";
import { dispatchWebhookJob } from "../worker.js";
import type { WebhookJob } from "../webhooks/enqueue.js";

const LOCAL_ID = "93ec71a4-4fe5-4b77-9cfd-b35d92882637";
const PII = { email: "private@example.com", phone: "+447700900123" };

function fakeDb(opts: { known?: boolean; alreadyOpen?: boolean } = {}) {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const db = {
    async query(sql: string, values: unknown[] = []) {
      calls.push({ sql, values });
      if (sql.startsWith("SELECT id FROM customers")) {
        return { rows: opts.known === false ? [] : [{ id: LOCAL_ID }], rowCount: opts.known === false ? 0 : 1 } as never;
      }
      if (sql === QUEUE_SHOPIFY_REDACTION_SQL) {
        return (opts.alreadyOpen ? { rows: [], rowCount: 0 } : { rows: [{ id: "req-1" }], rowCount: 1 }) as never;
      }
      // Stage A: erasure-request status bookkeeping (Shopify id link, Suite-initiated completion).
      if (sql.startsWith("UPDATE customer_erasure_requests")) return { rows: [], rowCount: 0 } as never;
      if (sql.startsWith("SELECT COUNT(*)::text n FROM customers c")) return { rows: [{ n: "0" }], rowCount: 1 } as never;
      throw new Error("unexpected SQL: " + sql);
    },
  };
  return { db, calls };
}

function fakeLog() {
  const lines: Array<{ level: string; obj: Record<string, unknown>; msg: string }> = [];
  return {
    lines,
    log: {
      warn: (obj: Record<string, unknown>, msg: string) => lines.push({ level: "warn", obj, msg }),
      error: (obj: Record<string, unknown>, msg: string) => lines.push({ level: "error", obj, msg }),
    },
  };
}

const job = (topic: string, payload: unknown): WebhookJob => ({ webhookId: "wh-1", topic, shopDomain: "athoor-loyalty-staging.myshopify.com", payload });
const redact = (id: unknown = 9037455327431) => job("customers/redact", { shop_id: 1, shop_domain: "x", customer: { id, ...PII }, orders_to_redact: [1] });

describe("Shopify privacy webhooks", () => {
  it("recognises exactly the three compliance topics", () => {
    expect(["customers/data_request", "customers/redact", "shop/redact"].every(isComplianceTopic)).toBe(true);
    expect(isComplianceTopic("orders/paid")).toBe(false);
  });

  it.each([
    [9037455327431, "9037455327431"],
    ["9037455327431", "9037455327431"],
    ["gid://shopify/Customer/9037455327431", "9037455327431"],
    ["0", null],
    ["1; DROP TABLE customers", null],
    [1.5, null],
    [undefined, null],
  ])("parses customer id %p as %p", (id, expected) => {
    expect(shopifyCustomerIdFrom({ customer: { id } })).toBe(expected);
  });

  it("customers/redact queues one Shopify-sourced erasure request with bound values", async () => {
    const { db, calls } = fakeDb();
    const { log, lines } = fakeLog();
    const out = await handleComplianceJob(redact(), { db, log });
    expect(out).toEqual({ topic: "customers/redact", status: "queued", customerId: LOCAL_ID });
    expect(calls[0]!.values).toEqual(["9037455327431"]);
    expect(calls[1]!.sql).toBe(ALREADY_REDACTED_SQL); // never re-queue an already redacted customer
    expect(calls[2]).toEqual({ sql: QUEUE_SHOPIFY_REDACTION_SQL, values: [LOCAL_ID] });
    expect(JSON.stringify(lines)).not.toMatch(/private@example\.com|\+447700900123/);
  });

  it("customers/redact replay is a no-op while a request is open", async () => {
    const { db } = fakeDb({ alreadyOpen: true });
    const out = await handleComplianceJob(redact(), { db, log: fakeLog().log });
    expect(out).toMatchObject({ status: "already_queued" });
  });

  it("customers/redact for an unknown customer stores nothing", async () => {
    const { db, calls } = fakeDb({ known: false });
    const out = await handleComplianceJob(redact(), { db, log: fakeLog().log });
    expect(out).toEqual({ topic: "customers/redact", status: "unknown_customer" });
    // Nothing is stored for the customer; Shopify's confirmation only completes a Suite-initiated request.
    expect(calls).toHaveLength(2);
    expect(calls[1]!.sql).toMatch(/^UPDATE customer_erasure_requests SET status = 'completed'[\s\S]*pending_shopify/);
  });

  it("rejects a malformed customer id without querying", async () => {
    const { db, calls } = fakeDb();
    const out = await handleComplianceJob(redact("abc"), { db, log: fakeLog().log });
    expect(out).toMatchObject({ status: "invalid_payload" });
    expect(calls).toHaveLength(0);
  });

  it("customers/data_request is logged for the operator without personal data", async () => {
    const { db, calls } = fakeDb();
    const { log, lines } = fakeLog();
    const out = await handleComplianceJob(
      job("customers/data_request", { customer: { id: 9037455327431, ...PII }, data_request: { id: 9999 } }),
      { db, log },
    );
    expect(out).toEqual({ topic: "customers/data_request", status: "logged", customerId: LOCAL_ID });
    expect(calls).toHaveLength(1); // lookup only, no write
    expect(lines[0]!.obj).toMatchObject({ customerId: LOCAL_ID, dataRequestId: "9999" });
    expect(JSON.stringify(lines)).not.toMatch(/private@example\.com|\+447700900123/);
  });

  it("shop/redact deletes nothing and alerts the operator", async () => {
    const { db, calls } = fakeDb();
    const { log, lines } = fakeLog();
    const out = await handleComplianceJob(job("shop/redact", { shop_id: 1, shop_domain: "x" }), { db, log });
    expect(out).toEqual({ topic: "shop/redact", status: "logged" });
    expect(calls).toHaveLength(0);
    expect(lines[0]!.level).toBe("error");
  });

  it("the worker routes compliance topics to the handler and never to the earning engine", async () => {
    const { db, calls } = fakeDb();
    const deps = {
      repo: {} as never,
      transactor: { transaction: async () => { throw new Error("ledger must not be touched"); } },
      compliance: { db, log: fakeLog().log },
    };
    await dispatchWebhookJob(redact(), deps);
    expect(calls.map((c) => c.sql)).toContain(QUEUE_SHOPIFY_REDACTION_SQL);
    // Without compliance deps the topic stays a safe no-op, as before.
    await expect(dispatchWebhookJob(redact(), { ...deps, compliance: undefined })).resolves.toBeUndefined();
  });
});
