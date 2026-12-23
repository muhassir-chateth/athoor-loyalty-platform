/**
 * Management Console: shared bottle pool (registered inside the /v1/admin scope,
 * so admin auth, role permissions and the read-only switch already apply).
 *
 * Every POST needs an Idempotency-Key. For count changes the key becomes the
 * ledger source key, so a repeat (double click, retry after a network error) is
 * applied once, durably.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AdminCtx } from "./adminAuth.js";
import type { InventoryPoolService } from "../inventory/service.js";

const frag = z.enum(["GDA", "OLM", "IDE"]);
const reason = z.string().trim().min(3).max(300);
const bottles = z.number().int().min(0).max(100_000);

export function registerInventoryRoutes(app: FastifyInstance, svc: InventoryPoolService): void {
  const actor = (req: FastifyRequest) => { const c = req.adminCtx as AdminCtx; return c.staffId ? `staff:${c.staffId}` : `admin:${c.adminUserId}`; };
  const keyOf = (req: FastifyRequest, reply: FastifyReply): string | null => {
    const k = req.headers["idempotency-key"];
    if (typeof k === "string" && /^[A-Za-z0-9._:-]{8,128}$/.test(k)) return k;
    void reply.code(428).send({ error: "idempotency_key_required", message: "An Idempotency-Key header is required for this action." });
    return null;
  };
  const bad = (reply: FastifyReply, e: z.ZodError) => reply.code(400).send({ error: "invalid_request", message: e.issues.map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`).join("; ") });
  const fail = (reply: FastifyReply, e: unknown) => {
    const err = e as { code?: string; status?: number; message: string };
    if (!err.code || !err.status) throw e;
    return reply.code(err.status).send({ error: err.code, message: err.message });
  };

  app.get("/console/inventory", async (_req, reply) => { reply.header("cache-control", "no-store"); return svc.status(); });

  app.post("/console/inventory/seed", async (req, reply) => {
    const key = keyOf(req, reply); if (!key) return reply;
    const b = z.object({ counts: z.object({ GDA: bottles, OLM: bottles, IDE: bottles }).strict(), reason }).strip().safeParse(req.body);
    if (!b.success) return bad(reply, b.error);
    try { await svc.seed(b.data.counts, actor(req), b.data.reason); return { ok: true }; } catch (e) { return fail(reply, e); }
  });

  app.post("/console/inventory/adjust", async (req, reply) => {
    const key = keyOf(req, reply); if (!key) return reply;
    const b = z.object({ fragrance: frag, mode: z.enum(["set", "add", "remove"]), bottles, reason }).strip().safeParse(req.body);
    if (!b.success) return bad(reply, b.error);
    try { return await svc.adjust(b.data, actor(req), key); } catch (e) { return fail(reply, e); }
  });

  app.post("/console/inventory/quarantine", async (req, reply) => {
    const key = keyOf(req, reply); if (!key) return reply;
    const b = z.object({ fragrance: frag, action: z.enum(["accept", "discard"]), bottles: bottles.min(1), reason }).strip().safeParse(req.body);
    if (!b.success) return bad(reply, b.error);
    try { return await svc.resolveQuarantine(b.data, actor(req), key); } catch (e) { return fail(reply, e); }
  });

  app.post("/console/inventory/rules", async (req, reply) => {
    const key = keyOf(req, reply); if (!key) return reply;
    const b = z.object({ version: z.number().int().min(1), rules: z.unknown() }).strip().safeParse(req.body);
    if (!b.success) return bad(reply, b.error);
    try { return { version: await svc.setRules(b.data.rules, b.data.version, actor(req)) }; } catch (e) { return fail(reply, e); }
  });

  app.post("/console/inventory/run", async (req, reply) => {
    const key = keyOf(req, reply); if (!key) return reply;
    await svc.runNow(); return { ok: true };
  });
}
