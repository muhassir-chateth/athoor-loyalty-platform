import { describe, it, expect } from "vitest";
import Fastify from "fastify";
import { registerAccountEditingGate, isGatedAccountWrite } from "./accountEditingGate.js";

function build(enabled: boolean) {
  const app = Fastify();
  // Stand-in for registerAuth: rejects requests without a header, as the real chain does.
  app.addHook("preHandler", async (req, reply) => {
    if (req.headers["x-test-auth"] !== "ok") return reply.code(401).send({ error: "identity_resolution_failed", message: "x" });
  });
  registerAccountEditingGate(app, { enabled });
  const ok = async () => ({ reached: true });
  app.get("/v1/profile/identity", ok);
  app.put("/v1/profile/identity", ok);
  app.get("/v1/profile/consent", ok);
  app.put("/v1/profile/consent", ok);
  app.get("/v1/profile/addresses", ok);
  app.post("/v1/profile/addresses", ok);
  app.put("/v1/profile/favourites/:id", ok);
  return app;
}
const AUTH = { "x-test-auth": "ok" };

describe("account editing gate (launch: native Shopify account editing)", () => {
  it("refuses authenticated identity, consent and address writes with a closed 403 envelope", async () => {
    const app = build(false);
    for (const [method, url] of [["PUT", "/v1/profile/identity"], ["PUT", "/v1/profile/consent"], ["POST", "/v1/profile/addresses"], ["POST", "/v1/profile/addresses?shop=x&signature=y"]] as const) {
      const res = await app.inject({ method, url, headers: AUTH, payload: {} });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(Object.keys(res.json()).sort()).toEqual(["error", "message"]);
      expect(res.json().error).toBe("account_editing_disabled");
    }
  });
  it("does not change the unauthenticated response (auth still answers first)", async () => {
    const res = await build(false).inject({ method: "PUT", url: "/v1/profile/identity", payload: {} });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe("identity_resolution_failed");
  });
  it("leaves reads and unrelated profile writes untouched", async () => {
    const app = build(false);
    for (const [method, url] of [["GET", "/v1/profile/identity"], ["GET", "/v1/profile/consent"], ["GET", "/v1/profile/addresses"], ["PUT", "/v1/profile/favourites/123"]] as const) {
      const res = await app.inject({ method, url, headers: AUTH, payload: {} });
      expect(res.statusCode, `${method} ${url}`).toBe(200);
    }
  });
  it("lets writes through when explicitly enabled", async () => {
    const res = await build(true).inject({ method: "PUT", url: "/v1/profile/identity", headers: AUTH, payload: {} });
    expect(res.statusCode).toBe(200);
  });
  it("matches only the three account paths", () => {
    expect(isGatedAccountWrite("POST", "/v1/profile/addresses/abc")).toBe(true);
    expect(isGatedAccountWrite("PUT", "/v1/profile/identityx")).toBe(false);
    expect(isGatedAccountWrite("GET", "/v1/profile/identity")).toBe(false);
  });
});
