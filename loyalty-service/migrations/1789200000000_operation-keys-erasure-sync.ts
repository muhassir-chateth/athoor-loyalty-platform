/**
 * Stage A (production readiness):
 *  1. staff_operation_keys — durable idempotency for staff financial operations. A key is reserved in the SAME
 *     transaction as the ledger entry, so a commit holds both or neither (crash/redeploy/retry/multi-instance safe).
 *  2. customer_erasure_requests — statuses `pending_shopify` and `failed`, Shopify id, detail, requester, updated_at.
 *  3. A trigger that stops erased personal data being written back by any later synchronisation.
 * Additive; written as literal SQL (no interpolation).
 */
import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";
export const shorthands: ColumnDefinitions | undefined = undefined;
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE staff_operation_keys (
      key                 TEXT PRIMARY KEY CHECK (char_length(key) BETWEEN 8 AND 128),
      operation           TEXT NOT NULL CHECK (operation IN ('adjustment', 'manual_credit')),
      staff_ref           TEXT NOT NULL,
      customer_id         UUID NOT NULL,
      fingerprint         TEXT NOT NULL,
      confirmed_duplicate BOOLEAN NOT NULL DEFAULT false,
      ledger_entry_id     UUID,
      created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX staff_operation_keys_duplicate_idx ON staff_operation_keys (customer_id, fingerprint, created_at DESC);
    ALTER TABLE staff_operation_keys ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON staff_operation_keys FROM PUBLIC;
    DO $$
    DECLARE api_role TEXT;
    BEGIN
      FOR api_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
      LOOP
        EXECUTE format('REVOKE ALL ON staff_operation_keys FROM %I', api_role);
      END LOOP;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'athoor_backup') THEN
        EXECUTE 'GRANT SELECT ON staff_operation_keys TO athoor_backup';
        EXECUTE 'CREATE POLICY athoor_backup_select ON staff_operation_keys FOR SELECT TO athoor_backup USING (true)';
      END IF;
    END $$;
  `);
  pgm.sql(`
    DO $$ DECLARE c TEXT; BEGIN
      FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'customer_erasure_requests'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%status%'
      LOOP EXECUTE format('ALTER TABLE customer_erasure_requests DROP CONSTRAINT %I', c); END LOOP;
    END $$;
    ALTER TABLE customer_erasure_requests
      ADD CONSTRAINT customer_erasure_requests_status_check CHECK (status IN ('received', 'in_progress', 'pending_shopify', 'completed', 'failed', 'rejected')),
      ADD COLUMN shopify_customer_id BIGINT,
      ADD COLUMN detail JSONB,
      ADD COLUMN requested_by TEXT,
      ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      ALTER COLUMN customer_id DROP NOT NULL;
    CREATE INDEX customer_erasure_requests_shopify_idx ON customer_erasure_requests (shopify_customer_id) WHERE shopify_customer_id IS NOT NULL;
  `);
  pgm.sql(`
    CREATE FUNCTION athoor_block_erased_pii() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
    BEGIN
      IF NEW.email IS NOT NULL AND EXISTS (
        SELECT 1 FROM customer_erasure_requests r
         WHERE r.status = 'completed'
           AND (r.customer_id = NEW.id OR (r.shopify_customer_id IS NOT NULL AND r.shopify_customer_id = NEW.shopify_customer_id))) THEN
        NEW.email := NULL;
      END IF;
      RETURN NEW;
    END $fn$;
    REVOKE ALL ON FUNCTION athoor_block_erased_pii() FROM PUBLIC;
    CREATE TRIGGER customers_block_erased_pii BEFORE INSERT OR UPDATE OF email ON customers FOR EACH ROW EXECUTE FUNCTION athoor_block_erased_pii();
  `);
}
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DO $$ DECLARE n INTEGER; BEGIN
      SELECT COUNT(*) INTO n FROM customer_erasure_requests WHERE status IN ('pending_shopify', 'failed') OR customer_id IS NULL;
      IF n > 0 THEN RAISE EXCEPTION 'Cannot roll back: % erasure request(s) use the new statuses or have no loyalty customer.', n; END IF;
    END $$;
    DROP TRIGGER IF EXISTS customers_block_erased_pii ON customers;
    DROP FUNCTION IF EXISTS athoor_block_erased_pii();
    DROP INDEX IF EXISTS customer_erasure_requests_shopify_idx;
    ALTER TABLE customer_erasure_requests DROP CONSTRAINT IF EXISTS customer_erasure_requests_status_check;
    ALTER TABLE customer_erasure_requests
      DROP COLUMN shopify_customer_id, DROP COLUMN detail, DROP COLUMN requested_by, DROP COLUMN updated_at,
      ALTER COLUMN customer_id SET NOT NULL,
      ADD CONSTRAINT customer_erasure_requests_status_check CHECK (status IN ('received', 'in_progress', 'completed', 'rejected'));
    DROP TABLE staff_operation_keys;
  `);
}
