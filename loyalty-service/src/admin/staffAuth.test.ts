import { describe, expect, it } from "vitest";
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";
import Fastify from "fastify";
import {
  CompositeAdminAuthenticator, InMemoryStaffDirectory, StaffAuthError, StaticJwksSource, SupabaseStaffAuthenticator,
  type StaffRecord,
} from "./staffAuth.js";
import { SharedSecretAdminAuthenticator } from "./adminAuth.js";
import { ADMIN_PERMISSIONS, isPermitted } from "./permissions.js";
import { adminRoutes } from "./routes.js";
import type { ConsoleReadSource } from "./consoleReads.js";

const ISS = "https://example.supabase.co/auth/v1";
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const other = generateKeyPairSync("ec", { namedCurve: "P-256" });
const KID = "k1";
const jwks = new StaticJwksSource(new Map<string, KeyObject>([[KID, publicKey]]));
const OWNER_SUB = "11111111-1111-4111-8111-111111111111";
const SUPPORT_SUB = "22222222-2222-4222-8222-222222222222";
const INACTIVE_SUB = "33333333-3333-4333-8333-333333333333";
const STRANGER_SUB = "44444444-4444-4444-8444-444444444444";
const staff: StaffRecord[] = [
  { id: "s-owner", authUserId: OWNER_SUB, email: "owner@example.test", displayName: "Owner", role: "owner", active: true },
  { id: "s-support", authUserId: SUPPORT_SUB, email: "support@example.test", displayName: "Support", role: "support", active: true },
  { id: "s-off", authUserId: INACTIVE_SUB, email: "off@example.test", displayName: "Off", role: "manager", active: false },
];

function jwt(claims: Record<string, unknown>, opts: { key?: KeyObject; kid?: string; alg?: string } = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: opts.alg ?? "ES256", kid: opts.kid ?? KID, typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ iss: ISS, aud: "authenticated", exp: now + 600, iat: now, aal: "aal2", amr: [{ method: "totp", timestamp: now }, { method: "password", timestamp: now }], ...claims })).toString("base64url");
  const sig = cryptoSign("sha256", Buffer.from(`${header}.${body}`), { key: opts.key ?? privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `${header}.${body}.${sig}`;
}
const auth = new SupabaseStaffAuthenticator({ jwks, issuer: ISS, directory: new InMemoryStaffDirectory(staff) });
const code = async (t: string) => { try { await auth.verify(t); return "ok"; } catch (e) { return e instanceof StaffAuthError ? e.code : "throw"; } };

describe("SupabaseStaffAuthenticator — every check is server-side", () => {
  it("accepts an aal2 + TOTP token for an active staff member and carries the server-side role", async () => {
    const ctx = await auth.verify(jwt({ sub: OWNER_SUB }));
    expect(ctx).toMatchObject({ staffRole: "owner", staffId: "s-owner", via: "staff", adminUserId: "staff:s-owner" });
  });
  it("refuses password-only sessions (aal1) and aal2 without a TOTP factor", async () => {
    expect(await code(jwt({ sub: OWNER_SUB, aal: "aal1", amr: [{ method: "password" }] }))).toBe("mfa_required");
    expect(await code(jwt({ sub: OWNER_SUB, aal: "aal2", amr: [{ method: "password" }] }))).toBe("mfa_required");
  });
  it("refuses users with no staff record and inactive staff", async () => {
    expect(await code(jwt({ sub: STRANGER_SUB }))).toBe("not_staff");
    expect(await code(jwt({ sub: INACTIVE_SUB }))).toBe("staff_inactive");
  });
  it("refuses forged, expired, wrong-issuer, wrong-audience, wrong-algorithm and unknown-key tokens", async () => {
    expect(await code(jwt({ sub: OWNER_SUB }, { key: other.privateKey }))).toBe("invalid_token");
    const t = jwt({ sub: OWNER_SUB }); const [h, , s] = t.split(".");
    const tampered = `${h}.${Buffer.from(JSON.stringify({ sub: OWNER_SUB, iss: ISS, aud: "authenticated", exp: 9e9, aal: "aal2", amr: ["totp"] })).toString("base64url")}.${s}`;
    expect(await code(tampered)).toBe("invalid_token");
    expect(await code(jwt({ sub: OWNER_SUB, exp: Math.floor(Date.now() / 1000) - 5 }))).toBe("invalid_token");
    expect(await code(jwt({ sub: OWNER_SUB, iss: "https://evil.supabase.co/auth/v1" }))).toBe("invalid_token");
    expect(await code(jwt({ sub: OWNER_SUB, aud: "anon" }))).toBe("invalid_token");
    expect(await code(jwt({ sub: OWNER_SUB }, { alg: "HS256" }))).toBe("invalid_token");
    expect(await code(jwt({ sub: OWNER_SUB }, { kid: "nope" }))).toBe("invalid_token");
    expect(await code("not.a.jwt")).toBe("invalid_token");
  });
});

describe("CompositeAdminAuthenticator", () => {
  it("routes JWTs to staff auth and anything else to the break-glass secret (owner-equivalent)", async () => {
    const c = new CompositeAdminAuthenticator(auth, new SharedSecretAdminAuthenticator("break-glass-secret-xyz"));
    expect(await c.verify("break-glass-secret-xyz")).toMatchObject({ staffRole: "owner", via: "break_glass" });
    expect(await c.verify("wrong-secret")).toBeNull();
    expect((await c.verify(jwt({ sub: SUPPORT_SUB })))?.staffRole).toBe("support");
  });
  it("with the console disabled, JWTs are refused outright", async () => {
    const c = new CompositeAdminAuthenticator(null, new SharedSecretAdminAuthenticator("s3cret-value-123"));
    expect(await c.verify(jwt({ sub: OWNER_SUB }))).toBeNull();
  });
});

describe("permission matrix", () => {
  it("unlisted routes are owner-only; operations are owner-only; support cannot see liabilities", () => {
    expect(isPermitted("manager", "POST", "/v1/admin/some/new/route")).toBe(false);
    expect(isPermitted("owner", "POST", "/v1/admin/some/new/route")).toBe(true);
    expect(isPermitted("manager", "POST", "/v1/admin/operations/reconciliation")).toBe(false);
    expect(isPermitted("support", "GET", "/v1/admin/console/liabilities")).toBe(false);
    expect(isPermitted("support", "GET", "/v1/admin/console/customers")).toBe(true);
    expect(isPermitted("support", "POST", "/v1/admin/adjustments")).toBe(false);
    for (const roles of Object.values(ADMIN_PERMISSIONS)) expect(roles).toContain("owner");
  });
});

describe("admin routes enforce auth, MFA and role on every request", () => {
  const reads: ConsoleReadSource = {
    overview: async () => ({ ok: true }) as never, liabilities: async () => ({ ok: true }) as never,
    searchCustomers: async () => [], customer: async () => null, audit: async () => [],
  };
  async function app() {
    const a = Fastify();
    await a.register(adminRoutes, { prefix: "/v1/admin", consoleReads: reads, adminAuthenticator: new CompositeAdminAuthenticator(auth, new SharedSecretAdminAuthenticator("break-glass-secret-xyz")) });
    return a;
  }
  const get = async (url: string, token?: string) => { const a = await app(); const r = await a.inject({ method: "GET", url, headers: token ? { authorization: `Bearer ${token}` } : {} }); return { status: r.statusCode, body: r.json() as Record<string, unknown> }; };

  it("no token → 401; password-only → 401 mfa_required; not staff → 401 not_staff", async () => {
    expect((await get("/v1/admin/console/overview")).status).toBe(401);
    expect((await get("/v1/admin/console/overview", jwt({ sub: OWNER_SUB, aal: "aal1", amr: [{ method: "password" }] }))).body.error).toBe("mfa_required");
    expect((await get("/v1/admin/console/overview", jwt({ sub: STRANGER_SUB }))).body.error).toBe("not_staff");
  });
  it("owner reaches the overview; support is 403 on it but can search customers; /me reports the role", async () => {
    expect((await get("/v1/admin/console/overview", jwt({ sub: OWNER_SUB }))).status).toBe(200);
    expect((await get("/v1/admin/console/overview", jwt({ sub: SUPPORT_SUB }))).status).toBe(403);
    expect((await get("/v1/admin/console/customers?q=", jwt({ sub: SUPPORT_SUB }))).status).toBe(200);
    expect((await get("/v1/admin/me", jwt({ sub: SUPPORT_SUB }))).body).toMatchObject({ role: "support", staffId: "s-support" });
  });
  it("support is refused write actions server-side even with a valid token", async () => {
    const a = await app();
    const r = await a.inject({ method: "POST", url: "/v1/admin/adjustments", headers: { authorization: `Bearer ${jwt({ sub: SUPPORT_SUB })}`, "content-type": "application/json" }, payload: { customerId: "x", points: 10, reason: "t" } });
    expect(r.statusCode).toBe(403);
  });
});
