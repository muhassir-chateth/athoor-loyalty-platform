import { GuardedMarkdownError, type GuardedMarkdown } from "../redemption/guardedMarkdown.js";
/**
 * Admin management router (task 17.1, Requirements 10.1–10.4, 10.8, 10.9,
 * 15.3, 15.4).
 *
 * An encapsulated Fastify plugin mounted under `/v1/admin`. Because it is a
 * SEPARATE scope from the consumer `/v1` router, the customer-identity
 * preHandler (which gates customer endpoints) does NOT apply here; instead this
 * scope installs the ADMIN-auth preHandler ({@link registerAdminAuth}) so every
 * admin route is denied without an authenticated admin role, performing no data
 * change (Req 10.1). The root versioning hooks still apply, so admin responses
 * carry the API version identifier like every other response.
 *
 * Endpoints:
 *   - POST /v1/admin/adjustments  — manual signed point adjustment (Req 10.2/10.3)
 *   - POST /v1/admin/credits      — manual credit for a non-automatable action
 *                                   (Req 10.4/10.8)
 *   - GET  /v1/admin/customers/:customerId/ledger — a customer's complete
 *                                   ledger/history, most-recent-first, with
 *                                   type, amount, reason, acting party,
 *                                   timestamp (task 17.2, Req 10.5)
 *   - GET  /v1/admin/fraud-review — referrals + redemptions with status,
 *                                   customer id, amount, timestamp (Req 10.6)
 *   - POST /v1/admin/operations/migration       — run migration, returns
 *                                   {processed, failed} (Req 10.7/10.9)
 *   - POST /v1/admin/operations/reconciliation  — run reconciliation, returns
 *                                   {processed, failed} (Req 10.7/10.9)
 *   - GET  /v1/admin/analytics    — loyalty-program analytics for a selectable
 *                                   date range from hourly-refreshed cached
 *                                   aggregates (task 17.3, Req 20)
 *
 * The adjustment/credit endpoints create exactly one `adjust` ledger entry AND
 * one immutable audit record (Req 10.9), delegating to the injected
 * {@link AdminAdjustmentService}. The read endpoints (task 17.2) read via
 * injected sources, and the operation endpoints run via an injected operations
 * service — all defaulting to functional in-memory implementations so the
 * surface boots without live infra.
 *
 * SAFETY: registering this plugin touches no live/production system; the
 * default service is in-memory.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { AdjustmentCustomerNotFoundError, isForeignKeyViolation, LegacyCorrectionError, OperationKeyMismatchError, OperationReplayError, PossibleDuplicateError } from "./adjustments.js";
import { registerAdminAuth, type AdminAuthenticator, type AdminCtx } from "./adminAuth.js";
import {
  InMemoryAdminAdjustmentService,
  toAdjustmentResponse,
  type AdminAdjustmentService,
} from "./adjustmentService.js";
import {
  InvalidActionError,
  InvalidAmountError,
  InvalidReasonError,
  REASON_MAX_LENGTH,
} from "./adjustments.js";
import {
  InMemoryAdminCustomerLedgerSource,
  buildAdminCustomerLedgerView,
  type AdminCustomerLedgerSource,
} from "./customerView.js";
import {
  InMemoryFraudReviewSource,
  buildFraudReviewView,
  type FraudReviewSource,
} from "./fraudReview.js";
import {
  InMemoryAdminOperationsService,
  MigrationNotEnabledError,
  ReconciliationUnavailableError,
  toAdminOperationResponse,
  type AdminOperationsService,
} from "./operations.js";
import {
  createInMemoryAnalyticsService,
  type AnalyticsService,
} from "./analyticsService.js";
import { InvalidDateRangeError, type DateRange } from "./analytics.js";
import type { ConsoleReadSource } from "./consoleReads.js";
import type { Customer360 } from "./customer360.js";
import { redactForSupport } from "./customer360.js";
import {
  BENEFIT_REQUEST_TRANSITIONS,
  BenefitRequestInvalidTransitionError,
  BenefitRequestNotFoundError,
  type BenefitRequestService,
} from "./benefitRequests.js";

export interface AdminRouterOptions {
  /** V4 manual delivery confirmation (D-10); route registered only when supplied. */
  v4ConfirmDelivery?: (shopifyOrderId: string, deliveredAt: Date, confirmedBy: string) => Promise<"confirmed" | "not_found" | "already_delivered" | "invalid_date">;
  /**
   * Verifies admin bearer tokens (Req 10.1). Defaults inside
   * {@link registerAdminAuth} to a fail-closed verifier, so the admin surface
   * denies all access until a real authenticator is wired.
   */
  adminAuthenticator?: AdminAuthenticator;
  guardedMarkdown?: GuardedMarkdown;
  /**
   * Performs the manual adjustment / manual credit (Req 10.2–10.4). Defaults to
   * a functional in-memory service so the endpoints work without live Postgres;
   * production injects a ledger + audit backed service.
   */
  adjustmentService?: AdminAdjustmentService;
  /**
   * Loads a customer's complete ledger for the admin customer view (task 17.2,
   * Req 10.5). Defaults to an empty in-memory source so the endpoint boots
   * without live Postgres; production injects a Pg-backed source.
   */
  customerLedgerSource?: AdminCustomerLedgerSource;
  /**
   * Loads referrals + redemptions for the fraud-review view (task 17.2,
   * Req 10.6). Defaults to an empty in-memory source; production injects a
   * Pg-backed source.
   */
  fraudReviewSource?: FraudReviewSource;
  /**
   * Runs migration/reconciliation operations and records the audit trail
   * (task 17.2, Req 10.7/10.9). Defaults to a functional in-memory service
   * returning zero counts; production injects a service wrapping the real jobs.
   */
  operationsService?: AdminOperationsService;
  /**
   * Computes Admin_Analytics from the hourly-refreshed cached aggregates
   * (task 17.3, Req 20). Defaults to a functional in-memory service so the
   * endpoint works without live infra (returning empty-safe metrics until a
   * materialized-view data source is wired).
   */
  analyticsService?: AnalyticsService;
  /**
   * The benefit-request fulfilment workflow (task 41, Req 18.5/10.5/10.9).
   * Production injects a service over `benefit_requests` + the audit trail. When
   * ABSENT the benefit-request endpoints are not registered, so a build without
   * it keeps its existing route surface — rather than showing an operator an
   * empty queue that could be mistaken for "no work waiting".
   */
  benefitRequestService?: BenefitRequestService;
  /** Management Console read model (Phase 1). When absent the console read routes are not registered. */
  consoleReads?: ConsoleReadSource;
  /** Customer 360 (Increment 1): Shopify + ledger merged, read-only. */
  customer360?: Customer360;
  executive?: import("./executive.js").ExecutiveAnalytics;
  /** Owner-only financial model and profitability warnings (Addendum 02 §5). */
  finance?: import("./finance.js").FinanceDeps;
  /** Increment 5: staff management, operation guard, Owner erasure. */
  /** STAFF_OPERATIONS_ENABLED: when false, every staff-session POST is refused at the API (read-only console). */
  staffOperationsEnabled?: boolean;
  /** Shared bottle pool (INVENTORY_POOLS_ENABLED); routes registered only when supplied. */
  inventory?: import("../inventory/service.js").InventoryPoolService;
  staffOps?: { admin: import("./staffOps.js").PgStaffAdmin; guard: import("./staffOps.js").OperationGuard; erasure: import("./staffOps.js").CustomerErasure };
}

/** Request body for POST /v1/admin/benefit-requests/:id/transition (task 41). */
const BenefitRequestTransitionSchema = z
  .object({
    status: z.enum(BENEFIT_REQUEST_TRANSITIONS),
    /** Optional free-text context, recorded on the audit record. */
    reason: z.string().min(1).max(500).optional(),
  })
  .strip();

/** Query params for GET /v1/admin/analytics (Req 20.2, 20.4, 20.5). */
const AnalyticsQuerySchema = z
  .object({
    start: z.string().min(1).optional(),
    end: z.string().min(1).optional(),
  })
  // Either supply BOTH bounds or NEITHER; a lone bound is ambiguous.
  .refine((q) => (q.start === undefined) === (q.end === undefined), {
    message: "supply both 'start' and 'end', or neither to apply the default range",
  });

/** Request body for POST /v1/admin/adjustments (Req 10.2). */
const AdjustmentBodySchema = z.object({
  customerId: z.string().min(1, "customerId is required"),
  points: z
    .number()
    .int("points must be an integer")
    .refine((n) => n !== 0, "points must be a non-zero signed integer"),
  // Reason is validated for 1–500 chars by the core (single source of truth);
  // here we only require a string so a wrong type is a clean 400.
  reason: z.string(),
  // V4 only: "v4" (default) new Athoor Privilege points; "legacy" = correction to earlier-programme points.
  pool: z.enum(["v4", "legacy"]).optional(),
});

/** Request body for POST /v1/admin/credits (Req 10.4). */
const ManualCreditBodySchema = z.object({
  customerId: z.string().min(1, "customerId is required"),
  points: z.number().int("points must be an integer").positive("a credit must be positive"),
  action: z.string().min(1, "action is required"),
  reason: z.string(),
});

/** Map a known domain error to its HTTP status + body; rethrow the rest. */
function replyForKnownError(reply: FastifyReply, err: unknown): FastifyReply | null {
  if (err instanceof InvalidReasonError) {
    return reply.code(400).send({ error: err.code, message: err.message });
  }
  if (err instanceof InvalidAmountError) {
    return reply.code(400).send({ error: err.code, message: err.message });
  }
  if (err instanceof InvalidActionError) {
    return reply.code(400).send({ error: err.code, message: err.message });
  }
  if (err instanceof LegacyCorrectionError) {
    return reply.code(409).send({ error: err.code, message: err.message });
  }
  if (isForeignKeyViolation(err)) {
    const e = new AdjustmentCustomerNotFoundError();
    return reply.code(404).send({ error: e.code, message: e.message });
  }
  return null;
}

/** Format a zod error into a compact 400 body. */
function sendValidationError(reply: FastifyReply, error: z.ZodError): FastifyReply {
  return reply.code(400).send({
    error: "invalid_request",
    message: error.issues.map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`).join("; "),
  });
}

/**
 * Register the admin management router. MUST be registered as its own plugin
 * (with the `/v1/admin` prefix) so the admin-auth preHandler — not the customer
 * one — guards it.
 */
export async function adminRoutes(app: FastifyInstance, opts: AdminRouterOptions = {}): Promise<void> {
  // Deny any admin tool access without an authenticated admin role (Req 10.1).
  registerAdminAuth(app, { authenticator: opts.adminAuthenticator });
  // Read-only mode: refuse staff-session writes at the API unless STAFF_OPERATIONS_ENABLED=true.
  // Break-glass maintenance keeps its existing contract so loyalty automation and scripts are unaffected.
  app.addHook("preHandler", async (req, reply) => {
    if (reply.sent || req.method !== "POST" || opts.staffOperationsEnabled === true) return;
    if ((req.adminCtx as AdminCtx | undefined)?.via === "staff") return reply.code(403).send({ error: "operations_disabled", message: "Staff operations are disabled on this environment (read-only)." });
  });
  const ops = opts.staffOps;
  if (ops) {
    // Operational POSTs from staff sessions require an Idempotency-Key: a repeat replays the stored result,
    // a concurrent repeat is refused, and an identical action inside two minutes needs explicit confirmation.
    const GUARDED: Record<string, (b: any, p: any) => string | null> = {
      // Financial operations: duplicate detection is durable and transactional in the ledger (staff_operation_keys).
      "/v1/admin/adjustments": () => null,
      "/v1/admin/credits": () => null,
      "/v1/admin/v4/orders/:orderId/delivered": (_b, p) => `dlv:${p?.orderId}`,
      "/v1/admin/benefit-requests/:id/transition": (b, p) => `ben:${p?.id}:${b?.status}`,
      "/v1/admin/console/staff": () => null, "/v1/admin/console/staff/:id": () => null, "/v1/admin/console/c360/:key/erasure": () => null,
    };
    app.addHook("preHandler", async (req, reply) => {
      const route = req.routeOptions?.url ?? ""; const fpOf = GUARDED[route];
      if (req.method !== "POST" || !fpOf || reply.sent) return;
      const ctx = req.adminCtx as AdminCtx | undefined; if (!ctx) return;
      const key = req.headers["idempotency-key"];
      if (typeof key !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(key)) {
        if (ctx.via === "staff") return reply.code(428).send({ error: "idempotency_key_required", message: "An Idempotency-Key header is required for this action." });
        return; // break-glass scripts keep their existing contract
      }
      // Financial routes: the ledger transaction (staff_operation_keys) is the single authority for replay,
      // key-reuse and duplicates across every instance, so no response-level replay is layered on top.
      if (route === "/v1/admin/adjustments" || route === "/v1/admin/credits") return;
      const fp = fpOf(req.body, req.params); const confirmDup = Boolean((req.body as any)?.confirmDuplicate);
      try {
        const g = await ops.guard.begin(ctx.staffId ?? ctx.adminUserId, key, fp ? `${ctx.staffId ?? ctx.adminUserId}:${fp}` : null, confirmDup);
        if ("replay" in g) { reply.header("idempotent-replay", "true").header("content-type", g.replay.contentType); return reply.code(g.replay.statusCode).send(g.replay.payload); }
        (req as any).opGuard = { token: g.token, fp: fp ? `${ctx.staffId ?? ctx.adminUserId}:${fp}` : null };
      } catch (e) { const err = e as { code?: string; message: string; status?: number }; return reply.code(err.status ?? 409).send({ error: err.code ?? "conflict", message: err.message }); }
    });
    app.addHook("onSend", async (req, reply, payload) => {
      const g = (req as any).opGuard; if (!g) return payload;
      await ops.guard.finish(g.token, g.fp, { statusCode: reply.statusCode, payload: typeof payload === "string" ? payload : JSON.stringify(payload ?? ""), contentType: String(reply.getHeader("content-type") ?? "application/json") });
      return payload;
    });
    app.addHook("onError", async (req) => { const g = (req as any).opGuard; if (g) ops.guard.release(g.token); });
    const sendErr = (reply: FastifyReply, e: unknown) => { const err = e as { code?: string; message: string; status?: number }; if (!err.code) throw e; return reply.code(err.status ?? 409).send({ error: err.code, message: err.message }); };
    const actor = (req: FastifyRequest) => { const c = req.adminCtx as AdminCtx; return { adminUserId: c.adminUserId, staffId: c.staffId ?? null }; };
    const roleEnum = z.enum(["owner", "manager", "support"]);
    app.get("/console/staff", async (_req, reply) => { reply.header("cache-control", "no-store"); return { staff: await ops.admin.list() }; });
    app.post("/console/staff", async (req, reply) => {
      const b = z.object({ email: z.string().email().max(254), displayName: z.string().trim().min(2).max(80), role: roleEnum }).safeParse(req.body);
      if (!b.success) return sendValidationError(reply, b.error);
      try { return reply.code(201).send({ staff: await ops.admin.add(b.data, actor(req)) }); } catch (e) { return sendErr(reply, e); }
    });
    app.post("/console/staff/:id", async (req, reply) => {
      const pid = z.string().uuid().safeParse((req.params as any).id); const b = z.object({ active: z.boolean().optional(), role: roleEnum.optional(), confirmDuplicate: z.boolean().optional() }).refine((v) => v.active !== undefined || v.role !== undefined, { message: "active or role is required" }).safeParse(req.body);
      if (!pid.success) return reply.code(400).send({ error: "invalid_request" }); if (!b.success) return sendValidationError(reply, b.error);
      try { return { staff: await ops.admin.update(pid.data, { active: b.data.active, role: b.data.role }, actor(req)) }; } catch (e) { return sendErr(reply, e); }
    });
    app.get("/console/erasure-requests", async (_req, reply) => { reply.header("cache-control", "no-store"); return { requests: await ops.erasure.requests() }; });
    app.get("/console/c360/:key/erasure", async (req, reply) => { reply.header("cache-control", "no-store"); try { return await ops.erasure.preview(String((req.params as any).key)); } catch (e) { return sendErr(reply, e); } });
    app.post("/console/c360/:key/erasure", async (req, reply) => {
      const b = z.object({ confirm: z.string().max(80) }).safeParse(req.body); if (!b.success) return sendValidationError(reply, b.error);
      try { return await ops.erasure.execute(String((req.params as any).key), b.data.confirm, actor(req).adminUserId); } catch (e) { return sendErr(reply, e); }
    });
  }

  if (opts.inventory) {
    const { registerInventoryRoutes } = await import("./inventoryRoutes.js");
    registerInventoryRoutes(app, opts.inventory);
  }
  // GET /v1/admin/me — who is signed in and with which role (console bootstrap).
  app.get("/me", async (req) => {
    const c = req.adminCtx!;
    return { staffId: c.staffId ?? null, name: c.staffName ?? null, email: c.staffEmail ?? null, role: c.staffRole ?? "owner", via: c.via ?? "break_glass", operationsEnabled: opts.staffOperationsEnabled === true };
  });

  // Customer 360 directory + profile (Increment 1). Read-only; PII masked server-side for Support.
  const fin = opts.finance;
  if (fin) {
    app.get("/console/finance", async (_req, reply) => {
      reply.header("cache-control", "no-store");
      const { financeReport } = await import("./finance.js");
      return financeReport(fin);
    });
  }
  const exec = opts.executive;
  if (exec) {
    app.get("/console/executive", async (req, reply) => {
      const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
      const q = z.object({ preset: z.enum(["today", "7d", "30d", "90d", "12m", "mtd", "ytd", "all", "custom"]).default("30d"), from: day.optional(), to: day.optional(), fresh: z.enum(["0", "1"]).optional() })
        .refine((v) => v.preset !== "custom" || (v.from && v.to && v.from <= v.to && Date.parse(v.to) - Date.parse(v.from) <= 3660 * 864e5), { message: "custom requires from ≤ to (max 10 years)" })
        .safeParse(req.query);
      if (!q.success) return sendValidationError(reply, q.error);
      reply.header("cache-control", "no-store");
      return exec.dashboard({ preset: q.data.preset, from: q.data.from, to: q.data.to, fresh: q.data.fresh === "1" });
    });
  }
  const c360 = opts.customer360;
  if (c360) {
    app.get("/console/c360", async (req, reply) => {
      const q = z.object({
        q: z.string().max(120).default(""), tier: z.enum(["bronze", "silver", "gold", "royal_vip"]).optional(), member: z.enum(["yes", "no"]).optional(),
        delivery: z.string().regex(/^[a-z_]{3,30}$/).optional(), hasPoints: z.enum(["1"]).optional(), marketing: z.enum(["subscribed"]).optional(), test: z.enum(["show"]).optional(),
        sort: z.enum(["joined", "name", "spend", "orders", "points", "last_purchase"]).default("joined"), dir: z.enum(["asc", "desc"]).default("desc"),
        page: z.coerce.number().int().min(1).max(10000).default(1), pageSize: z.coerce.number().int().min(10).max(100).default(25), fresh: z.enum(["1"]).optional(),
      }).safeParse(req.query);
      if (!q.success) return sendValidationError(reply, q.error);
      reply.header("cache-control", "no-store");
      return c360.directory({ ...q.data, hasPoints: q.data.hasPoints === "1", fresh: q.data.fresh === "1" }, req.adminCtx?.staffRole ?? "owner");
    });
    app.get("/console/c360/:key", async (req, reply) => {
      const p = z.object({ key: z.string().regex(/^(\d{1,20}|l:[0-9a-f-]{36})$/) }).safeParse(req.params);
      if (!p.success) return sendValidationError(reply, p.error);
      const fresh = (req.query as { fresh?: string })?.fresh === "1";
      const prof = await c360.profile(p.data.key, req.adminCtx?.staffRole ?? "owner", fresh);
      if (!prof) return reply.code(404).send({ error: "not_found" });
      reply.header("cache-control", "no-store");
      return prof;
    });
  }

  // Management Console read surfaces (Phase 1). Read-only; role-gated by the matrix.
  const reads = opts.consoleReads;
  if (reads) {
    const noStore = (reply: FastifyReply) => reply.header("cache-control", "no-store");
    app.get("/console/overview", async (_req, reply) => { noStore(reply); return reads.overview(); });
    app.get("/console/liabilities", async (_req, reply) => { noStore(reply); return reads.liabilities(); });
    app.get("/console/customers", async (req, reply) => {
      const q = z.object({ q: z.string().max(120).default(""), limit: z.coerce.number().int().min(1).max(100).default(25) }).safeParse(req.query);
      if (!q.success) return sendValidationError(reply, q.error);
      noStore(reply);
      const out = { customers: await reads.searchCustomers(q.data.q, q.data.limit) };
      return req.adminCtx?.staffRole === "support" ? redactForSupport(out) : out;
    });
    app.get("/console/customers/:customerId", async (req, reply) => {
      const p = z.object({ customerId: z.string().uuid() }).safeParse(req.params);
      if (!p.success) return sendValidationError(reply, p.error);
      const detail = await reads.customer(p.data.customerId);
      if (!detail) return reply.code(404).send({ error: "not_found" });
      noStore(reply);
      return req.adminCtx?.staffRole === "support" ? redactForSupport(detail) : detail;
    });
    app.get("/console/audit", async (req, reply) => {
      const q = z.object({
        limit: z.coerce.number().int().min(1).max(200).default(50),
        before: z.string().datetime().optional(),
        type: z.string().regex(/^[a-z_]{1,40}$/).optional(),
        customerId: z.string().uuid().optional(),
      }).safeParse(req.query);
      if (!q.success) return sendValidationError(reply, q.error);
      noStore(reply);
      return { entries: await reads.audit(q.data) };
    });
  }
  const markdown = opts.guardedMarkdown;
  if (markdown) {
    const input = z.object({
      variantId: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/[1-9]\d{0,19}$/),
      salePrice: z.string().regex(/^\d{1,6}(\.\d{1,2})?$/),
    }).strict();
    app.post("/operations/rewards-markdown", async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const body = input.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: "invalid_markdown" });
      try {
        const result = await markdown(body.data.variantId, body.data.salePrice);
        req.log.info({ variantId: body.data.variantId, ...result }, "Guarded reward markdown applied");
        return result;
      } catch (err) {
        if (err instanceof GuardedMarkdownError) {
          return reply.code(409).send({ error: "markdown_not_verified", message: err.message });
        }
        return reply.code(503).send({ error: "markdown_not_verified" });
      }
    });
  }

  // POST /v1/admin/v4/orders/:orderId/delivered — authorised manual delivery
  // confirmation for THE ATHOOR PRIVILEGE V4.0 (owner decision D-10).
  const confirmDelivery = opts.v4ConfirmDelivery;
  if (confirmDelivery) {
    const body = z.object({ deliveredAt: z.string().datetime({ offset: true }), note: z.string().min(3).max(300) }).strict();
    app.post("/v4/orders/:orderId/delivered", async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const admin = req.adminCtx as AdminCtx;
      const parsed = body.safeParse(req.body);
      const orderId = String((req.params as { orderId?: string }).orderId ?? "");
      if (!parsed.success) return sendValidationError(reply, parsed.error);
      const by = `${admin.adminUserId}: ${parsed.data.note}`;
      const result = await confirmDelivery(orderId, new Date(parsed.data.deliveredAt), by);
      req.log.info({ orderId, result }, "V4 manual delivery confirmation");
      const status = result === "confirmed" ? 200 : result === "not_found" ? 404 : result === "invalid_date" ? 400 : 409;
      return reply.code(status).send({ result });
    });
  }
  const service = opts.adjustmentService ?? new InMemoryAdminAdjustmentService();
  const customerLedgerSource =
    opts.customerLedgerSource ?? new InMemoryAdminCustomerLedgerSource();
  const fraudReviewSource = opts.fraudReviewSource ?? new InMemoryFraudReviewSource();
  const benefitRequestService = opts.benefitRequestService;
  const operationsService = opts.operationsService ?? new InMemoryAdminOperationsService();
  const analyticsService = opts.analyticsService ?? createInMemoryAnalyticsService();

  // POST /v1/admin/adjustments — manual signed point adjustment (Req 10.2/10.3).
  const staffOperationOf = (req: FastifyRequest) => { const k = req.headers["idempotency-key"]; const c = req.adminCtx as AdminCtx;
    return typeof k === "string" && /^[A-Za-z0-9._:-]{8,128}$/.test(k) ? { key: k, staffRef: c.staffId ? "staff:" + c.staffId : "admin:" + c.adminUserId, confirmDuplicate: Boolean((req.body as any)?.confirmDuplicate) } : undefined; };
  const replyForOperation = (reply: FastifyReply, err: unknown) => {
    if (err instanceof OperationReplayError) return reply.code(200).header("idempotent-replay", "true").send({ replayed: true, ledgerEntryId: err.ledgerEntryId });
    if (err instanceof PossibleDuplicateError) return reply.code(409).send({ error: "possible_duplicate", message: `An identical action was recorded at ${err.previousAt} (${err.previousBy}). Confirm to record a separate transaction.`, previousAt: err.previousAt });
    if (err instanceof OperationKeyMismatchError) return reply.code(422).send({ error: "idempotency_key_reused", message: err.message });
    return null;
  };
  app.post("/adjustments", async (req: FastifyRequest, reply: FastifyReply) => {
    const admin = req.adminCtx as AdminCtx; // guaranteed by the admin-auth preHandler
    const parsed = AdjustmentBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return sendValidationError(reply, parsed.error);
    }
    // Every caller, including break-glass emergency access, needs a durable idempotency key for money/points.
    if (!staffOperationOf(req)) return reply.code(428).send({ error: "idempotency_key_required", message: "An Idempotency-Key header (8–128 characters) is required for financial operations." });
    try {
      const result = await service.adjust(
        {
          customerId: parsed.data.customerId,
          points: parsed.data.points,
          reason: parsed.data.reason,
          pool: parsed.data.pool,
          operation: staffOperationOf(req),
        },
        admin,
      );
      return reply.code(201).send(toAdjustmentResponse(result));
    } catch (err) {
      const op = replyForOperation(reply, err); if (op) return op;
      const handled = replyForKnownError(reply, err);
      if (handled) {
        return handled;
      }
      throw err;
    }
  });

  // POST /v1/admin/credits — manual credit for a non-automatable action
  // (Req 10.4/10.8). Points are only ever awarded for such actions here.
  app.post("/credits", async (req: FastifyRequest, reply: FastifyReply) => {
    const admin = req.adminCtx as AdminCtx;
    const parsed = ManualCreditBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return sendValidationError(reply, parsed.error);
    }
    // Every caller, including break-glass emergency access, needs a durable idempotency key for money/points.
    if (!staffOperationOf(req)) return reply.code(428).send({ error: "idempotency_key_required", message: "An Idempotency-Key header (8–128 characters) is required for financial operations." });
    try {
      const result = await service.credit(
        {
          customerId: parsed.data.customerId,
          points: parsed.data.points,
          action: parsed.data.action,
          reason: parsed.data.reason,
          operation: staffOperationOf(req),
        },
        admin,
      );
      return reply.code(201).send(toAdjustmentResponse(result));
    } catch (err) {
      const op = replyForOperation(reply, err); if (op) return op;
      const handled = replyForKnownError(reply, err);
      if (handled) {
        return handled;
      }
      throw err;
    }
  });

  // GET /v1/admin/customers/:customerId/ledger — a customer's COMPLETE ledger
  // and transaction history, most-recent-first, each entry carrying its type,
  // point amount, reason, acting party, and timestamp (task 17.2, Req 10.5).
  app.get<{ Params: { customerId: string } }>(
    "/customers/:customerId/ledger",
    async (req, reply: FastifyReply) => {
      const customerId = (req.params.customerId ?? "").trim();
      if (customerId.length === 0) {
        return reply.code(400).send({
          error: "invalid_request",
          message: "A customer id is required.",
        });
      }
      const rawEntries = await customerLedgerSource.loadLedger(customerId);
      return buildAdminCustomerLedgerView(customerId, rawEntries);
    },
  );

  // GET /v1/admin/fraud-review — referrals and redemptions with, for each item,
  // its status, associated customer id, point/credit amount, and timestamp
  // (task 17.2, Req 10.6).
  app.get("/fraud-review", async () => {
    const [referrals, redemptions] = await Promise.all([
      fraudReviewSource.listReferrals(),
      fraudReviewSource.listRedemptions(),
    ]);
    return buildFraudReviewView(referrals, redemptions);
  });

  // Benefit-request fulfilment (task 41, Req 18.5/10.5/10.9). Registered only
  // when the service is wired: an unwired build must not present an empty queue
  // that reads as "nothing waiting" when the truth is "nothing is connected".
  if (benefitRequestService) {
    // GET /v1/admin/benefit-requests — the work queue (open, oldest first) and
    // the record of what was done (closed, most recent first).
    app.get("/benefit-requests", async () => benefitRequestService.view());

    // POST /v1/admin/benefit-requests/:id/transition — advance one request.
    // Idempotent: re-applying the status a request already holds succeeds and
    // changes nothing. A terminal request cannot be moved to a different status.
    app.post<{ Params: { id: string } }>(
      "/benefit-requests/:id/transition",
      async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
        const admin = req.adminCtx as AdminCtx;
        const parsed = BenefitRequestTransitionSchema.safeParse(req.body);
        if (!parsed.success) {
          return reply.code(400).send({
            error: "invalid_request",
            message:
              `A body of { status } is required, where status is one of: ` +
              `${BENEFIT_REQUEST_TRANSITIONS.join(", ")}. An optional reason of up to 500 characters may be supplied.`,
          });
        }
        try {
          const result = await benefitRequestService.transition(
            req.params.id,
            parsed.data.status,
            admin.adminUserId,
            parsed.data.reason,
          );
          return reply.code(200).send(result);
        } catch (err) {
          if (err instanceof BenefitRequestNotFoundError) {
            return reply.code(404).send({ error: err.code, message: err.message });
          }
          if (err instanceof BenefitRequestInvalidTransitionError) {
            // 409: the request exists, the transition is simply not legal from
            // where it stands. `from`/`to` are echoed so the operator sees why.
            return reply.code(409).send({
              error: err.code,
              message: err.message,
              from: err.from,
              to: err.to,
            });
          }
          throw err;
        }
      },
    );
  }

  // POST /v1/admin/operations/migration — the M0–M2 data cutover is NOT
  // exposed over HTTP (Req 10.7a): it depends on the M0 metafield export as its
  // rollback anchor and is run deliberately by an operator. A wired production
  // service refuses with {@link MigrationNotEnabledError} → 501, which is safer
  // and clearer than reporting a misleading `processed: 0`. Local/in-memory
  // services still return their configured counts, so existing behaviour and
  // tests are unchanged.
  app.post("/operations/migration", async (req: FastifyRequest, reply: FastifyReply) => {
    const admin = req.adminCtx as AdminCtx;
    try {
      const result = await operationsService.runMigration(admin);
      return reply.code(200).send(toAdminOperationResponse(result));
    } catch (err) {
      if (err instanceof MigrationNotEnabledError) {
        return reply.code(err.statusCode).send({ error: err.code, message: err.message });
      }
      throw err;
    }
  });

  // POST /v1/admin/operations/reconciliation — run reconciliation and return
  // the {processed, failed} completion result, recording the audit trail
  // (task 17.2, Req 10.7/10.9).
  app.post("/operations/reconciliation", async (req: FastifyRequest, reply: FastifyReply) => {
    const admin = req.adminCtx as AdminCtx;
    try {
      const result = await operationsService.runReconciliation(admin);
      return reply.code(200).send(toAdminOperationResponse(result));
    } catch (err) {
      if (err instanceof ReconciliationUnavailableError) {
        return reply.code(err.statusCode).send({ error: err.code, message: err.message });
      }
      throw err;
    }
  });

  // GET /v1/admin/analytics — loyalty-program analytics for a selectable date
  // range, derived solely from the ledger + Shopify order data via the hourly-
  // refreshed cached aggregates (task 17.3, Req 20). The admin-auth preHandler
  // above guarantees only an authenticated admin reaches this handler
  // (Req 20.1). Omitting the range applies + reports the default (Req 20.5); an
  // end-before-start range is rejected (Req 20.4); the response carries the
  // `computedAt` refresh timestamp (Req 20.6).
  app.get("/analytics", async (req: FastifyRequest, reply: FastifyReply) => {
    const parsed = AnalyticsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return sendValidationError(reply, parsed.error);
    }
    const range: DateRange | undefined =
      parsed.data.start !== undefined && parsed.data.end !== undefined
        ? { start: parsed.data.start, end: parsed.data.end }
        : undefined;
    try {
      const result = await analyticsService.getOverview(range);
      return reply.code(200).send(result);
    } catch (err) {
      if (err instanceof InvalidDateRangeError) {
        return reply.code(400).send({ error: err.code, message: err.message });
      }
      throw err;
    }
  });
}

export { REASON_MAX_LENGTH };
