-- Hosted operations (HALL-54, docs/hosted.md section 6): who may change what.
--
-- operator_sessions belongs to the operator console. gustwork_app gets no rights on it (the default
-- privileges from migration 0007 would grant them), and row-level security with no policy denies
-- it anyway. Only the console's system handle reads and writes it.
REVOKE ALL ON operator_sessions FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE operator_sessions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- support_grants: an organization sees its own grants and may end one early (ended_at, ended_by),
-- but only the operator console (the system handle) opens one or changes how long or how much.
DO $gustwork$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gustwork_app') THEN
    REVOKE ALL ON operator_sessions FROM gustwork_app;
    REVOKE INSERT, UPDATE, DELETE ON support_grants FROM gustwork_app;
    GRANT UPDATE (ended_at, ended_by) ON support_grants TO gustwork_app;
  END IF;
END $gustwork$;
--> statement-breakpoint
-- An organization's own people can ask for its deletion, but not undo it (support can, during the
-- grace period), and can't suspend or resume it. Applies to gustwork_app, the role the hosted web
-- app and worker connect as; the console's system handle and the tables' owner are not limited.
CREATE OR REPLACE FUNCTION gustwork_organizations_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- A superuser or BYPASSRLS role (the system handle) counts as a member of every role, so exempt it first.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gustwork_app')
     OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls))
     OR NOT pg_has_role(current_user, 'gustwork_app', 'MEMBER') THEN
    RETURN NEW;
  END IF;
  IF NEW.suspended_at IS DISTINCT FROM OLD.suspended_at OR NEW.suspended_reason IS DISTINCT FROM OLD.suspended_reason THEN
    RAISE EXCEPTION 'only Gustwork support can suspend or resume an organization' USING errcode = 'insufficient_privilege';
  END IF;
  IF OLD.deletion_requested_at IS NOT NULL AND (NEW.deletion_requested_at IS DISTINCT FROM OLD.deletion_requested_at
      OR NEW.deletion_requested_by IS DISTINCT FROM OLD.deletion_requested_by OR NEW.purge_after IS DISTINCT FROM OLD.purge_after) THEN
    RAISE EXCEPTION 'only Gustwork support can change a deletion that was asked for' USING errcode = 'insufficient_privilege';
  END IF;
  IF OLD.deletion_requested_at IS NULL AND NEW.deletion_requested_at IS NOT NULL THEN
    -- The clock and the grace period are the database's, not the caller's (DELETION_GRACE_DAYS in @gustwork/db).
    NEW.deletion_requested_at := now();
    NEW.purge_after := now() + interval '7 days';
  ELSIF NEW.purge_after IS DISTINCT FROM OLD.purge_after THEN
    RAISE EXCEPTION 'purge_after is set only with a deletion request' USING errcode = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER organizations_hosted_guard
  BEFORE UPDATE ON organizations
  FOR EACH ROW EXECUTE FUNCTION gustwork_organizations_guard();
