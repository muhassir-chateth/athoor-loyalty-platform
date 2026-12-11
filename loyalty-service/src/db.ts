import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { Pool, type PoolConfig } from "pg";
import type { AppConfig } from "./config.js";

/**
 * Builds a PostgreSQL connection pool from validated config.
 *
 * TLS: when PGSSL=true the pool requires a verified TLS connection.
 * The Supabase root CA is loaded from the committed cert file
 * (loyalty-service/supabase-stage-root.crt) relative to this file,
 * falling back to NODE_EXTRA_CA_CERTS.
 *
 * IMPORTANT: when ssl.ca is provided we strip the `sslmode` query
 * parameter from the connection string.  Passing both sslmode=verify-full
 * in the URL *and* a custom ssl object causes pg to use its own certificate
 * verification path (derived from the URL) which ignores ssl.ca and fails
 * with SELF_SIGNED_CERT_IN_CHAIN.  With sslmode absent, pg delegates
 * entirely to the ssl object, and rejectUnauthorized:true gives the same
 * security as verify-full.
 *
 * rejectUnauthorized must never be false (Req 11.11).
 *
 * task-1.1 establishes the pool factory only; the ledger schema and queries
 * are added by task 1.2 and later. Callers own the pool lifecycle.
 */

/** Load the Supabase root CA PEM — committed to the repo so it is always present. */
function loadCA(): string | undefined {
  // 1. Repo-relative cert (committed; works without any env var).
  const repoCA = join(dirname(fileURLToPath(import.meta.url)), "..", "supabase-stage-root.crt");
  if (existsSync(repoCA)) return readFileSync(repoCA, "utf8");
  // 2. Operator-supplied path via env var (Render Secret File or similar).
  const envCA = process.env.NODE_EXTRA_CA_CERTS;
  if (envCA && existsSync(envCA)) return readFileSync(envCA, "utf8");
  return undefined;
}

/** Strip sslmode from a connection string URL so the ssl object takes full control. */
function stripSslMode(connStr: string): string {
  try {
    const u = new URL(connStr);
    u.searchParams.delete("sslmode");
    return u.toString();
  } catch {
    return connStr;
  }
}

export function createPool(config: AppConfig): Pool {
  const { database } = config;
  const ca = database.ssl ? loadCA() : undefined;

  let connStr = database.connectionString;
  if (ca && connStr) connStr = stripSslMode(connStr);

  const poolConfig: PoolConfig = connStr
    ? { connectionString: connStr }
    : {
        host: database.host,
        port: database.port,
        user: database.user,
        password: database.password,
        database: database.database,
      };

  if (database.ssl) {
    poolConfig.ssl = ca ? { rejectUnauthorized: true, ca } : true;
  }

  return new Pool(poolConfig);
}
