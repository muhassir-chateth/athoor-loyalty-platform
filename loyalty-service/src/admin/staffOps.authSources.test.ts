import { describe, expect, it } from "vitest";
import { PgStaffAdmin, STAFF_AUTH_SOURCES, StaffAdminError } from "./staffOps.js";

/** Fake DB: SQL that mentions a "blocked" relation fails like Postgres would (missing view / no privilege). */
function fakeDb(blocked: string[], authUserId: string | null = "u-1") {
  const seen: string[] = [];
  const staffRow = { id: "s-1", auth_user_id: "u-1", email: "staff@example.test", display_name: "Staff", role: "owner", active: true,
    created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z", created_by: "x", is_test: false };
  return {
    seen,
    db: {
      async query(sql: string, params?: unknown[]) {
        seen.push(sql);
        const hit = blocked.find((b) => sql.includes(b));
        if (hit) throw Object.assign(new Error(`permission denied for ${hit}`), { code: "42501" });
        if (/FROM staff_members s ORDER BY/.test(sql)) {
          const withAuth = sql.includes("mfa_factors");
          return { rows: [{ ...staffRow, mfa: withAuth ? true : null, last_sign_in_at: withAuth ? "2026-12-20T10:00:00Z" : null }] };
        }
        if (/SELECT id::text FROM .*users WHERE lower\(email\)/.test(sql)) return { rows: authUserId ? [{ id: authUserId }] : [] };
        if (/SELECT 1 FROM staff_members WHERE auth_user_id/.test(sql)) return { rows: [] };
        if (/INSERT INTO staff_members/.test(sql)) { staffRow.auth_user_id = String(params?.[0]); return { rows: [] }; }
        return { rows: [] };
      },
    },
  };
}
const audit = { record: async () => undefined } as never;

describe("staff console Supabase Auth sources (least-privilege role compatible)", () => {
  it("prefers the narrow athoor_staff_auth views", async () => {
    const f = fakeDb([]);
    const rows = await new PgStaffAdmin(f.db as never, audit).list();
    expect(f.seen[0]).toContain("athoor_staff_auth.mfa_factors");
    expect(f.seen[0]).toContain("athoor_staff_auth.users");
    expect(f.seen[0]).not.toContain("FROM auth.users");
    expect(rows[0]).toMatchObject({ mfa: true, lastSignInAt: "2026-12-20T10:00:00.000Z" });
  });
  it("falls back to auth.* when the views are absent (backend still on postgres)", async () => {
    const f = fakeDb(["athoor_staff_auth."]);
    const rows = await new PgStaffAdmin(f.db as never, audit).list();
    expect(f.seen).toHaveLength(2);
    expect(f.seen[1]).toContain(" auth.mfa_factors");
    expect(rows[0]!.mfa).toBe(true);
  });
  it("still lists staff (auth facts unknown) when no auth source is readable", async () => {
    const f = fakeDb(["athoor_staff_auth.", " auth."]);
    const rows = await new PgStaffAdmin(f.db as never, audit).list();
    expect(f.seen).toHaveLength(3);
    expect(rows[0]).toMatchObject({ mfa: null, lastSignInAt: null });
  });
  it("adds staff by looking the email up through the views first", async () => {
    const f = fakeDb([]);
    await new PgStaffAdmin(f.db as never, audit).add({ email: "new@example.test", displayName: "New", role: "viewer" as never }, { adminUserId: "a", staffId: "s-1" });
    expect(f.seen.find((q) => /lower\(email\) = lower/.test(q))).toContain(STAFF_AUTH_SOURCES[0].users);
  });
  it("adds staff via auth.users when the views are absent", async () => {
    const f = fakeDb(["athoor_staff_auth."]);
    await new PgStaffAdmin(f.db as never, audit).add({ email: "new@example.test", displayName: "New", role: "viewer" as never }, { adminUserId: "a", staffId: "s-1" });
    expect(f.seen.filter((q) => /lower\(email\) = lower/.test(q)).pop()).toContain("FROM auth.users");
  });
  it("reports auth_unavailable (503) when no auth source is readable", async () => {
    const f = fakeDb(["athoor_staff_auth.", " auth."]);
    await expect(new PgStaffAdmin(f.db as never, audit).add({ email: "n@example.test", displayName: "N", role: "viewer" as never }, { adminUserId: "a", staffId: null }))
      .rejects.toMatchObject({ code: "auth_unavailable" } satisfies Partial<StaffAdminError>);
  });
});
