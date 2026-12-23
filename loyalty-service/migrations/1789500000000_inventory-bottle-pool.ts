/**
 * Shared bottle pool (inventory): the authoritative physical bottle count per
 * fragrance, its append-only ledger, and the bookkeeping that makes rebalancing
 * safe to interrupt (lease, write intents, restock claims). Additive only; nothing
 * existing is changed. Literal SQL only.
 */
import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";
export const shorthands: ColumnDefinitions | undefined = undefined;

const TABLES = [
  "inventory_pool_state", "inventory_fragrance", "inventory_option_baseline", "inventory_ledger",
  "inventory_restock_claim", "inventory_write_intent", "inventory_demand", "inventory_run", "inventory_alert",
];

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE inventory_pool_state (
      id               SMALLINT PRIMARY KEY CHECK (id = 1),
      seeded           BOOLEAN NOT NULL DEFAULT false,
      rules            JSONB,
      rules_version    INTEGER NOT NULL DEFAULT 1,
      rules_updated_by TEXT,
      requested_at     TIMESTAMPTZ,
      lease_holder     TEXT,
      lease_expires_at TIMESTAMPTZ,
      updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    INSERT INTO inventory_pool_state (id) VALUES (1);

    CREATE TABLE inventory_fragrance (
      fragrance           TEXT PRIMARY KEY CHECK (fragrance IN ('GDA', 'OLM', 'IDE')),
      physical_bottles    INTEGER NOT NULL DEFAULT 0 CHECK (physical_bottles >= 0),
      quarantined_bottles INTEGER NOT NULL DEFAULT 0 CHECK (quarantined_bottles >= 0),
      updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    INSERT INTO inventory_fragrance (fragrance) VALUES ('GDA'), ('OLM'), ('IDE');

    CREATE TABLE inventory_option_baseline (
      option_key TEXT PRIMARY KEY CHECK (char_length(option_key) BETWEEN 1 AND 20),
      on_hand    INTEGER NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE inventory_ledger (
      id               BIGSERIAL PRIMARY KEY,
      fragrance        TEXT NOT NULL REFERENCES inventory_fragrance (fragrance),
      kind             TEXT NOT NULL CHECK (kind IN ('seed', 'stock_take', 'manual_adjustment', 'shopify_decrease', 'return_restock', 'quarantine_add', 'quarantine_accept', 'quarantine_discard')),
      physical_delta   INTEGER NOT NULL,
      quarantine_delta INTEGER NOT NULL DEFAULT 0,
      physical_after   INTEGER NOT NULL CHECK (physical_after >= 0),
      quarantine_after INTEGER NOT NULL CHECK (quarantine_after >= 0),
      source_key       TEXT CHECK (source_key IS NULL OR char_length(source_key) BETWEEN 1 AND 200),
      actor            TEXT NOT NULL CHECK (char_length(actor) BETWEEN 1 AND 200),
      run_id           UUID,
      detail           JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX inventory_ledger_source_once ON inventory_ledger (source_key, fragrance) WHERE source_key IS NOT NULL;
    CREATE INDEX inventory_ledger_recent ON inventory_ledger (created_at DESC);
    -- Append-only: the ledger is the audit trail of the physical count.
    CREATE FUNCTION inventory_ledger_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
    BEGIN RAISE EXCEPTION 'inventory_ledger is append-only'; END $fn$;
    CREATE TRIGGER inventory_ledger_no_update BEFORE UPDATE OR DELETE ON inventory_ledger FOR EACH ROW EXECUTE FUNCTION inventory_ledger_append_only();
    REVOKE ALL ON FUNCTION inventory_ledger_append_only() FROM PUBLIC;

    CREATE TABLE inventory_restock_claim (
      source_key  TEXT NOT NULL CHECK (char_length(source_key) BETWEEN 1 AND 200),
      fragrance   TEXT NOT NULL REFERENCES inventory_fragrance (fragrance),
      bottles     INTEGER NOT NULL CHECK (bottles > 0),
      remaining   INTEGER NOT NULL CHECK (remaining >= 0),
      status      TEXT NOT NULL CHECK (status IN ('awaiting', 'matched', 'expired')),
      received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      resolved_at TIMESTAMPTZ,
      PRIMARY KEY (source_key, fragrance)
    );
    CREATE INDEX inventory_restock_claim_awaiting ON inventory_restock_claim (received_at) WHERE status = 'awaiting';

    CREATE TABLE inventory_write_intent (
      id                UUID PRIMARY KEY,
      run_id            UUID NOT NULL,
      option_key        TEXT NOT NULL,
      inventory_item_id TEXT NOT NULL,
      phase             TEXT NOT NULL CHECK (phase IN ('shrink', 'grow')),
      from_available    INTEGER NOT NULL,
      to_available      INTEGER NOT NULL CHECK (to_available >= 0),
      status            TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'not_applied', 'assumed_applied', 'assumed_not_applied')),
      created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      resolved_at       TIMESTAMPTZ
    );
    CREATE INDEX inventory_write_intent_pending ON inventory_write_intent (created_at) WHERE status = 'pending';

    CREATE TABLE inventory_demand (
      source_key  TEXT PRIMARY KEY CHECK (char_length(source_key) BETWEEN 1 AND 200),
      option_key  TEXT NOT NULL,
      units       INTEGER NOT NULL CHECK (units > 0),
      occurred_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX inventory_demand_recent ON inventory_demand (occurred_at);

    CREATE TABLE inventory_run (
      id          UUID PRIMARY KEY,
      trigger     TEXT NOT NULL,
      outcome     TEXT NOT NULL,
      started_at  TIMESTAMPTZ NOT NULL,
      finished_at TIMESTAMPTZ NOT NULL,
      detail      JSONB NOT NULL DEFAULT '{}'::jsonb
    );
    CREATE INDEX inventory_run_recent ON inventory_run (finished_at DESC);

    CREATE TABLE inventory_alert (
      key           TEXT PRIMARY KEY CHECK (char_length(key) BETWEEN 1 AND 120),
      level         TEXT NOT NULL CHECK (level IN ('warning', 'critical')),
      message       TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 500),
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    DO $$
    DECLARE t TEXT; api_role TEXT;
    BEGIN
      FOREACH t IN ARRAY ARRAY['${TABLES.join("','")}']
      LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', t);
        FOR api_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
        LOOP
          EXECUTE format('REVOKE ALL ON %I FROM %I', t, api_role);
        END LOOP;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'athoor_backup') THEN
          EXECUTE format('GRANT SELECT ON %I TO athoor_backup', t);
          EXECUTE format('CREATE POLICY athoor_backup_select ON %I FOR SELECT TO athoor_backup USING (true)', t);
        END IF;
      END LOOP;
    END $$;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP TABLE IF EXISTS ${[...TABLES].reverse().join(", ")};
    DROP FUNCTION IF EXISTS inventory_ledger_append_only();
  `);
}
