-- THE ATHOOR PRIVILEGE V4.0 · owner decision D-5 · run ONCE at the V4 switch, after GO.
-- Freezes every still-valid legacy point lot so it never expires. Already-expired
-- points are not reinstated. The original expiry of each frozen lot is recorded in
-- v4_legacy_expiry_freeze, so the change is auditable and reversible:
--   UPDATE point_lots p SET expires_at = f.original_expires_at
--     FROM v4_legacy_expiry_freeze f WHERE f.lot_id = p.id;
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TEMP TABLE before_fp ON COMMIT DROP AS
  SELECT count(*) AS lots, COALESCE(sum(remaining_points),0) AS remaining FROM point_lots;
INSERT INTO v4_legacy_expiry_freeze (lot_id, original_expires_at)
  SELECT id, expires_at FROM point_lots
   WHERE rule_version IS NULL AND remaining_points > 0 AND expires_at IS NOT NULL AND expires_at > now()
  ON CONFLICT (lot_id) DO NOTHING;
UPDATE point_lots p SET expires_at = NULL
  FROM v4_legacy_expiry_freeze f
 WHERE f.lot_id = p.id AND p.expires_at IS NOT NULL;
-- Verify: no point moved, and no valid legacy lot is left with an expiry.
DO $$
DECLARE b record; a record; left_over int;
BEGIN
  SELECT * INTO b FROM before_fp;
  SELECT count(*) AS lots, COALESCE(sum(remaining_points),0) AS remaining INTO a FROM point_lots;
  SELECT count(*) INTO left_over FROM point_lots
   WHERE rule_version IS NULL AND remaining_points > 0 AND expires_at IS NOT NULL AND expires_at > now();
  IF a.lots <> b.lots OR a.remaining <> b.remaining OR left_over <> 0 THEN
    RAISE EXCEPTION 'freeze verification failed (lots %→%, remaining %→%, left %)', b.lots, a.lots, b.remaining, a.remaining, left_over;
  END IF;
  RAISE NOTICE 'frozen legacy lots: %', (SELECT count(*) FROM v4_legacy_expiry_freeze);
END $$;
COMMIT;
