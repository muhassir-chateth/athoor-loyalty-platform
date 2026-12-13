/**
 * Athoor Management Console — staff authentication (Phase 1).
 *
 * Staff sign in to an INVITE-ONLY Supabase Auth project (separate per
 * environment) with email + password and a mandatory authenticator-app (TOTP)
 * second factor. The browser presents the resulting Supabase access token as
 * `Authorization: Bearer <jwt>` to the existing `/v1/admin` surface.
 *
 * Every protected request is checked HERE, server-side:
 *   1. ES256 signature against the project's published JWKS (public keys only —
 *      no Supabase secret is held by this service);
 *   2. issuer, audience `authenticated`, expiry / not-before;
 *   3. MFA: `aal === "aal2"` AND a `totp` entry in `amr` (password-only sessions
 *      are refused even though Supabase issued them);
 *   4. a server-side staff record (`staff_members`) that is ACTIVE and carries a
 *      role. A Supabase user with no staff record — e.g. anyone who somehow got
 *      an account — is refused. Customers never have Supabase accounts at all.
 *
 * The existing break-glass shared secret keeps working (owner-equivalent) but
 * stays server-side only: the console never uses or sees it.
 */
import { createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";
import type { AdminAuthenticator, AdminCtx } from "./adminAuth.js";
import type { Queryable } from "../ledger/repository.js";

export const STAFF_ROLES = ["owner", "manager", "support"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

export interface StaffRecord {
  id: string;
  authUserId: string;
  email: string;
  displayName: string;
  role: StaffRole;
  active: boolean;
}

/** Looks up the server-side staff record for a Supabase auth user id. */
export interface StaffDirectory {
  byAuthUserId(authUserId: string): Promise<StaffRecord | null>;
}

export class PgStaffDirectory implements StaffDirectory {
  constructor(private readonly db: Queryable) {}
  async byAuthUserId(authUserId: string): Promise<StaffRecord | null> {
    const r = await this.db.query<{ id: string; auth_user_id: string; email: string; display_name: string; role: StaffRole; active: boolean }>(
      `SELECT id::text, auth_user_id::text, email::text, display_name, role, active
         FROM staff_members WHERE auth_user_id = $1::uuid`, [authUserId]);
    const row = r.rows[0];
    return row ? { id: row.id, authUserId: row.auth_user_id, email: row.email, displayName: row.display_name, role: row.role, active: row.active } : null;
  }
}

export class InMemoryStaffDirectory implements StaffDirectory {
  constructor(private readonly records: StaffRecord[] = []) {}
  async byAuthUserId(authUserId: string): Promise<StaffRecord | null> {
    return this.records.find((r) => r.authUserId === authUserId) ?? null;
  }
}

/** Why a staff credential was refused. Surfaced as a 401 error code (never details of the token). */
export type StaffAuthFailure = "invalid_token" | "mfa_required" | "not_staff" | "staff_inactive";

export class StaffAuthError extends Error {
  constructor(readonly code: StaffAuthFailure) { super(code); }
}

/** Resolves a JWT `kid` to a verification key. */
export interface JwksSource { key(kid: string): Promise<KeyObject | null>; }

/** Fetches `<supabaseUrl>/auth/v1/.well-known/jwks.json`, caching keys for 10 minutes. */
export class HttpJwksSource implements JwksSource {
  private cache: { at: number; keys: Map<string, KeyObject> } | null = null;
  constructor(private readonly jwksUrl: string, private readonly fetchImpl: typeof fetch = fetch, private readonly ttlMs = 600_000) {}
  async key(kid: string): Promise<KeyObject | null> {
    const fresh = this.cache && Date.now() - this.cache.at < this.ttlMs;
    if (!fresh || !this.cache!.keys.has(kid)) await this.refresh();
    return this.cache?.keys.get(kid) ?? null;
  }
  private async refresh(): Promise<void> {
    const res = await this.fetchImpl(this.jwksUrl, { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`jwks fetch failed: ${res.status}`);
    const body = (await res.json()) as { keys?: Array<Record<string, unknown>> };
    const keys = new Map<string, KeyObject>();
    for (const jwk of body.keys ?? []) {
      if (jwk.kty === "EC" && jwk.crv === "P-256" && typeof jwk.kid === "string") {
        keys.set(jwk.kid, createPublicKey({ key: jwk as never, format: "jwk" }));
      }
    }
    this.cache = { at: Date.now(), keys };
  }
}

export class StaticJwksSource implements JwksSource {
  constructor(private readonly keys: Map<string, KeyObject>) {}
  async key(kid: string): Promise<KeyObject | null> { return this.keys.get(kid) ?? null; }
}

function b64urlJson(part: string): Record<string, unknown> | null {
  try { return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>; } catch { return null; }
}

export interface StaffTokenClaims { sub: string; email?: string; aal?: string; amr?: Array<{ method?: string } | string>; }

/** Verifies an ES256 Supabase access token. Returns the claims or throws StaffAuthError("invalid_token"). */
export async function verifySupabaseJwt(token: string, opts: { jwks: JwksSource; issuer: string; now?: () => number }): Promise<StaffTokenClaims> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new StaffAuthError("invalid_token");
  const header = b64urlJson(parts[0]!);
  const payload = b64urlJson(parts[1]!);
  if (!header || !payload || header.alg !== "ES256" || typeof header.kid !== "string") throw new StaffAuthError("invalid_token");
  const key = await opts.jwks.key(header.kid);
  if (!key) throw new StaffAuthError("invalid_token");
  const ok = cryptoVerify("sha256", Buffer.from(`${parts[0]}.${parts[1]}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(parts[2]!, "base64url"));
  if (!ok) throw new StaffAuthError("invalid_token");
  const nowSec = Math.floor((opts.now ? opts.now() : Date.now()) / 1000);
  const exp = Number(payload.exp), nbf = payload.nbf === undefined ? 0 : Number(payload.nbf);
  if (!Number.isFinite(exp) || exp <= nowSec || nbf > nowSec + 30) throw new StaffAuthError("invalid_token");
  if (payload.iss !== opts.issuer) throw new StaffAuthError("invalid_token");
  const aud = payload.aud;
  if (!(aud === "authenticated" || (Array.isArray(aud) && aud.includes("authenticated")))) throw new StaffAuthError("invalid_token");
  if (typeof payload.sub !== "string" || !/^[0-9a-f-]{36}$/i.test(payload.sub)) throw new StaffAuthError("invalid_token");
  return payload as unknown as StaffTokenClaims;
}

function hasTotp(amr: StaffTokenClaims["amr"]): boolean {
  return Array.isArray(amr) && amr.some((m) => (typeof m === "string" ? m : m?.method) === "totp");
}

export interface StaffAuthenticatorOptions {
  jwks: JwksSource;
  /** e.g. https://<ref>.supabase.co/auth/v1 */
  issuer: string;
  directory: StaffDirectory;
  now?: () => number;
}

/** Staff identity: Supabase JWT + mandatory TOTP + active server-side staff record. */
export class SupabaseStaffAuthenticator implements AdminAuthenticator {
  constructor(private readonly opts: StaffAuthenticatorOptions) {}
  async verify(token: string): Promise<AdminCtx | null> {
    const claims = await verifySupabaseJwt(token, { jwks: this.opts.jwks, issuer: this.opts.issuer, now: this.opts.now });
    if (claims.aal !== "aal2" || !hasTotp(claims.amr)) throw new StaffAuthError("mfa_required");
    const staff = await this.opts.directory.byAuthUserId(claims.sub);
    if (!staff) throw new StaffAuthError("not_staff");
    if (!staff.active) throw new StaffAuthError("staff_inactive");
    return { adminUserId: `staff:${staff.id}`, role: "admin", staffRole: staff.role, staffId: staff.id, staffEmail: staff.email, staffName: staff.displayName, via: "staff" };
  }
}

/**
 * Routes a bearer token: a JWT (three dot-separated parts) goes to the staff
 * authenticator; anything else to the break-glass shared secret, which is
 * owner-equivalent and never exposed to the console.
 */
export class CompositeAdminAuthenticator implements AdminAuthenticator {
  constructor(private readonly staff: AdminAuthenticator | null, private readonly breakGlass: AdminAuthenticator) {}
  async verify(token: string): Promise<AdminCtx | null> {
    if (token.split(".").length === 3) return this.staff ? this.staff.verify(token) : null;
    const ctx = await this.breakGlass.verify(token);
    return ctx ? { ...ctx, staffRole: "owner", via: "break_glass" } : null;
  }
}
