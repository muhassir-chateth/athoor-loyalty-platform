import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { loadConfig } from "../config.js";
import { computeAppProxySignature } from "../auth/appProxy.js";
import { isExpectedShop } from "./auth.js";

const SECRET = "fixture-proxy-secret";
const STAGING = "athoor-loyalty-staging.myshopify.com";
const PRODUCTION = "myathoorlondon.myshopify.com";
const LOCAL_ID = "93ec71a4-4fe5-4b77-9cfd-b35d92882637";

function setup(shopDomain: string) {
  const resolve = vi.fn(async (id: string) => (id === "555" ? LOCAL_ID : null));
  // A real enroller would create a local row for an unknown id; it must never be reached cross-shop.
  const enrol = vi.fn(async () => LOCAL_ID);
  const app = buildApp(
    loadConfig({ NODE_ENV: "test", SHOPIFY_APP_PROXY_SECRET: SECRET, SHOPIFY_SHOP_DOMAIN: shopDomain }),
    {
      customerResolver: { resolveByShopifyCustomerId: resolve },
      lazyEnroller: { enrollVerifiedCustomer: enrol },
    },
  );
  return { app, resolve, enrol };
}

function signed(params: Record<string, string>) {
  const query = { timestamp: String(Math.floor(Date.now() / 1000)), ...params };
  const signature = computeAppProxySignature(query, SECRET);
  return "?" + new URLSearchParams({ ...query, signature }).toString();
}

describe("App Proxy environment isolation (shop-domain verification)", () => {
  it("accepts a correctly signed request from this service's own shop", async () => {
    const { app, resolve } = setup(STAGING);
    try {
      const res = await app.inject({ url: "/v1/balance" + signed({ shop: STAGING, logged_in_customer_id: "555" }) });
      expect(res.statusCode).not.toBe(401);
      expect(resolve).toHaveBeenCalledWith("555");
    } finally { await app.close(); }
  });

  it("rejects a correctly signed request from ANOTHER shop before any lookup or enrollment", async () => {
    const { app, resolve, enrol } = setup(PRODUCTION);
    try {
      const res = await app.inject({ url: "/v1/balance" + signed({ shop: STAGING, logged_in_customer_id: "777" }) });
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe("app_proxy_shop_mismatch");
      expect(resolve).not.toHaveBeenCalled();
      expect(enrol).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it("rejects a signed request with no shop parameter", async () => {
    const { app, resolve } = setup(STAGING);
    try {
      const res = await app.inject({ url: "/v1/balance" + signed({ logged_in_customer_id: "555" }) });
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe("app_proxy_shop_mismatch");
      expect(resolve).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it("cannot be bypassed by altering shop after signing", async () => {
    const { app } = setup(PRODUCTION);
    try {
      const q = signed({ shop: STAGING, logged_in_customer_id: "555" }).replace(encodeURIComponent(STAGING), encodeURIComponent(PRODUCTION));
      const res = await app.inject({ url: "/v1/balance" + q });
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe("app_proxy_signature_invalid");
    } finally { await app.close(); }
  });

  it.each([
    [STAGING, STAGING, true],
    [" Athoor-Loyalty-Staging.myshopify.com ", STAGING, true],
    [PRODUCTION, STAGING, false],
    ["athoor-loyalty-staging.myshopify.com.evil.com", STAGING, false],
    ["", STAGING, false],
  ])("isExpectedShop(%p, %p) = %p", (shop, expected, ok) => {
    expect(isExpectedShop(shop ? { shop } : {}, expected)).toBe(ok);
  });
});
