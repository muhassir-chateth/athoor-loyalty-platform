import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { loadConfig } from "../config.js";
import { stagingAuditPool } from "./stagingAccessAudit.js";

const customerId = "93ec71a4-4fe5-4b77-9cfd-b35d92882637";
const authorization = "Bearer fixture-token";
const auditUrl = "postgresql://athoor_privacy_audit_writer:fixture@db.zgmdosehusllotkpdshw.supabase.co/postgres?sslmode=verify-full";

function setup(write: () => Promise<void> = async () => {}) {
  const record = vi.fn(write);
  const app = buildApp(loadConfig({ NODE_ENV: "test" }), {
    tokenVerifier: { verify: async (token) => token === "fixture-token" ? "555" : null },
    customerResolver: { resolveByShopifyCustomerId: async (id) => id === "555" ? customerId : null },
    stagingAccessAudit: { key: Buffer.alloc(32, 1), record },
  });
  return { app, record };
}

describe("staging customer-data access audit", () => {
  it("records only a keyed actor and a route template for an authenticated request", async () => {
    const { app, record } = setup();
    try {
      await app.inject({ url: "/v1/profile/identity?example=private-value", headers: { authorization } });
      expect(record).toHaveBeenCalledWith({
        actor: expect.stringMatching(/^[0-9a-f]{64}$/),
        authentication: "customer_account_api",
        method: "GET",
        route: "/v1/profile/identity",
      });
      expect(JSON.stringify(record.mock.calls)).not.toMatch(/fixture-token|private-value|93ec71a4/);
    } finally {
      await app.close();
    }
  });

  it("does not audit public or rejected anonymous requests as customer access", async () => {
    const { app, record } = setup();
    try {
      expect((await app.inject("/v1/version")).statusCode).toBe(200);
      expect((await app.inject("/v1/profile/identity")).statusCode).toBe(401);
      expect(record).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("blocks a protected request when the audit cannot append", async () => {
    const { app, record } = setup(async () => { throw new Error("private error detail"); });
    try {
      const response = await app.inject({ url: "/v1/profile/identity", headers: { authorization } });
      expect(record).toHaveBeenCalledTimes(1);
      expect(response.statusCode).toBe(503);
      expect(response.body).not.toContain("private error detail");
    } finally {
      await app.close();
    }
  });

  it("rejects non-staging targets, weak TLS, broad credentials and shared staff access", async () => {
    const shop = "athoor-loyalty-staging.myshopify.com";
    const config = loadConfig({
      NODE_ENV: "production", REQUIRE_HTTPS: "true",
      SHOPIFY_SHOP_DOMAIN: shop, SHOPIFY_STOREFRONT_DOMAIN: shop,
      PGSSL: "true", DATABASE_URL: auditUrl.replace("athoor_privacy_audit_writer", "staging_app_fixture"),
    });
    await stagingAuditPool(config, auditUrl).end();
    expect(() => stagingAuditPool(config, auditUrl.replace("verify-full", "require"))).toThrow();
    expect(() => stagingAuditPool(config, auditUrl.replace("zgmdosehusllotkpdshw", "another-project"))).toThrow();
    expect(() => stagingAuditPool(config, auditUrl.replace("athoor_privacy_audit_writer", "postgres"))).toThrow();
    expect(() => stagingAuditPool(loadConfig({}), auditUrl)).toThrow();
    expect(() => stagingAuditPool({ ...config, admin: { authSecret: "fixture" } }, auditUrl)).toThrow();
    expect(() => stagingAuditPool({
      ...config,
      database: { ...config.database, connectionString: auditUrl.replace("zgmdosehusllotkpdshw", "another-project") },
    }, auditUrl)).toThrow();
  });
});
