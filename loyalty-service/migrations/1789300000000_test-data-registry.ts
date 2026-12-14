/**
 * Stage C: test-data registry. Evidence-based classification of synthetic records (Shopify tags, Shopify test flag,
 * fixture provenance, orphan ids) — never email alone. `synthetic` rows are excluded from operational figures via
 * athoor_is_test_customer(); `protected_pending_owner` rows are explicitly never excluded or cleaned.
 * Nothing is deleted by this migration. Literal SQL only.
 */
import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";
export const shorthands: ColumnDefinitions | undefined = undefined;
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE test_data_registry (
      entity_type     TEXT NOT NULL CHECK (entity_type IN ('loyalty_customer', 'shopify_customer', 'shopify_order', 'staff_member', 'shopify_discount')),
      entity_ref      TEXT NOT NULL CHECK (char_length(entity_ref) BETWEEN 1 AND 120),
      classification  TEXT NOT NULL CHECK (classification IN ('synthetic', 'protected_pending_owner')),
      reason          TEXT NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 300),
      evidence        JSONB NOT NULL DEFAULT '{}'::jsonb,
      classified_by   TEXT NOT NULL,
      classified_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (entity_type, entity_ref)
    );
    ALTER TABLE test_data_registry ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON test_data_registry FROM PUBLIC;
    DO $$
    DECLARE api_role TEXT;
    BEGIN
      FOR api_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
      LOOP
        EXECUTE format('REVOKE ALL ON test_data_registry FROM %I', api_role);
      END LOOP;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'athoor_backup') THEN
        EXECUTE 'GRANT SELECT ON test_data_registry TO athoor_backup';
        EXECUTE 'CREATE POLICY athoor_backup_select ON test_data_registry FOR SELECT TO athoor_backup USING (true)';
      END IF;
    END $$;
    CREATE FUNCTION athoor_is_test_customer(customer UUID) RETURNS BOOLEAN LANGUAGE sql STABLE SET search_path = public, pg_temp AS $fn$
      SELECT EXISTS (SELECT 1 FROM test_data_registry r WHERE r.classification = 'synthetic' AND
        ((r.entity_type = 'loyalty_customer' AND r.entity_ref = customer::text) OR
         (r.entity_type = 'shopify_customer' AND r.entity_ref = (SELECT c.shopify_customer_id::text FROM customers c WHERE c.id = customer))))
    $fn$;
    REVOKE ALL ON FUNCTION athoor_is_test_customer(UUID) FROM PUBLIC;
  `);
}
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`DROP FUNCTION IF EXISTS athoor_is_test_customer(UUID); DROP TABLE IF EXISTS test_data_registry;`);
}
