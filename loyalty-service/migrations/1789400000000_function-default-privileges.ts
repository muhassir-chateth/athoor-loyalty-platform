/**
 * Migration: stop FUTURE functions created by the migration role from being executable by the Supabase Data API roles.
 *
 * WHY. Migration 1785950000000 already removed every API-role grant on existing tables, sequences and functions, and the
 * Supabase defaults for tables/sequences created by `postgres` in `public` no longer include anon/authenticated
 * (verified read-only on production athoor-loyalty-production1, 19 Dec 2026). One default was still stock: PostgreSQL's
 * built-in EXECUTE-to-PUBLIC for new functions. PUBLIC includes anon and authenticated, so a function created by a future
 * migration would be callable through the Data API (`/rest/v1/rpc/...`) until someone remembered to revoke it. Nothing in
 * this system uses the Data API, so the correct default is no API access.
 *
 * WHAT IT DOES. Two catalog-only statements, both scoped to objects created by the role that runs migrations:
 *   1. ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC                (global default for this role)
 *   2. ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated   (schema default)
 * The owner keeps EXECUTE (owners always do), and service_role keeps its explicit Supabase default.
 *
 * WHAT IT DOES NOT DO. No row, table, column, existing function or existing grant changes. No RLS change, never FORCE.
 * Objects created by `supabase_admin` (the platform, e.g. the citext extension functions) keep the platform defaults:
 * `postgres` cannot change another role's defaults, and those functions are type helpers with no data access.
 *
 * ROLLBACK. `down` restores PostgreSQL's built-in default (EXECUTE to PUBLIC) for functions created afterwards. Statement 2
 * needs no separate reversal: it removes a schema-level entry that only ever subtracted privileges.
 */
import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";
export const shorthands: ColumnDefinitions | undefined = undefined;
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;`);
  pgm.sql(`ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated;`);
}
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC;`);
}
