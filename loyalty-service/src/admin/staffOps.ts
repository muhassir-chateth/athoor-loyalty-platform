/**
 * Management Suite — Increment 5: staff operations.
 *  - PgStaffAdmin: Owner-controlled directory, role changes, activation, addition (audited as staff_change).
 *    Access is revoked on the next request: every staff request re-reads staff_members.active.
 *    Supabase invitations stay in Supabase's dashboard (no service key on this server).
 *  - OperationGuard: idempotency (existing store), one-in-flight per key, and a 2-minute duplicate check.
 *  - CustomerErasure: Owner-only. Shopify first (customerDelete only where Shopify allows it), then the
 *    existing redaction procedure for loyalty data, which retains the ledger and audit records.
 */
import type { Queryable } from "../ledger/repository.js";
import type { StaffRole } from "./staffAuth.js";
import type { AuditTrailRecorder } from "./auditTrail.js";
import type { IdempotencyStore, StoredResponse } from "../idempotency/store.js";
import type { ShopifyCustomerReader } from "./consoleShopify.js";
import { runCustomerRedaction, type RedactionTransactor } from "../privacy/redaction.js";

export const STAFF_ROLES: readonly StaffRole[] = ["owner", "manager", "support"];
export interface StaffRow { id: string; authUserId: string; email: string; displayName: string; role: StaffRole; active: boolean; createdAt: string; updatedAt: string; createdBy: string; mfa: boolean | null; lastSignInAt: string | null }
export class StaffAdminError extends Error { constructor(readonly code: string, message: string, readonly status = 409) { super(message); } }

/** Pure guard: no self-demotion/deactivation, and never leave the suite without an active Owner. */
export function guardStaffChange(all: StaffRow[], actorStaffId: string | null, targetId: string, change: { active?: boolean; role?: StaffRole }): StaffRow {
  const t = all.find((s) => s.id === targetId);
  if (!t) throw new StaffAdminError("not_found", "Staff member not found.", 404);
  const demotes = change.role !== undefined && change.role !== "owner" && t.role === "owner";
  const deactivates = change.active === false && t.active;
  if (actorStaffId && t.id === actorStaffId && (demotes || deactivates)) throw new StaffAdminError("cannot_change_self", "You cannot deactivate or demote your own account.");
  if (t.role === "owner" && t.active && (demotes || deactivates) && all.filter((s) => s.active && s.role === "owner").length <= 1)
    throw new StaffAdminError("last_owner", "At least one active Owner must remain.");
  return t;
}

const LIST_WITH_AUTH = `SELECT s.id::text, s.auth_user_id::text, s.email::text, s.display_name, s.role, s.active, s.created_at, s.updated_at, s.created_by,
  EXISTS (SELECT 1 FROM auth.mfa_factors f WHERE f.user_id = s.auth_user_id AND f.factor_type = 'totp' AND f.status = 'verified') mfa,
  (SELECT u.last_sign_in_at FROM auth.users u WHERE u.id = s.auth_user_id) last_sign_in_at
  FROM staff_members s ORDER BY s.active DESC, s.role, s.display_name`;
const LIST_PLAIN = `SELECT s.id::text, s.auth_user_id::text, s.email::text, s.display_name, s.role, s.active, s.created_at, s.updated_at, s.created_by,
  NULL::boolean mfa, NULL::timestamptz last_sign_in_at FROM staff_members s ORDER BY s.active DESC, s.role, s.display_name`;

export interface ActorRef { adminUserId: string; staffId: string | null }
export class PgStaffAdmin {
  constructor(private readonly db: Queryable, private readonly audit: AuditTrailRecorder) {}
  async list(): Promise<StaffRow[]> {
    let r; try { r = await this.db.query<Record<string, any>>(LIST_WITH_AUTH); } catch { r = await this.db.query<Record<string, any>>(LIST_PLAIN); }
    return r.rows.map((x) => ({ id: x.id, authUserId: x.auth_user_id, email: x.email, displayName: x.display_name, role: x.role, active: x.active,
      createdAt: new Date(x.created_at).toISOString(), updatedAt: new Date(x.updated_at).toISOString(), createdBy: x.created_by, mfa: x.mfa, lastSignInAt: x.last_sign_in_at ? new Date(x.last_sign_in_at).toISOString() : null }));
  }
  async update(targetId: string, change: { active?: boolean; role?: StaffRole }, actor: ActorRef): Promise<StaffRow> {
    const before = guardStaffChange(await this.list(), actor.staffId, targetId, change);
    await this.db.query(`UPDATE staff_members SET active = COALESCE($2::boolean, active), role = COALESCE($3::text, role), updated_at = now() WHERE id = $1::uuid`,
      [targetId, change.active ?? null, change.role ?? null]);
    await this.audit.record({ adminUserId: actor.adminUserId, operationType: "staff_change", detail: { staffId: targetId, email: before.email, before: { role: before.role, active: before.active }, change } });
    return (await this.list()).find((s) => s.id === targetId)!;
  }
  /** Adds an existing Supabase Auth user (invited in Supabase's dashboard) as staff. MFA is still enforced at sign-in. */
  async add(input: { email: string; displayName: string; role: StaffRole }, actor: ActorRef): Promise<StaffRow> {
    let u; try { u = await this.db.query<{ id: string }>(`SELECT id::text FROM auth.users WHERE lower(email) = lower($1) LIMIT 1`, [input.email]); }
    catch { throw new StaffAdminError("auth_unavailable", "Supabase Auth users cannot be read from this database.", 503); }
    const id = u.rows[0]?.id; if (!id) throw new StaffAdminError("auth_user_not_found", "Invite this email in Supabase Auth first, then add them here.", 404);
    const dup = await this.db.query(`SELECT 1 FROM staff_members WHERE auth_user_id = $1::uuid OR lower(email::text) = lower($2)`, [id, input.email]);
    if (dup.rows.length) throw new StaffAdminError("already_staff", "This person already has a staff record. Change their role or status instead.");
    await this.db.query(`INSERT INTO staff_members (auth_user_id, email, display_name, role, active, created_by) VALUES ($1::uuid, $2, $3, $4, true, $5)`,
      [id, input.email, input.displayName, input.role, `staff:${actor.staffId ?? actor.adminUserId}`]);
    await this.audit.record({ adminUserId: actor.adminUserId, operationType: "staff_change", detail: { added: input.email, role: input.role } });
    return (await this.list()).find((s) => s.authUserId === id)!;
  }
}

/** Idempotency + concurrency + duplicate detection for operational POSTs (single service instance). */
export class OperationGuard {
  private inflight = new Set<string>();
  private recent = new Map<string, number>();
  constructor(private readonly store: IdempotencyStore, private readonly duplicateWindowMs = 120_000) {}
  async begin(scope: string, key: string, fingerprint: string | null, confirmDuplicate: boolean, now = Date.now()): Promise<{ replay: StoredResponse } | { token: string }> {
    const token = `${scope}:${key}`;
    const stored = await this.store.get(`console:${token}`); if (stored) return { replay: stored };
    if (this.inflight.has(token)) throw new StaffAdminError("request_in_progress", "This action is already being processed.");
    if (fingerprint && !confirmDuplicate) { const at = this.recent.get(fingerprint); if (at && now - at < this.duplicateWindowMs) throw new StaffAdminError("possible_duplicate", "An identical action was recorded in the last two minutes. Confirm to submit it again."); }
    this.inflight.add(token); return { token };
  }
  async finish(token: string, fingerprint: string | null, response: StoredResponse, now = Date.now()): Promise<void> {
    try { if (response.statusCode < 500) await this.store.put(`console:${token}`, response); if (fingerprint && response.statusCode < 300) this.recent.set(fingerprint, now); }
    finally { this.inflight.delete(token); }
  }
  release(token: string) { this.inflight.delete(token); }
}

export interface PgPoolLike extends Queryable { connect(): Promise<Queryable & { release(): void }> }
export function pgTransactor(pool: PgPoolLike): RedactionTransactor {
  return { async transaction(fn) { const c = await pool.connect(); try { await c.query("BEGIN"); const out = await fn(c as any); await c.query("COMMIT"); return out; } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); } } };
}

/** Owner-only erasure. Never deletes ledger rows (financial records) or audit history. */
export class CustomerErasure {
  constructor(private readonly db: Queryable, private readonly tx: RedactionTransactor, private readonly shopify: ShopifyCustomerReader | null) {}
  private async resolve(key: string) {
    const isLoyalty = key.startsWith("l:"); const loyaltyKey = isLoyalty ? key.slice(2) : null;
    if (loyaltyKey && !/^[0-9a-f-]{36}$/i.test(loyaltyKey)) throw new StaffAdminError("invalid_key", "Invalid customer key.", 400);
    if (!isLoyalty && !/^\d{1,20}$/.test(key)) throw new StaffAdminError("invalid_key", "Invalid customer key.", 400);
    const r = await this.db.query<{ id: string; sid: string | null; email: string | null }>(isLoyalty ? `SELECT id::text, shopify_customer_id::text sid, email::text FROM customers WHERE id = $1::uuid` : `SELECT id::text, shopify_customer_id::text sid, email::text FROM customers WHERE shopify_customer_id::text = $1`, [isLoyalty ? loyaltyKey : key]);
    return { loyaltyId: r.rows[0]?.id ?? null, shopifyId: isLoyalty ? r.rows[0]?.sid ?? null : key, alreadyAnonymised: r.rows[0] ? !r.rows[0].email || /redacted/i.test(r.rows[0].email) : false };
  }
  async preview(key: string) {
    const c = await this.resolve(key);
    const shop = c.shopifyId && this.shopify ? await this.shopify.canDelete(c.shopifyId).catch(() => null) : null;
    const loyalty = c.loyaltyId ? await runCustomerRedaction(this.tx, { customerId: c.loyaltyId, dryRun: true }) : null;
    const [led, pend] = c.loyaltyId ? await Promise.all([
      this.db.query<{ n: string; bal: string }>(`SELECT COUNT(*)::text n, COALESCE(SUM(points),0)::text bal FROM ledger_entries WHERE customer_id = $1::uuid`, [c.loyaltyId]),
      this.db.query<{ n: string }>(`SELECT COUNT(*)::text n FROM redemptions WHERE customer_id = $1::uuid AND status = 'issued'`, [c.loyaltyId])]) : [null, null];
    return { key, ...c, shopify: shop ? { ...shop, method: shop.canDelete ? "customerDelete" : shop.exists ? "customerRequestDataErasure" : "not_in_shopify" } : null,
      loyalty, retained: { ledgerEntries: Number(led?.rows[0]?.n ?? 0), pointsBalance: Number(led?.rows[0]?.bal ?? 0), issuedVouchers: Number(pend?.rows[0]?.n ?? 0) },
      confirmPhrase: `ERASE ${key}` };
  }
  async execute(key: string, confirmText: string, actorId: string) {
    if (confirmText !== `ERASE ${key}`) throw new StaffAdminError("not_confirmed", `Type ERASE ${key} to confirm.`, 400);
    const p = await this.preview(key); const out: Record<string, unknown> = { key };
    if (p.shopify?.exists) {
      if (!p.shopify.canDelete) throw new StaffAdminError("shopify_erasure_required", "This customer has orders, so Shopify does not allow deletion. Shopify's data-erasure request (write_customer_data_erasure) is required; it is not yet granted. Nothing was changed.");
      const d = await this.shopify!.deleteCustomer(p.shopifyId!); if (!d.deleted) throw new StaffAdminError("shopify_refused", "Shopify refused: " + d.errors.join("; "));
      out.shopify = "deleted";
    }
    if (p.loyaltyId) out.loyalty = await runCustomerRedaction(this.tx, { customerId: p.loyaltyId, dryRun: false, confirm: true, actorId });
    return out;
  }
}
