-- After adoption, run as the restricted staging audit retainer.
-- One run deletes at most 500 expired events and returns only a count.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

DO $$
BEGIN
  IF current_user <> 'athoor_privacy_audit_retainer' THEN
    RAISE EXCEPTION 'Audit retention requires the restricted retainer role';
  END IF;
  IF NOT pg_try_advisory_xact_lock(192042107079) THEN
    RAISE EXCEPTION 'Staging audit retention is already running';
  END IF;
END $$;

WITH expired AS (
  SELECT event_id
  FROM staging_privacy.access_events
  WHERE accessed_at < now() - interval '90 days'
  ORDER BY accessed_at, event_id
  LIMIT 500
), removed AS (
  DELETE FROM staging_privacy.access_events
  USING expired
  WHERE access_events.event_id = expired.event_id
  RETURNING access_events.event_id
)
SELECT count(*) AS deleted_expired_audit_events FROM removed;

COMMIT;
