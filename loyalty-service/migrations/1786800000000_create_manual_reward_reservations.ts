import type { MigrationBuilder } from "node-pg-migrate";

export const shorthands = undefined;

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    CREATE TABLE manual_reward_reservations (
      draft_id TEXT PRIMARY KEY,
      customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      reward_id TEXT NOT NULL,
      cancellation_tag TEXT UNIQUE,
      points BIGINT NOT NULL CHECK (points > 0),
      value_pence INTEGER NOT NULL CHECK (value_pence >= 500),
      status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'paid', 'cancelled')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      settled_at TIMESTAMPTZ
    );
    CREATE INDEX manual_reward_reservations_customer_idx
      ON manual_reward_reservations (customer_id);
    CREATE TABLE manual_reward_reservation_lots (
      draft_id TEXT NOT NULL REFERENCES manual_reward_reservations(draft_id) ON DELETE CASCADE,
      lot_id UUID NOT NULL REFERENCES point_lots(id) ON DELETE CASCADE,
      points BIGINT NOT NULL CHECK (points > 0),
      PRIMARY KEY (draft_id, lot_id)
    );
    ALTER TABLE manual_reward_reservations ENABLE ROW LEVEL SECURITY;
    ALTER TABLE manual_reward_reservation_lots ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON manual_reward_reservations, manual_reward_reservation_lots FROM PUBLIC;
    DO $$
    DECLARE api_role TEXT;
    BEGIN
      FOR api_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
      LOOP
        EXECUTE format('REVOKE ALL ON manual_reward_reservations, manual_reward_reservation_lots FROM %I', api_role);
      END LOOP;
    END $$;
  `);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM manual_reward_reservations) THEN
        RAISE EXCEPTION 'Cannot remove recorded manual reward reservations';
      END IF;
    END $$;
    DROP TABLE manual_reward_reservation_lots;
    DROP TABLE manual_reward_reservations;
  `);
}
