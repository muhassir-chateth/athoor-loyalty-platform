/**
 * Admin manual adjustments and manual credit (task 17.1,
 * Requirements 10.2, 10.3, 10.4, 10.8, 15.3, 15.4).
 *
 * Two admin operations live here, both producing exactly ONE `adjust` ledger
 * entry (the ledger's designated type for a manual movement) plus exactly ONE
 * immutable audit record (Req 10.9):
 *
 *   - {@link applyAdjustment} (Req 10.2/10.3): a signed integer point delta with
 *     a 1–500 char reason. Rejects a missing/empty/over-length reason, creating
 *     NO ledger entry and NO audit record.
 *
 *   - {@link grantManualCredit} (Req 10.4/10.8): a POSITIVE credit for a
 *     non-automatable action (e.g. an Instagram follow that no Shopify/partner
 *     API can verify — design.md Goals/Non-Goals). The action is only creditable
 *     through this manual path; the automated engine must refuse it — see
 *     {@link assertAutomatableAction} / {@link isManualOnlyAction} (Req 10.8).
 *
 * The acting Admin_User identifier is recorded (a) ON the ledger entry via the
 * existing `source_event_id` traceability column as `admin:<adminUserId>`, so
 * the entry itself carries who acted (Req 10.2/10.4), and (b) in the immutable
 * audit record (Req 10.9). The adjustment timestamp is the ledger entry's
 * `created_at`, and it is echoed in both the result and the audit detail.
 *
 * Both operations run the ledger append + audit append inside ONE transaction
 * (via the injected {@link Transactor}) so a failure of either leaves neither
 * behind — the ledger and audit trail stay consistent (Req 1.8).
 *
 * SAFETY: defining this module touches no live/production system. It issues SQL
 * only via the injected repository/recorder when a real Pool/PoolClient is
 * passed at runtime; the logic is unit-tested against fakes.
 */
import type { LedgerEntry, LedgerRepository, Queryable } from "../ledger/repository.js";
import { createExpiringPointLot } from "../ledger/pointLots.js";
import { V4_RULES } from "../privilege/ruleVersion.js";
import { consumeLotsFifo } from "../ledger/balance.js";
import type { MetafieldCacheEnqueuer } from "../shopify/metafieldCache.js";
import type { AuditRecord, AuditTrailRecorder } from "./auditTrail.js";
import type { AdminCtx } from "./adminAuth.js";

/** The inclusive reason length bounds for a manual adjustment/credit (Req 10.2/10.3/10.4). */
export const REASON_MIN_LENGTH = 1;
export const REASON_MAX_LENGTH = 500;

/** Stable machine-readable error codes surfaced to callers. */
export const ADJUSTMENT_ERROR_CODES = {
  invalidReason: "adjustment_invalid_reason",
  invalidAmount: "adjustment_invalid_amount",
  invalidAction: "credit_invalid_action",
  automatedGrantRejected: "automated_grant_rejected",
} as const;

/**
 * Thrown when a reason is missing/empty or exceeds 500 chars (Req 10.3). The
 * caller creates NO ledger entry and NO audit record and returns an
 * invalid-reason response.
 */
export class InvalidReasonError extends Error {
  readonly code = ADJUSTMENT_ERROR_CODES.invalidReason;
  constructor(message: string) {
    super(message);
    this.name = "InvalidReasonError";
  }
}

/** Thrown when a point amount is not a valid signed/positive integer as required. */
export class InvalidAmountError extends Error {
  readonly code = ADJUSTMENT_ERROR_CODES.invalidAmount;
  constructor(message: string) {
    super(message);
    this.name = "InvalidAmountError";
  }
}

/** Thrown when a manual credit does not identify a non-empty action. */
export class InvalidActionError extends Error {
  readonly code = ADJUSTMENT_ERROR_CODES.invalidAction;
  constructor(message: string) {
    super(message);
    this.name = "InvalidActionError";
  }
}

/**
 * Thrown when an AUTOMATED grant is attempted for an action that can only be
 * verified/credited manually (Req 10.8). The automated engine calls
 * {@link assertAutomatableAction} and this error signals the grant must be
 * refused.
 */
export class AutomatedGrantRejectedError extends Error {
  readonly code = ADJUSTMENT_ERROR_CODES.automatedGrantRejected;
  readonly action: string;
  constructor(action: string) {
    super(
      `Action '${action}' cannot be verified through any Shopify or partner API and may be ` +
        `credited only through a manual Admin_User credit (Requirement 10.8).`,
    );
    this.name = "AutomatedGrantRejectedError";
    this.action = action;
  }
}

/**
 * Runs `work` inside a single transaction, passing the transaction's
 * {@link Queryable} client so the ledger append + audit append commit or roll
 * back together. Mirrors the Transactor used across redemption/expiry/migration.
 */
export type Transactor = <T>(work: (tx: Queryable) => Promise<T>) => Promise<T>;

/** Prefix marking a ledger entry's `source_event_id` as admin-originated. */
const ADMIN_ACTOR_PREFIX = "admin:";

/** Build the ledger `source_event_id` value that records the acting admin (Req 10.2/10.4). */
export function adminActorTag(adminUserId: string): string {
  return `${ADMIN_ACTOR_PREFIX}${adminUserId}`;
}

/**
 * Validate and normalise a reason to 1–500 characters (Req 10.2/10.3/10.4).
 * Trims surrounding whitespace; the trimmed value must be non-empty and at most
 * 500 chars. Throws {@link InvalidReasonError} otherwise.
 */
export function validateReason(reason: unknown): string {
  if (typeof reason !== "string") {
    throw new InvalidReasonError("A reason of 1 to 500 characters is required.");
  }
  const trimmed = reason.trim();
  if (trimmed.length < REASON_MIN_LENGTH) {
    throw new InvalidReasonError("A non-empty reason of 1 to 500 characters is required.");
  }
  if (trimmed.length > REASON_MAX_LENGTH) {
    throw new InvalidReasonError(
      `The reason must not exceed ${REASON_MAX_LENGTH} characters; received ${trimmed.length}.`,
    );
  }
  return trimmed;
}

/**
 * Actions that CANNOT be verified through any Shopify or partner API and are
 * therefore creditable ONLY through a manual Admin_User credit (Req 10.8;
 * design.md Goals/Non-Goals — e.g. an Instagram follow). This is the single
 * source of truth for the manual-only action set; the automated earning engine
 * consults it via {@link assertAutomatableAction}.
 */
export const MANUAL_ONLY_ACTIONS: readonly string[] = [
  "instagram_follow",
  "social_share",
  "in_store_event_attendance",
  "offline_action",
];

const MANUAL_ONLY_ACTION_SET = new Set<string>(MANUAL_ONLY_ACTIONS);

/** True iff `action` may be credited only via a manual Admin_User credit (Req 10.8). */
export function isManualOnlyAction(action: string): boolean {
  return MANUAL_ONLY_ACTION_SET.has(normaliseAction(action));
}

/**
 * Guard for the AUTOMATED grant path (Req 10.8): the earning engine calls this
 * before granting points for an action. It throws
 * {@link AutomatedGrantRejectedError} for a manual-only action so the automated
 * grant is refused and the points are only ever awarded through a manual admin
 * credit.
 */
export function assertAutomatableAction(action: string): void {
  if (isManualOnlyAction(action)) {
    throw new AutomatedGrantRejectedError(normaliseAction(action));
  }
}

function normaliseAction(action: unknown): string {
  return typeof action === "string" ? action.trim() : "";
}

/** Input for a manual point adjustment (Req 10.2). */
export interface AdjustmentInput {
  /** Staff-console operation key: reserved in the ledger transaction (durable idempotency + duplicate check). */
  operation?: StaffOperationRef;
  /** The customer whose balance is adjusted. */
  customerId: string;
  /** Signed, non-zero integer point delta (positive credit / negative debit). */
  points: number;
  /** A 1–500 char reason for the adjustment. */
  reason: string;
  /**
   * Under V4 only: which balance the staff change applies to. "v4" (default) = new
   * Athoor Privilege points (V4 rewards, never expire); "legacy" = a correction to the
   * customer's earlier-programme balance (original rewards kept, never expires).
   * Ignored while the legacy rules are active (behaviour unchanged).
   */
  pool?: StaffPool;
}

/** Input for a manual credit for a non-automatable action (Req 10.4). */
export interface ManualCreditInput {
  /** Staff-console operation key: reserved in the ledger transaction (durable idempotency + duplicate check). */
  operation?: StaffOperationRef;
  /** The customer being credited. */
  customerId: string;
  /** POSITIVE integer point amount to credit. */
  points: number;
  /** The non-automatable action being credited (identified in the ledger + audit). */
  action: string;
  /** A 1–500 char reason that identifies the action. */
  reason: string;
}

/** The result of a manual adjustment / manual credit. */
export interface AdjustmentResult {
  /** The single `adjust` ledger entry created. */
  entry: LedgerEntry;
  /** The immutable audit record created (Req 10.9). */
  audit: AuditRecord;
}

/** Which balance a staff change applies to under V4. */
export type StaffPool = "v4" | "legacy";
/** Ledger reasons for V4 staff entries carry this prefix, so every reader (reconciliation) can tell the pool. */
export const V4_STAFF_ADJUSTMENT_PREFIX = "v4_staff_adjustment: ";
export const V4_STAFF_CREDIT_PREFIX = "v4_staff_credit: ";
export class LegacyCorrectionError extends Error {
  readonly code = "legacy_correction_not_allowed" as const;
  constructor() { super("A correction to earlier-programme points needs a customer who already holds or held earlier-programme points."); this.name = "LegacyCorrectionError"; }
}
/** The pool a staff change uses: undefined = legacy rules active (unchanged behaviour). */
export function staffPoolFor(v4Active: boolean | undefined, requested?: StaffPool): StaffPool | undefined {
  if (!v4Active) return undefined;
  return requested === "legacy" ? "legacy" : "v4";
}
const INSERT_NON_EXPIRING_LOT_SQL = `
  INSERT INTO point_lots (customer_id, ledger_entry_id, original_points, remaining_points, earned_at, expires_at, rule_version)
  VALUES ($1, $2, $3, $3, $4, NULL, $5)`;
/** Backs a positive staff entry with a lot: 12-month expiry under legacy rules; never-expiring V4 or legacy lot under V4. */
async function createStaffLot(tx: Queryable, customerId: string, entry: LedgerEntry, pool: StaffPool | undefined): Promise<void> {
  if (entry.points <= 0) return;
  if (pool === undefined) { await createExpiringPointLot(tx, customerId, entry); return; }
  await tx.query(INSERT_NON_EXPIRING_LOT_SQL, [customerId, entry.id, entry.points, entry.createdAt, pool === "v4" ? V4_RULES : null]);
}
async function assertLegacyHistory(tx: Queryable, customerId: string): Promise<void> {
  const r = await tx.query<{ n: string | number }>("SELECT count(*) AS n FROM point_lots WHERE customer_id = $1 AND rule_version IS NULL", [customerId]);
  if (Number(r?.rows?.[0]?.n ?? 0) === 0) throw new LegacyCorrectionError();
}

/** Dependencies shared by the adjustment/credit operations. */
export interface AdjustmentDeps {
  /** The append-only ledger repository (task 2.1) — the only ledger writer. */
  repo: LedgerRepository;
  /** The immutable audit trail recorder (Req 10.9). */
  audit: AuditTrailRecorder;
  /** Runs the ledger append + audit append inside one transaction. */
  transactor: Transactor;
  /** True when THE ATHOOR PRIVILEGE V4.0 rules are active (staff points then follow V4; see StaffPool). */
  v4Active?: boolean;
  /**
   * OPTIONAL Metafield_Cache refresh enqueuer (Req 13.5a). An adjustment or
   * manual credit changes the customer's Balance, so the display cache is
   * refreshed off the request path. Threaded in ONLY when the Shopify Admin
   * token is configured; otherwise omitted and reconciliation converges the
   * cache (Req 13.7). Best-effort: enqueued AFTER the transaction commits, and
   * a queue failure never fails the adjustment.
   */
  metafieldEnqueuer?: MetafieldCacheEnqueuer;
}

/**
 * Enqueues a Metafield_Cache refresh for `customerId` when an enqueuer is wired
 * (Req 13.5a). A no-op when none is configured (Admin token absent), in which
 * case the periodic reconciliation job converges the cache (Req 13.7).
 */
async function enqueueCacheRefresh(deps: AdjustmentDeps, customerId: string): Promise<void> {
  if (deps.metafieldEnqueuer) {
    await deps.metafieldEnqueuer.enqueueMetafieldCache({ customerId });
  }
}

function assertNonZeroInteger(points: unknown): number {
  if (typeof points !== "number" || !Number.isInteger(points)) {
    throw new InvalidAmountError("A signed integer point amount is required.");
  }
  if (!Number.isSafeInteger(points)) {
    throw new InvalidAmountError("The point amount must be within the safe integer range.");
  }
  if (points === 0) {
    throw new InvalidAmountError("An adjustment must record a non-zero point movement.");
  }
  return points;
}

/**
 * Apply a manual point adjustment (Req 10.2/10.3). Validates the reason (1–500
 * chars, {@link InvalidReasonError} otherwise — NO ledger entry / audit) and
 * the signed non-zero integer amount, then, in ONE transaction, appends exactly
 * one `adjust` ledger entry recording the delta, reason, acting admin (via
 * `source_event_id`) and timestamp, and one immutable audit record.
 */
/** A staff operation's idempotency key and the deliberate-duplicate confirmation. */
export interface StaffOperationRef { key: string; staffRef: string; confirmDuplicate?: boolean }
/** The key was already committed: the original ledger entry is the result (no second movement). */
export class OperationReplayError extends Error { constructor(readonly ledgerEntryId: string | null) { super("operation_replayed"); } }
/** The key was reused for a different customer or amount. */
export class OperationKeyMismatchError extends Error { constructor() { super("This idempotency key was already used for a different action."); } }
/** An identical action (any staff member) was committed within the window; confirm to record a separate one. */
export class PossibleDuplicateError extends Error { constructor(readonly previousAt: string, readonly previousBy: string) { super("possible_duplicate"); } }
export const DUPLICATE_WINDOW_MINUTES = 10;
const OP_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
const OP_FIND_SQL = "SELECT ledger_entry_id::text, operation, customer_id::text, fingerprint FROM staff_operation_keys WHERE key = $1";
const OP_DUPLICATE_SQL = "SELECT staff_ref, created_at FROM staff_operation_keys WHERE customer_id = $1::uuid AND fingerprint = $2 AND created_at > now() - make_interval(mins => $3::int) ORDER BY created_at DESC LIMIT 1";
const OP_RESERVE_SQL = "INSERT INTO staff_operation_keys (key, operation, staff_ref, customer_id, fingerprint, confirmed_duplicate) VALUES ($1, $2, $3, $4::uuid, $5, $6)";
const OP_LINK_SQL = "UPDATE staff_operation_keys SET ledger_entry_id = $2::uuid WHERE key = $1";
/** Runs inside the ledger transaction. The per-customer advisory lock serialises every server instance. */
export async function reserveStaffOperation(tx: { query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> }, operation: "adjustment" | "manual_credit", customerId: string, fingerprint: string, op: StaffOperationRef): Promise<void> {
  await tx.query(OP_LOCK_SQL, ["athoor-op:" + customerId]);
  const existing = (await tx.query(OP_FIND_SQL, [op.key])).rows[0];
  if (existing) {
    if (existing.operation !== operation || existing.customer_id !== customerId || existing.fingerprint !== fingerprint) throw new OperationKeyMismatchError();
    throw new OperationReplayError(existing.ledger_entry_id ?? null);
  }
  if (!op.confirmDuplicate) {
    const d = (await tx.query(OP_DUPLICATE_SQL, [customerId, fingerprint, DUPLICATE_WINDOW_MINUTES])).rows[0];
    if (d) throw new PossibleDuplicateError(new Date(d.created_at).toISOString(), String(d.staff_ref));
  }
  await tx.query(OP_RESERVE_SQL, [op.key, operation, op.staffRef, customerId, fingerprint, Boolean(op.confirmDuplicate)]);
}
const SELECT_DEBITABLE_LOTS_SQL = `
  SELECT remaining_points FROM point_lots
   WHERE customer_id = $1 AND remaining_points > 0 AND (expires_at IS NULL OR expires_at > $2)
     AND ($3::text IS NULL OR ($3 = 'legacy' AND rule_version IS NULL) OR ($3 = 'v4' AND rule_version = $4))
   FOR UPDATE`;
/**
 * Consumes up to `amount` points from the customer's spendable lots (FIFO) inside
 * the adjustment transaction. Lots are locked first so the amount taken never
 * exceeds what remains; any part of the debit not backed by a lot (for example
 * a balance that pre-dates lots) is left as a plain ledger debit, as before.
 */
export async function consumeLotsForDebit(tx: Queryable, customerId: string, amount: number, asOf: Date, pool?: StaffPool): Promise<number> {
  const res = await tx.query<{ remaining_points: string | number }>(SELECT_DEBITABLE_LOTS_SQL, [customerId, asOf, pool ?? null, V4_RULES]);
  const available = (res?.rows ?? []).reduce((a, r) => a + Number(r.remaining_points), 0);
  const take = Math.min(amount, available);
  if (take > 0) await consumeLotsFifo(customerId, take, tx, asOf, pool);
  return take;
}
export class AdjustmentCustomerNotFoundError extends Error {
  readonly code = "customer_not_found" as const;
  constructor() { super("No loyalty member exists with that customerId."); this.name = "AdjustmentCustomerNotFoundError"; }
}
/** True for Postgres foreign-key violations (e.g. an adjustment for a customer id that does not exist). */
export const isForeignKeyViolation = (err: unknown): boolean => {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code === "23503" || e?.cause?.code === "23503";
};

export const adjustmentFingerprint = (points: number, reason: string) => `adj:${points}:${reason.trim().toLowerCase().replace(/\s+/g, " ")}`;
export const creditFingerprint = (points: number, action: string) => `cred:${action}:${points}`;

export async function applyAdjustment(
  input: AdjustmentInput,
  admin: AdminCtx,
  deps: AdjustmentDeps,
): Promise<AdjustmentResult> {
  // Validate FIRST so a bad request creates nothing (Req 10.3).
  const reason = validateReason(input.reason);
  const points = assertNonZeroInteger(input.points);
  const pool = staffPoolFor(deps.v4Active, input.pool);
  const storedReason = pool === "v4" ? V4_STAFF_ADJUSTMENT_PREFIX + reason : reason;
  const result = await deps.transactor(async (tx) => {
    if (pool === "legacy" && points > 0) await assertLegacyHistory(tx, input.customerId);
    if (input.operation) await reserveStaffOperation(tx as any, "adjustment", input.customerId, adjustmentFingerprint(points, reason), input.operation);
    const entry = await deps.repo.append(
      {
        customerId: input.customerId,
        entryType: "adjust",
        points,
        reason: storedReason,
        sourceEventId: adminActorTag(admin.adminUserId),
      },
      tx,
    );

    // A positive adjustment credits the customer, so back it with a matching
    // 12-month Point_Lot to keep the credited points spendable (Req 10.2a,
    // Req 1.3a, Property 17). A negative adjustment creates no lot; instead it
    // consumes the customer's spendable lots oldest-first, so a later expiry
    // scan cannot deduct the same points a second time.
    await createStaffLot(tx, input.customerId, entry, pool);
    if (points < 0) await consumeLotsForDebit(tx, input.customerId, -points, entry.createdAt, pool);

    if (input.operation) await (tx as any).query(OP_LINK_SQL, [input.operation.key, entry.id]);
    const audit = await deps.audit.record(
      {
        adminUserId: admin.adminUserId,
        operationType: "adjustment",
        affectedCustomerId: input.customerId,
        ledgerEntryId: entry.id,
        detail: {
          points,
          reason,
          ...(pool ? { pool } : {}),
          adjustmentTimestamp: entry.createdAt.toISOString(),
        },
      },
      tx,
    );

    return { entry, audit };
  });

  // The adjustment changed the Balance, so refresh the display cache off the
  // request path (Req 13.1/13.5a). Enqueued after the commit and best-effort:
  // the ledger is authoritative, so a queue failure must not fail the operation.
  await enqueueCacheRefresh(deps, input.customerId);

  return result;
}

/**
 * Grant a manual credit for a non-automatable action (Req 10.4/10.8). Validates
 * the reason (1–500 chars) and a positive integer amount, requires a non-empty
 * action identifier, and — in ONE transaction — appends exactly one positive
 * `adjust` (adjustment earning) ledger entry recording the credited amount, the
 * identified action, the acting admin (via `source_event_id`) and timestamp,
 * plus one immutable audit record typed `manual_credit`.
 *
 * This is the ONLY path that credits a manual-only action; the automated engine
 * refuses such actions via {@link assertAutomatableAction} (Req 10.8).
 */
export async function grantManualCredit(
  input: ManualCreditInput,
  admin: AdminCtx,
  deps: AdjustmentDeps,
): Promise<AdjustmentResult> {
  const reason = validateReason(input.reason);
  const action = normaliseAction(input.action);
  if (action.length === 0) {
    throw new InvalidActionError("A manual credit must identify the action being credited.");
  }
  const points = assertNonZeroInteger(input.points);
  if (points < 0) {
    throw new InvalidAmountError("A manual credit must be a positive point amount.");
  }

  const pool = staffPoolFor(deps.v4Active, "v4");
  const result = await deps.transactor(async (tx) => {
    if (input.operation) await reserveStaffOperation(tx as any, "manual_credit", input.customerId, creditFingerprint(points, action), input.operation);
    const entry = await deps.repo.append(
      {
        customerId: input.customerId,
        entryType: "adjust",
        points,
        // The reason identifies the action (Req 10.4); the action is also
        // captured structurally in the audit detail below.
        reason: pool === "v4" ? V4_STAFF_CREDIT_PREFIX + reason : reason,
        sourceEventId: adminActorTag(admin.adminUserId),
      },
      tx,
    );

    // Manual credits are always positive, so every one gets a matching
    // 12-month Point_Lot (Req 10.4, Req 1.3a, Property 17).
    await createStaffLot(tx, input.customerId, entry, pool);

    if (input.operation) await (tx as any).query(OP_LINK_SQL, [input.operation.key, entry.id]);
    const audit = await deps.audit.record(
      {
        adminUserId: admin.adminUserId,
        operationType: "manual_credit",
        affectedCustomerId: input.customerId,
        ledgerEntryId: entry.id,
        detail: {
          points,
          action,
          reason,
          creditTimestamp: entry.createdAt.toISOString(),
        },
      },
      tx,
    );

    return { entry, audit };
  });

  // The credit changed the Balance → refresh the display cache (Req 13.1/13.5a).
  await enqueueCacheRefresh(deps, input.customerId);

  return result;
}
