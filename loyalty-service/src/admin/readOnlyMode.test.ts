/** Stage A: STAFF_OPERATIONS_ENABLED is enforced at the API for staff sessions; secure default is read-only. */
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { loadConfig } from "../config.js";
import { InMemoryAdminAdjustmentService } from "./adjustmentService.js";
import type { AdminAuthenticator } from "./adminAuth.js";
let app: FastifyInstance | undefined;
afterEach(async () => { await app?.close(); app = undefined; });
const auth: AdminAuthenticator = { async verify(t) { return t === "staff-tok" ? { adminUserId: "staff-1", role: "admin", staffRole: "owner", staffId: "s1", via: "staff" } as any : t === "glass-tok" ? { adminUserId: "ops", role: "admin", via: "break_glass" } as any : null; } };
const build = (enabled?: boolean) => { const service = new InMemoryAdminAdjustmentService(); app = buildApp(loadConfig({ NODE_ENV: "test" }), { adminAuthenticator: auth, adminAdjustmentService: service, staffOperationsEnabled: enabled } as any); return service; };
const post = (tok: string) => app!.inject({ method: "POST", url: "/v1/admin/adjustments", headers: { authorization: "Bearer " + tok, "idempotency-key": "readonly-test-key-1" }, payload: { customerId: "c1", points: 5, reason: "read-only check" } });
describe("read-only mode", () => {
  it("defaults to refusing staff writes at the API, with nothing recorded", async () => {
    const svc = build(undefined);
    const r = await post("staff-tok");
    expect(r.statusCode).toBe(403); expect(r.json().error).toBe("operations_disabled"); expect(svc.entries()).toHaveLength(0);
    const me = await app!.inject({ method: "GET", url: "/v1/admin/me", headers: { authorization: "Bearer staff-tok" } });
    expect(me.json().operationsEnabled).toBe(false);
  });
  it("keeps reads available and leaves break-glass maintenance unchanged", async () => {
    const svc = build(false);
    expect((await app!.inject({ method: "GET", url: "/v1/admin/me", headers: { authorization: "Bearer staff-tok" } })).statusCode).toBe(200);
    expect((await post("glass-tok")).statusCode).toBe(201); expect(svc.entries()).toHaveLength(1);
  });
  it("allows staff writes only when explicitly enabled", async () => {
    const svc = build(true);
    expect((await post("staff-tok")).statusCode).toBe(201); expect(svc.entries()).toHaveLength(1);
  });
});
