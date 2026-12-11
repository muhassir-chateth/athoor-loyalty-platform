/**
 * Baseline security headers on every response (found missing by the 2026-12-10
 * staging security check: only the edge's `server` header was returned).
 *
 * The service is a JSON API reached through the Shopify App Proxy and by Shopify
 * webhooks, so the headers are the API-appropriate set:
 *   - `X-Content-Type-Options: nosniff`   stop MIME sniffing of JSON bodies.
 *   - `X-Frame-Options: DENY`             nothing here is meant to be framed.
 *   - `Referrer-Policy: no-referrer`      never leak signed proxy query strings.
 *   - `Cache-Control: no-store`           default for responses carrying member data;
 *                                         a route that already set its own value keeps it.
 *   - `Strict-Transport-Security`         only when HTTPS is required (production/staging).
 *
 * No Content-Security-Policy is set: responses are JSON, and a CSP would not
 * survive the App Proxy anyway. Headers a route set explicitly are never overwritten.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export const HSTS_VALUE = "max-age=31536000; includeSubDomains" as const;

export function registerSecurityHeaders(app: FastifyInstance, opts: { hsts: boolean }): void {
  app.addHook("onSend", async (_req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    const setIfAbsent = (name: string, value: string) => {
      if (!reply.hasHeader(name)) reply.header(name, value);
    };
    setIfAbsent("x-content-type-options", "nosniff");
    setIfAbsent("x-frame-options", "DENY");
    setIfAbsent("referrer-policy", "no-referrer");
    setIfAbsent("cache-control", "no-store");
    if (opts.hsts) setIfAbsent("strict-transport-security", HSTS_VALUE);
    return payload;
  });
}
