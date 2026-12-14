import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
describe("webhook HMAC source", () => {
  it("defaults to SHOPIFY_WEBHOOK_SECRET and never falls back silently", () => {
    expect(loadConfig({ NODE_ENV: "test", SHOPIFY_CLIENT_SECRET: "cs" }).shopify.webhookSecret).toBeUndefined();
    expect(loadConfig({ NODE_ENV: "test", SHOPIFY_WEBHOOK_SECRET: "ws", SHOPIFY_CLIENT_SECRET: "cs" }).shopify.webhookSecret).toBe("ws");
  });
  it("uses the bound client secret only when explicitly selected", () => {
    expect(loadConfig({ NODE_ENV: "test", SHOPIFY_WEBHOOK_HMAC_SOURCE: "client_secret", SHOPIFY_CLIENT_SECRET: "cs", SHOPIFY_WEBHOOK_SECRET: "ws" }).shopify.webhookSecret).toBe("cs");
    expect(loadConfig({ NODE_ENV: "test", SHOPIFY_WEBHOOK_HMAC_SOURCE: "client_secret" }).shopify.webhookSecret).toBeUndefined(); // still fails closed
  });
});
