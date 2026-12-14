import type { MigrationBuilder } from "node-pg-migrate";

/**
 * THE ATHOOR PRIVILEGE V4.0 (GB-privilege-4.0) — additive schema only.
 *
 * - `point_lots.rule_version`: NULL = legacy programme lot (unchanged meaning);
 *   'GB-privilege-4.0' = a V4 lot. Legacy rewards spend legacy lots only and V4
 *   rewards spend V4 lots only while the V4 rule version is active, so the same
 *   point can never be spent twice under two catalogues.
 * - `v4_orders`: one row per paid order processed under V4. Holds the earning
 *   inputs, the CURRENT cumulative earning target (refund-adjusted) and its
 *   maturity state. Points become spendable only when the order has a verified
 *   delivery and the 30-day return window after delivery has passed (V4 §10).
 * - `v4_referral_reviews`: one decision per referred friend (V4 §8).
 *
 * - `v4_legacy_expiry_freeze`: the original expiry of every legacy lot frozen at
 *   the V4 switch (D-5), recorded by scripts/v4/freeze-legacy-expiry.sql so the
 *   freeze is auditable and reversible.
 * - `v4_orders.delivery_source`: 'shopify' (carrier/Shopify delivery event) or
 *   'manual' (authorised admin confirmation, D-10), with who confirmed it.
 *
 * Existing rows are not touched. No balance, lot or ledger value changes.
 * RLS is enabled with no API access (same pattern as every recent table), and the
 * least-privilege backup role, when present, gets the SELECT policy it needs so
 * scheduled backups keep covering every table.
 */
export const shorthands = undefined;

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    ALTER TABLE point_lots ADD COLUMN IF NOT EXISTS rule_version TEXT;

    CREATE TABLE v4_orders (
      shopify_order_id     BIGINT PRIMARY KEY,
      customer_id          UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      tier                 TEXT NOT NULL,
      basket               JSONB NOT NULL,
      original_paid        JSONB NOT NULL,
      reward_pence         INTEGER NOT NULL DEFAULT 0 CHECK (reward_pence >= 0),
      reward_redemption_id UUID REFERENCES redemptions(id),
      net_pence            INTEGER NOT NULL CHECK (net_pence >= 0),
      first_order          BOOLEAN NOT NULL,
      target_points        INTEGER NOT NULL CHECK (target_points >= 0),
      restore_target       INTEGER NOT NULL DEFAULT 0 CHECK (restore_target >= 0),
      credited_points      INTEGER NOT NULL DEFAULT 0 CHECK (credited_points >= 0),
      restored_points      INTEGER NOT NULL DEFAULT 0 CHECK (restored_points >= 0),
      unrecovered_points   INTEGER NOT NULL DEFAULT 0 CHECK (unrecovered_points >= 0),
      allocations          JSONB,
      status               TEXT NOT NULL DEFAULT 'pending'
                           CHECK (status IN ('pending', 'matured', 'void')),
      paid_at              TIMESTAMPTZ NOT NULL,
      delivered_at         TIMESTAMPTZ,
      matures_at           TIMESTAMPTZ,
      returned_or_disputed BOOLEAN NOT NULL DEFAULT false,
      delivery_source      TEXT CHECK (delivery_source IN ('shopify', 'manual')),
      delivery_confirmed_by TEXT,
      created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX v4_orders_customer_idx ON v4_orders (customer_id);
    CREATE INDEX v4_orders_pending_idx ON v4_orders (paid_at) WHERE status = 'pending';

    CREATE TABLE v4_referral_reviews (
      referred_customer_id UUID PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
      referrer_id          UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      shopify_order_id     BIGINT NOT NULL,
      decision             TEXT NOT NULL
                           CHECK (decision IN ('credited', 'manual_review', 'ineligible')),
      points               INTEGER NOT NULL DEFAULT 0 CHECK (points >= 0),
      decided_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
      CHECK (referrer_id <> referred_customer_id)
    );
    CREATE INDEX v4_referral_reviews_referrer_idx ON v4_referral_reviews (referrer_id, decided_at);

    CREATE TABLE v4_legacy_expiry_freeze (
      lot_id              UUID PRIMARY KEY REFERENCES point_lots(id) ON DELETE CASCADE,
      original_expires_at TIMESTAMPTZ NOT NULL,
      frozen_at           TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    ALTER TABLE v4_orders ENABLE ROW LEVEL SECURITY;
    ALTER TABLE v4_referral_reviews ENABLE ROW LEVEL SECURITY;
    ALTER TABLE v4_legacy_expiry_freeze ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON v4_orders, v4_referral_reviews, v4_legacy_expiry_freeze FROM PUBLIC;
    DO $$
    DECLARE api_role TEXT;
    BEGIN
      FOR api_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
      LOOP
        EXECUTE format('REVOKE ALL ON v4_orders, v4_referral_reviews, v4_legacy_expiry_freeze FROM %I', api_role);
      END LOOP;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'athoor_backup') THEN
        EXECUTE 'GRANT SELECT ON v4_orders, v4_referral_reviews, v4_legacy_expiry_freeze TO athoor_backup';
        EXECUTE 'CREATE POLICY athoor_backup_select ON v4_orders FOR SELECT TO athoor_backup USING (true)';
        EXECUTE 'CREATE POLICY athoor_backup_select ON v4_referral_reviews FOR SELECT TO athoor_backup USING (true)';
        EXECUTE 'CREATE POLICY athoor_backup_select ON v4_legacy_expiry_freeze FOR SELECT TO athoor_backup USING (true)';
      END IF;
    END $$;
  `);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM v4_orders) OR EXISTS (SELECT 1 FROM v4_referral_reviews)
         OR EXISTS (SELECT 1 FROM point_lots WHERE rule_version IS NOT NULL)
         OR EXISTS (SELECT 1 FROM v4_legacy_expiry_freeze) THEN
        RAISE EXCEPTION 'Cannot remove recorded V4 privilege data';
      END IF;
    END $$;
    DROP TABLE v4_legacy_expiry_freeze;
    DROP TABLE v4_referral_reviews;
    DROP TABLE v4_orders;
    ALTER TABLE point_lots DROP COLUMN rule_version;
  `);
}
