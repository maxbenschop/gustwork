-- Hosted trials (HALL-56, docs/hosted.md section 2): a trial needs a proved GitHub account, and one
-- GitHub account starts at most one trial.
--
-- github_trials spans organizations, so gustwork_app gets no rights on it (the default privileges
-- from migration 0007 would grant them) and row-level security with no policy denies it anyway.
-- It is read and written only through the two functions below, which act on the connection's own
-- organization (gustwork.organization_id), never one the caller names.
REVOKE ALL ON github_trials FROM PUBLIC;
--> statement-breakpoint
DO $gustwork$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gustwork_app') THEN
    REVOKE ALL ON github_trials FROM gustwork_app;
  END IF;
END $gustwork$;
--> statement-breakpoint
ALTER TABLE github_trials ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- The scoped organization's trial: which GitHub account started it, and when. No row: none yet.
CREATE OR REPLACE FUNCTION gustwork_trial() RETURNS TABLE (github_login text, started_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
    SELECT t.github_login, t.started_at FROM github_trials t
     WHERE t.organization_id = gustwork_current_organization() AND gustwork_current_organization() IS NOT NULL
  $$;
--> statement-breakpoint
-- Starts the scoped organization's trial with a proved GitHub account. Returns
--   'started'  the trial starts now;
--   'already'  this organization already has a trial (with this or another account): nothing changes;
--   'used'     this GitHub account started another organization's trial, or one since deleted.
-- Never says which organization used the account.
CREATE OR REPLACE FUNCTION gustwork_start_trial(gh_user_id bigint, gh_login text, by_user uuid) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
DECLARE org uuid := gustwork_current_organization();
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'gustwork_start_trial: no organization in scope' USING ERRCODE = '42501';
  END IF;
  IF gh_user_id IS NULL OR gh_user_id <= 0 OR coalesce(gh_login, '') = '' THEN
    RAISE EXCEPTION 'gustwork_start_trial: invalid GitHub account' USING ERRCODE = '22023';
  END IF;
  -- One at a time, so two organizations proving the same account at once can't both start.
  PERFORM pg_advisory_xact_lock(hashtext('gustwork-trial'));
  IF EXISTS (SELECT 1 FROM github_trials WHERE organization_id = org) THEN
    RETURN 'already';
  END IF;
  IF EXISTS (SELECT 1 FROM github_trials WHERE github_user_id = gh_user_id) THEN
    RETURN 'used';
  END IF;
  INSERT INTO github_trials (github_user_id, github_login, organization_id, started_by)
    VALUES (gh_user_id, left(gh_login, 100), org,
            (SELECT u.id FROM users u WHERE u.id = by_user AND u.organization_id = org));
  RETURN 'started';
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_trial() FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_start_trial(bigint, text, uuid) FROM PUBLIC;
--> statement-breakpoint
DO $gustwork$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gustwork_app') THEN
    GRANT EXECUTE ON FUNCTION gustwork_trial() TO gustwork_app;
    GRANT EXECUTE ON FUNCTION gustwork_start_trial(bigint, text, uuid) TO gustwork_app;
  END IF;
END $gustwork$;
