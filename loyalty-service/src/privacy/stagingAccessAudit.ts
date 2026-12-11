import { createHmac } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import type { AppConfig } from "../config.js";

const SHOP = "athoor-loyalty-staging.myshopify.com";
const PROJECT = "zgmdosehusllotkpdshw";
const WRITER = "athoor_privacy_audit_writer";

export interface AccessAuditEvent {
  actor: string;
  authentication: "app_proxy" | "customer_account_api";
  method: string;
  route: string;
}

export interface StagingAccessAudit {
  record: (event: AccessAuditEvent) => Promise<void>;
  key: Buffer;
}

function stagingDatabase(connectionString: string): URL {
  let database: URL;
  try {
    database = new URL(connectionString);
  } catch {
    throw new Error("The staging audit writer URL is invalid.");
  }
  const direct = database.hostname === `db.${PROJECT}.supabase.co`;
  const session = database.hostname.endsWith(".pooler.supabase.com") &&
    database.username.endsWith(`.${PROJECT}`);

  if (!(direct || session) ||
      !["postgres:", "postgresql:"].includes(database.protocol) ||
      !["", "5432"].includes(database.port) || database.pathname !== "/postgres" ||
      !database.username || !database.password || database.hash ||
      database.search !== "?sslmode=verify-full") {
    throw new Error("The access audit requires a verified TLS staging database.");
  }
  return database;
}

export function stagingAuditPool(config: AppConfig, connectionString: string): Pool {
  if (config.shopify.shopDomain !== SHOP || config.shopify.storefrontDomain !== SHOP ||
      config.env !== "production" || !config.requireHttps || !config.database.ssl ||
      !config.database.connectionString || config.admin.authSecret || config.shopify.webhookSecret) {
    throw new Error("The access audit requires isolated hosted staging without shared staff or webhook credentials.");
  }
  stagingDatabase(config.database.connectionString);
  const database = stagingDatabase(connectionString);
  const writer = database.hostname === `db.${PROJECT}.supabase.co`
    ? WRITER
    : `${WRITER}.${PROJECT}`;
  if (database.username !== writer) {
    throw new Error("The access audit requires the restricted staging audit writer.");
  }

  return new Pool({ connectionString, max: 2, connectionTimeoutMillis: 2500, statement_timeout: 2500 });
}

export function registerStagingAccessAudit(app: FastifyInstance, { record, key }: StagingAccessAudit): void {
  app.addHook("preHandler", async (req, reply) => {
    if (!req.authCtx) return;

    const actor = createHmac("sha256", key)
      .update("customer:")
      .update(req.authCtx.customerId)
      .digest("hex");
    try {
      const route = req.routeOptions.url;
      if (!route) throw new Error("Missing audit route template.");
      await record({
        actor,
        authentication: req.authCtx.source,
        method: req.method,
        route,
      });
    } catch {
      req.log.error("Required staging access audit unavailable");
      return reply.code(503).send({ error: "service_unavailable" });
    }
  });
}
