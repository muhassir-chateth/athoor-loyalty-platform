/**
 * Serves the Athoor Management Console (static HTML/CSS/JS) from this service at
 * `/console`. Same origin as `/v1/admin`, so no CORS. No third-party scripts:
 * the CSP allows scripts and styles from this origin only, and network calls
 * only to this origin and the configured staff Supabase Auth project.
 *
 * The page itself holds no data and no secret; everything it shows comes from
 * `/v1/admin/*`, which enforces authentication, MFA and role on every request.
 * `/console/config.json` exposes ONLY the Supabase project URL and its
 * publishable (anon) key — both public by design.
 */
import { readFileSync } from "node:fs";
import type { FastifyInstance, FastifyReply } from "fastify";

export interface ConsoleStaticOptions { supabaseUrl: string; supabaseAnonKey: string; environmentLabel: string; }

const DIR = new URL("../../console/", import.meta.url);
const ASSETS: Record<string, { file: string; type: string }> = {
  "app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "app.css": { file: "app.css", type: "text/css; charset=utf-8" },
};

function securityHeaders(reply: FastifyReply, supabaseUrl: string): FastifyReply {
  return reply
    .header("content-security-policy", [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "font-src 'self'",
      `connect-src 'self' ${supabaseUrl}`,
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; "))
    .header("x-frame-options", "DENY")
    .header("x-content-type-options", "nosniff")
    .header("referrer-policy", "no-referrer")
    .header("x-robots-tag", "noindex, nofollow")
    .header("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=()")
    .header("cross-origin-opener-policy", "same-origin")
    .header("cache-control", "no-store");
}

export async function consoleStaticRoutes(app: FastifyInstance, opts: ConsoleStaticOptions): Promise<void> {
  const read = (f: string) => readFileSync(new URL(f, DIR), "utf8");
  // Read once at boot so a missing file fails the deploy, not a staff request.
  const html = read("index.html");
  const assets = Object.fromEntries(Object.entries(ASSETS).map(([k, v]) => [k, { body: read(v.file), type: v.type }]));
  const config = JSON.stringify({ supabaseUrl: opts.supabaseUrl, supabaseAnonKey: opts.supabaseAnonKey, environment: opts.environmentLabel });

  const page = async (_req: unknown, reply: FastifyReply) => securityHeaders(reply, opts.supabaseUrl).type("text/html; charset=utf-8").send(html);
  app.get("/console", page);
  app.get("/console/", page);
  app.get("/console/config.json", async (_req, reply) => securityHeaders(reply, opts.supabaseUrl).type("application/json").send(config));
  app.get("/console/:asset", async (req, reply) => {
    const a = assets[(req.params as { asset: string }).asset];
    if (!a) return reply.code(404).send({ error: "not_found" });
    return securityHeaders(reply, opts.supabaseUrl).type(a.type).send(a.body);
  });
  app.get("/console/robots.txt", async (_req, reply) => reply.type("text/plain").send("User-agent: *\nDisallow: /\n"));
}
