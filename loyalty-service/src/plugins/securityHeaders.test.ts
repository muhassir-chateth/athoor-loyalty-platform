import { describe, it, expect } from "vitest";
import Fastify from "fastify";
import { registerSecurityHeaders, HSTS_VALUE } from "./securityHeaders.js";

function build(hsts: boolean) {
  const app = Fastify();
  registerSecurityHeaders(app, { hsts });
  app.get("/plain", async () => ({ ok: true }));
  app.get("/own-cache", async (_req, reply) => {
    reply.header("cache-control", "private, no-store");
    return { ok: true };
  });
  app.get("/fail", async () => {
    throw new Error("boom");
  });
  return app;
}

describe("registerSecurityHeaders", () => {
  it("sets the baseline headers on a normal response", async () => {
    const res = await build(true).inject({ method: "GET", url: "/plain" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["strict-transport-security"]).toBe(HSTS_VALUE);
    expect(res.json()).toEqual({ ok: true });
  });

  it("never overwrites a header a route set itself", async () => {
    const res = await build(true).inject({ method: "GET", url: "/own-cache" });
    expect(res.headers["cache-control"]).toBe("private, no-store");
  });

  it("omits HSTS when HTTPS is not required", async () => {
    const res = await build(false).inject({ method: "GET", url: "/plain" });
    expect(res.headers["strict-transport-security"]).toBeUndefined();
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("applies to error and 404 responses too", async () => {
    const app = build(true);
    const err = await app.inject({ method: "GET", url: "/fail" });
    expect(err.statusCode).toBe(500);
    expect(err.headers["x-content-type-options"]).toBe("nosniff");
    const nf = await app.inject({ method: "GET", url: "/missing" });
    expect(nf.statusCode).toBe(404);
    expect(nf.headers["x-frame-options"]).toBe("DENY");
  });
});
