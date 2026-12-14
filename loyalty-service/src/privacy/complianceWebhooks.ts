/**
 * Shopify privacy (compliance) webhooks: customers/data_request, customers/redact, shop/redact.
 *
 * These arrive through the SAME verified pipeline as every other webhook
 * (HMAC → dedupe → persist → queue), so nothing here re-checks authenticity.
 *
 * What each one does — deliberately conservative, nothing irreversible is automatic:
 *   customers/redact      → queues the customer in `customer_erasure_requests`
 *                           with source 'shopify_redaction' (the queue the
 *                           operator-run redaction procedure already reads). One
 *                           open Shopify request per customer; replays are no-ops.
 *                           The ledger is never touched (Req 23.6).
 *   customers/data_request→ logged for the operator with the internal customer id
 *                           and Shopify's request id, so the existing export
 *                           (privacy/export.ts) can be sent within Shopify's
 *                           30-day deadline. No personal data is logged.
 *   shop/redact           → logged at ERROR for the operator; nothing is deleted
 *                           automatically. For a single-merchant app this event
 *                           means the store uninstalled the app 48 hours ago, and
 *                           wiping the loyalty database must be a reviewed action.
 *
 * Logs carry only internal UUIDs, numeric Shopify ids and request ids — never
 * email, phone or address from the payload.
 */
import { runCustomerRedaction, type RedactionTransactor } from "./redaction.js";
import type { Queryable } from "../ledger/repository.js";
import type { WebhookJob } from "../webhooks/enqueue.js";

export const CUSTOMERS_DATA_REQUEST_TOPIC = "customers/data_request" as const;
export const CUSTOMERS_REDACT_TOPIC = "customers/redact" as const;
export const SHOP_REDACT_TOPIC = "shop/redact" as const;
export const COMPLIANCE_TOPICS = [
  CUSTOMERS_DATA_REQUEST_TOPIC,
  CUSTOMERS_REDACT_TOPIC,
  SHOP_REDACT_TOPIC,
] as const;

export interface ComplianceLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface ComplianceDeps {
  db: Queryable;
  log: ComplianceLogger;
  /** COMPLIANCE_AUTO_REDACT: run the existing redaction procedure on receipt (ledger and audit retained). */
  autoRedact?: { transactor: RedactionTransactor };
}

export type ComplianceOutcome =
  | { topic: typeof CUSTOMERS_REDACT_TOPIC; status: "queued" | "already_queued" | "redacted" | "already_redacted"; customerId: string }
  | { topic: typeof CUSTOMERS_REDACT_TOPIC | typeof CUSTOMERS_DATA_REQUEST_TOPIC; status: "unknown_customer" }
  | { topic: typeof CUSTOMERS_DATA_REQUEST_TOPIC; status: "logged"; customerId: string }
  | { topic: typeof SHOP_REDACT_TOPIC; status: "logged" }
  | { topic: string; status: "invalid_payload" };

/** Numeric Shopify customer id as a decimal string, or null. Accepts number or string forms. */
export function shopifyCustomerIdFrom(payload: unknown): string | null {
  const customer = (payload as { customer?: { id?: unknown } } | null)?.customer;
  const raw = customer?.id;
  const text = typeof raw === "number" && Number.isSafeInteger(raw) ? String(raw)
    : typeof raw === "string" ? raw.replace(/^gid:\/\/shopify\/Customer\//, "") : "";
  return /^[1-9]\d{0,18}$/.test(text) ? text : null;
}

function dataRequestIdFrom(payload: unknown): string | null {
  const id = (payload as { data_request?: { id?: unknown } } | null)?.data_request?.id;
  return typeof id === "number" || typeof id === "string" ? String(id).slice(0, 40) : null;
}

const FIND_CUSTOMER_SQL = "SELECT id FROM customers WHERE shopify_customer_id = $1::bigint";

// Insert only when no open Shopify-sourced request exists for this customer.
export const ALREADY_REDACTED_SQL = `SELECT COUNT(*)::text n FROM customers c WHERE c.id = $1::uuid AND c.email IS NULL AND EXISTS (SELECT 1 FROM customer_erasure_requests r WHERE r.customer_id = c.id AND r.status = 'completed' AND r.source = 'shopify_redaction')`;
export const QUEUE_SHOPIFY_REDACTION_SQL = `
  INSERT INTO customer_erasure_requests (customer_id, source)
  SELECT $1::uuid, 'shopify_redaction'
   WHERE NOT EXISTS (
     SELECT 1 FROM customer_erasure_requests
      WHERE customer_id = $1::uuid
        AND source = 'shopify_redaction'
        AND status IN ('received', 'in_progress'))
  RETURNING id`;

async function findCustomer(db: Queryable, shopifyCustomerId: string): Promise<string | null> {
  const res = await db.query<{ id: string }>(FIND_CUSTOMER_SQL, [shopifyCustomerId]);
  return res.rows[0]?.id ?? null;
}

export function isComplianceTopic(topic: string): boolean {
  return (COMPLIANCE_TOPICS as readonly string[]).includes(topic);
}

export async function handleComplianceJob(
  job: WebhookJob,
  deps: ComplianceDeps,
): Promise<ComplianceOutcome | null> {
  const base = { webhookId: job.webhookId, topic: job.topic };
  switch (job.topic) {
    case CUSTOMERS_REDACT_TOPIC: {
      const sid = shopifyCustomerIdFrom(job.payload);
      if (!sid) {
        deps.log.error(base, "customers/redact without a valid customer id; nothing queued");
        return { topic: job.topic, status: "invalid_payload" };
      }
      const customerId = await findCustomer(deps.db, sid);
      if (!customerId) {
        // We never stored this customer: Shopify's confirmation still completes any Suite-initiated request.
        await deps.db.query(`UPDATE customer_erasure_requests SET status = 'completed', completed_at = now(), updated_at = now(), detail = COALESCE(detail, '{}'::jsonb) || jsonb_build_object('confirmedBy', 'customers/redact', 'webhookId', $2::text) WHERE shopify_customer_id = $1::bigint AND status IN ('received', 'in_progress', 'pending_shopify')`, [sid, job.webhookId]);
        // We never stored this customer, so there is nothing to redact.
        deps.log.warn({ ...base, shopifyCustomerId: sid }, "customers/redact for a customer the loyalty service does not hold");
        return { topic: job.topic, status: "unknown_customer" };
      }
      // Already redacted (completed Shopify redaction and no email held): complete any Suite request, add no new row.
      const done = await deps.db.query<{ n: string }>(ALREADY_REDACTED_SQL, [customerId]);
      if (Number(done.rows[0]?.n ?? 0) > 0) {
        await deps.db.query(`UPDATE customer_erasure_requests SET status = 'completed', completed_at = now(), updated_at = now() WHERE customer_id = $1::uuid AND status IN ('received', 'in_progress', 'pending_shopify')`, [customerId]);
        deps.log.warn({ ...base, customerId }, "customers/redact for a customer already redacted; nothing changed");
        return { topic: job.topic, status: "already_redacted", customerId };
      }
      const res = await deps.db.query<{ id: string }>(QUEUE_SHOPIFY_REDACTION_SQL, [customerId]);
      const queued = (res.rowCount ?? 0) > 0;
      deps.log.warn(
        { ...base, customerId, erasureRequestId: res.rows[0]?.id ?? null },
        queued
          ? "Shopify redaction request queued; run the operator redaction procedure within 30 days"
          : "Shopify redaction request already open for this customer; no new row",
      );
      await deps.db.query(`UPDATE customer_erasure_requests SET shopify_customer_id = COALESCE(shopify_customer_id, $2::bigint), updated_at = now() WHERE customer_id = $1::uuid AND status <> 'completed'`, [customerId, sid]);
      if (deps.autoRedact) {
        try {
          // Idempotent: a retried or replayed webhook re-runs a redaction that changes nothing.
          const outcome = await runCustomerRedaction(deps.autoRedact.transactor, { customerId, dryRun: false, confirm: true, actorId: "system:shopify_customers_redact" });
          deps.log.warn({ ...base, customerId, requestsCompleted: outcome.requestsCompleted }, "customers/redact processed automatically; loyalty personal data removed");
          return { topic: job.topic, status: "redacted", customerId };
        } catch (err) {
          await deps.db.query(`UPDATE customer_erasure_requests SET status = 'failed', updated_at = now(), detail = COALESCE(detail, '{}'::jsonb) || jsonb_build_object('error', $2::text) WHERE customer_id = $1::uuid AND status <> 'completed'`, [customerId, (err as Error).message.slice(0, 300)]);
          throw err; // the webhook job retries; redaction is idempotent
        }
      }
      return { topic: job.topic, status: queued ? "queued" : "already_queued", customerId };
    }
    case CUSTOMERS_DATA_REQUEST_TOPIC: {
      const sid = shopifyCustomerIdFrom(job.payload);
      if (!sid) {
        deps.log.error(base, "customers/data_request without a valid customer id");
        return { topic: job.topic, status: "invalid_payload" };
      }
      const customerId = await findCustomer(deps.db, sid);
      if (!customerId) {
        deps.log.warn({ ...base, shopifyCustomerId: sid }, "customers/data_request for a customer the loyalty service does not hold; reply 'no data held'");
        return { topic: job.topic, status: "unknown_customer" };
      }
      deps.log.warn(
        { ...base, customerId, dataRequestId: dataRequestIdFrom(job.payload) },
        "Shopify data request received; send the customer export to the merchant within 30 days",
      );
      return { topic: job.topic, status: "logged", customerId };
    }
    case SHOP_REDACT_TOPIC: {
      deps.log.error(
        { ...base, shopDomain: job.shopDomain },
        "shop/redact received; nothing deleted automatically. Operator review required within 30 days",
      );
      return { topic: job.topic, status: "logged" };
    }
    default:
      return null;
  }
}
