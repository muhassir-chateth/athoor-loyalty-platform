import type { MigrationBuilder } from "node-pg-migrate";
/**
 * Athoor Management Console (Phase 1) — server-side staff directory.
 *
 * One row per person allowed into the console, keyed by their Supabase Auth
 * user id (the `sub` of the staff project's JWT). The ROLE lives here, on the
 * server — never in the token or the browser. A Supabase user without an
 * ACTIVE row is refused, so the table is the allow-list. Rows are created by
 * the owner only (Phase 1: one owner, inserted manually after the invite).
 *
 * Locked down like every other public table: RLS on, nothing granted to the
 * Supabase API roles (anon/authenticated) — staff tokens cannot read it through
 * the Data API; only this service (database owner connection) reads it. The
 * backup role gets SELECT so backups stay complete.
 */
export const shorthands = undefined;

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    CREATE TABLE staff_members (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      auth_user_id  UUID NOT NULL UNIQUE,
      email         CITEXT NOT NULL UNIQUE,
      display_name  TEXT NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 80),
      role          TEXT NOT NULL CHECK (role IN ('owner', 'manager', 'support')),
      active        BOOLEAN NOT NULL DEFAULT true,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_by    TEXT NOT NULL,
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE staff_members ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON staff_members FROM PUBLIC;
    DO $$
    DECLARE api_role TEXT;
    BEGIN
      FOR api_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
      LOOP
        EXECUTE format('REVOKE ALL ON staff_members FROM %I', api_role);
      END LOOP;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'athoor_backup') THEN
        EXECUTE 'GRANT SELECT ON staff_members TO athoor_backup';
        EXECUTE 'CREATE POLICY athoor_backup_select ON staff_members FOR SELECT TO athoor_backup USING (true)';
      END IF;
    END $$;
  `);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(`DROP TABLE staff_members;`);
}
