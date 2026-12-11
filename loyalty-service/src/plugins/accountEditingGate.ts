/**
 * Launch decision (2026-12-10): customers edit their name, email, addresses and
 * marketing consent in Shopify's native customer account, not in the portal.
 *
 * While `PORTAL_ACCOUNT_EDITING_ENABLED` is not true, every write to the portal's
 * account-editing endpoints is refused with 403 `account_editing_disabled` and the
 * URL of the Shopify account page. Reads are untouched, so Profile and Addresses
 * still display. No `write_customers` scope is needed while the gate is closed.
 *
 * The hook runs after authentication and before rate limiting and idempotency, so a
 * refused write reaches no Shopify mutation. Unauthenticated requests still get 401.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const GATED_PATH = /^\/v1\/profile\/(identity|consent|addresses)(\/|$|\?)/;

export function isGatedAccountWrite(method: string, url: string): boolean {
  return WRITE_METHODS.has(method.toUpperCase()) && GATED_PATH.test(url);
}

export function registerAccountEditingGate(app: FastifyInstance, opts: { enabled: boolean }): void {
  if (opts.enabled) return;
  // preHandler, registered directly AFTER registerAuth in the /v1 scope: an
  // unauthenticated request has already been answered 401 by auth, so this gate
  // never changes the unauthenticated response and never reveals route existence.
  app.addHook("preHandler", async (req: FastifyRequest, reply: FastifyReply) => {
    if (!isGatedAccountWrite(req.method, req.url)) return;
    return reply.code(403).send({
      error: "account_editing_disabled",
      message: "Please update your details in your account.",
    });
  });
}
