-- Run separately from application migrations, on verified staging only.
-- Provision the three NOINHERIT, non-privileged roles through the DBA first.
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
  audit_role record;
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY[
    'athoor_privacy_audit_writer',
    'athoor_privacy_audit_reviewer',
    'athoor_privacy_audit_retainer'
  ] LOOP
    SELECT * INTO audit_role FROM pg_roles WHERE rolname = role_name;
    IF NOT FOUND OR audit_role.rolsuper OR audit_role.rolinherit OR
       audit_role.rolcreaterole OR audit_role.rolcreatedb OR audit_role.rolreplication OR
       audit_role.rolbypassrls OR
       audit_role.rolcanlogin <> (role_name = 'athoor_privacy_audit_writer') OR
       EXISTS (SELECT 1 FROM pg_auth_members WHERE member = audit_role.oid) THEN
      RAISE EXCEPTION 'Unsafe or missing staging audit role: %', role_name;
    END IF;
  END LOOP;
END $$;

CREATE SCHEMA staging_privacy;
REVOKE ALL ON SCHEMA staging_privacy FROM PUBLIC;

CREATE TABLE staging_privacy.access_events (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  accessed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor text NOT NULL CHECK (actor ~ '^[0-9a-f]{64}$'),
  authentication text NOT NULL CHECK (authentication IN ('app_proxy', 'customer_account_api')),
  method text NOT NULL CHECK (method IN ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS')),
  route text NOT NULL CHECK (route ~ '^/v1/[A-Za-z0-9_:/.-]+$')
);
CREATE INDEX access_events_retention_idx ON staging_privacy.access_events (accessed_at, event_id);

ALTER TABLE staging_privacy.access_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON staging_privacy.access_events FROM PUBLIC;
REVOKE ALL ON SCHEMA staging_privacy FROM anon, authenticated, service_role;
REVOKE ALL ON staging_privacy.access_events FROM anon, authenticated, service_role;

GRANT USAGE ON SCHEMA staging_privacy TO
  athoor_privacy_audit_writer, athoor_privacy_audit_reviewer, athoor_privacy_audit_retainer;
GRANT INSERT (actor, authentication, method, route) ON staging_privacy.access_events
  TO athoor_privacy_audit_writer;
GRANT SELECT ON staging_privacy.access_events TO athoor_privacy_audit_reviewer;
GRANT SELECT (event_id, accessed_at), DELETE ON staging_privacy.access_events
  TO athoor_privacy_audit_retainer;

CREATE POLICY audit_append ON staging_privacy.access_events FOR INSERT
  TO athoor_privacy_audit_writer WITH CHECK (true);
CREATE POLICY audit_review ON staging_privacy.access_events FOR SELECT
  TO athoor_privacy_audit_reviewer USING (true);
CREATE POLICY audit_retention_visibility ON staging_privacy.access_events FOR SELECT
  TO athoor_privacy_audit_retainer USING (accessed_at < now() - interval '90 days');
CREATE POLICY audit_retention_delete ON staging_privacy.access_events FOR DELETE
  TO athoor_privacy_audit_retainer USING (accessed_at < now() - interval '90 days');

COMMIT;
