import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { consoleStaticRoutes } from "./static.js";

describe("console static pages", () => {
  async function app() {
    const a = Fastify();
    await a.register(consoleStaticRoutes, { supabaseUrl: "https://example.supabase.co", supabaseAnonKey: "anon-publishable-key-123456", environmentLabel: "Staging" });
    return a;
  }
  it("serves the page with strict security headers and no-store", async () => {
    const r = await (await app()).inject({ method: "GET", url: "/console" });
    expect(r.statusCode).toBe(200);
    const csp = String(r.headers["content-security-policy"]);
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("connect-src 'self' https://example.supabase.co");
    expect(csp).not.toContain("unsafe-inline");
    expect(r.headers["x-frame-options"]).toBe("DENY");
    expect(r.headers["x-robots-tag"]).toBe("noindex, nofollow");
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.body).not.toMatch(/<script>(?!\s*<\/script>)/); // no inline script
  });
  it("config exposes only the public project URL and publishable key", async () => {
    const r = await (await app()).inject({ method: "GET", url: "/console/config.json" });
    expect(Object.keys(r.json()).sort()).toEqual(["environment", "supabaseAnonKey", "supabaseUrl"]);
  });
  it("serves only the known assets", async () => {
    const a = await app();
    expect((await a.inject({ method: "GET", url: "/console/app.js" })).statusCode).toBe(200);
    expect((await a.inject({ method: "GET", url: "/console/..%2Fpackage.json" })).statusCode).toBe(404);
    expect((await a.inject({ method: "GET", url: "/console/index.ts" })).statusCode).toBe(404);
  });
});
