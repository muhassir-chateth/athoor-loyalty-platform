import { describe, expect, it } from "vitest";
import { InMemoryIdempotencyStore } from "../idempotency/store.js";
import { isPermitted } from "./permissions.js";
import { guardStaffChange, OperationGuard, type StaffRow } from "./staffOps.js";

const row = (id: string, role: StaffRow["role"], active = true): StaffRow => ({ id, authUserId: "a" + id, email: id + "@x.test", displayName: id, role, active, createdAt: "", updatedAt: "", createdBy: "", mfa: true, lastSignInAt: null });

describe("staff change guard", () => {
  const all = [row("o1", "owner"), row("m1", "manager"), row("s1", "support")];
  it("blocks self-deactivation, self-demotion and removing the last active Owner", () => {
    expect(() => guardStaffChange(all, "o1", "o1", { active: false })).toThrow(/own account/);
    expect(() => guardStaffChange(all, "o1", "o1", { role: "manager" })).toThrow(/own account/);
    expect(() => guardStaffChange(all, "o2", "o1", { active: false })).toThrow(/active Owner/);
    expect(guardStaffChange([...all, row("o2", "owner")], "o2", "o1", { active: false }).id).toBe("o1");
    expect(guardStaffChange(all, "o1", "s1", { active: false }).id).toBe("s1");
    expect(() => guardStaffChange(all, "o1", "zz", { active: false })).toThrow(/not found/);
  });
});

describe("operation guard", () => {
  it("replays a completed key, refuses a concurrent repeat, and asks before a duplicate", async () => {
    const g = new OperationGuard(new InMemoryIdempotencyStore());
    const a = await g.begin("staff1", "key-00000001", "fp1", false);
    expect("token" in a).toBe(true);
    await expect(g.begin("staff1", "key-00000001", "fp1", false)).rejects.toThrow(/already being processed/);
    await g.finish((a as { token: string }).token, "fp1", { statusCode: 201, payload: "{\"ok\":1}", contentType: "application/json" });
    const r = await g.begin("staff1", "key-00000001", "fp1", false);
    expect("replay" in r && r.replay.statusCode).toBe(201);
    await expect(g.begin("staff1", "key-00000002", "fp1", false)).rejects.toThrow(/identical action/);
    expect("token" in (await g.begin("staff1", "key-00000003", "fp1", true))).toBe(true);
    expect("token" in (await g.begin("staff2", "key-00000001", "fp2", false))).toBe(true); // keys are scoped per staff member
  });
});

describe("Increment 5 permissions (server-side)", () => {
  it("staff management and erasure are Owner-only; operations follow the existing matrix", () => {
    for (const [m, u] of [["GET", "/v1/admin/console/staff"], ["POST", "/v1/admin/console/staff"], ["POST", "/v1/admin/console/staff/:id"], ["GET", "/v1/admin/console/c360/:key/erasure"], ["POST", "/v1/admin/console/c360/:key/erasure"]] as const) {
      expect(isPermitted("owner", m, u)).toBe(true); expect(isPermitted("manager", m, u)).toBe(false); expect(isPermitted("support", m, u)).toBe(false);
    }
    expect(isPermitted("manager", "POST", "/v1/admin/adjustments")).toBe(true);
    expect(isPermitted("support", "POST", "/v1/admin/adjustments")).toBe(false);
    expect(isPermitted("support", "POST", "/v1/admin/v4/orders/:orderId/delivered")).toBe(false);
    expect(isPermitted("support", "POST", "/v1/admin/benefit-requests/:id/transition")).toBe(true);
    expect(isPermitted("support", "GET", "/v1/admin/fraud-review")).toBe(false);
  });
});
