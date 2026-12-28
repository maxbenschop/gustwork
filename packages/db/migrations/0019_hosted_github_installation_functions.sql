-- Hosted: one public GitHub App, installations mapped to organizations (HALL-50, docs/hosted.md section 2).
--
-- github_installations spans organizations (an unclaimed installation belongs to nobody yet), so
-- gustwork_app gets no rights on it and row-level security with no policy denies it anyway. It is
-- read and written only through the functions below. Those a webhook calls take an installation
-- id and act on GitHub's signed word; those a person's request calls act on the connection's own
-- organization (gustwork.organization_id), never one the caller names, and never say which other
-- organization holds an installation.
REVOKE ALL ON github_installations FROM PUBLIC;
--> statement-breakpoint
DO $gustwork$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gustwork_app') THEN
    REVOKE ALL ON github_installations FROM gustwork_app;
  END IF;
END $gustwork$;
--> statement-breakpoint
ALTER TABLE github_installations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Pauses (or, with pause = false, resumes) an organization's workspaces on repositories of one
-- GitHub account. Internal: not granted to gustwork_app.
CREATE OR REPLACE FUNCTION gustwork_github_pause_account(org uuid, acct text, pause boolean) RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
    UPDATE workspaces SET github_paused_at = CASE WHEN pause THEN now() ELSE NULL END
     WHERE organization_id = org
       AND lower(split_part(repo, '/', 1)) = lower(acct)
       AND (github_paused_at IS NULL) = pause
  $$;
--> statement-breakpoint
-- installation.created (and any later event naming it): records the installation, unclaimed when
-- new. The account's login may be renamed; the account itself never changes, and neither does
-- who holds the installation. The sender is recorded only.
CREATE OR REPLACE FUNCTION gustwork_github_installation_seen(inst bigint, acct_id bigint, acct text, acct_type text, sender_id bigint, sender_login text, suspended timestamptz)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
BEGIN
  IF inst IS NULL OR inst <= 0 OR acct_id IS NULL OR acct_id <= 0 OR coalesce(acct, '') = '' OR acct_type NOT IN ('User', 'Organization') THEN
    RAISE EXCEPTION 'gustwork_github_installation_seen: invalid installation' USING ERRCODE = '22023';
  END IF;
  INSERT INTO github_installations (installation_id, account_id, account, account_type, sender_id, sender_login, suspended_at)
    VALUES (inst, acct_id, left(acct, 100), acct_type, sender_id, left(sender_login, 100), suspended)
  ON CONFLICT (installation_id) DO UPDATE
    SET account = CASE WHEN github_installations.account_id = excluded.account_id THEN excluded.account ELSE github_installations.account END;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION gustwork_github_installation_suspended(inst bigint, at timestamptz) RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$ UPDATE github_installations SET suspended_at = at WHERE installation_id = inst $$;
--> statement-breakpoint
-- installation.deleted: forgets the installation and pauses the workspaces that used it.
CREATE OR REPLACE FUNCTION gustwork_github_installation_removed(inst bigint) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
DECLARE r github_installations;
BEGIN
  DELETE FROM github_installations WHERE installation_id = inst RETURNING * INTO r;
  IF r.organization_id IS NOT NULL THEN
    PERFORM gustwork_github_pause_account(r.organization_id, r.account, true);
  END IF;
END $$;
--> statement-breakpoint
-- Webhook routing: the organization holding an installation, or null when it is unknown,
-- unclaimed or suspended (the event is then dropped).
CREATE OR REPLACE FUNCTION gustwork_github_route(inst bigint) RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
    SELECT organization_id FROM github_installations
     WHERE installation_id = inst AND organization_id IS NOT NULL AND suspended_at IS NULL
  $$;
--> statement-breakpoint
-- The claim page: one installation's account, and whether it is unclaimed, the scoped
-- organization's own, or held by another organization (never which one).
CREATE OR REPLACE FUNCTION gustwork_github_installation_for_claim(inst bigint)
  RETURNS TABLE (account_id bigint, account text, account_type text, holder text, suspended boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
    SELECT i.account_id, i.account, i.account_type,
           CASE WHEN i.organization_id IS NULL THEN 'unclaimed'
                WHEN i.organization_id = gustwork_current_organization() THEN 'mine'
                ELSE 'other' END,
           i.suspended_at IS NOT NULL
      FROM github_installations i
     WHERE i.installation_id = inst AND gustwork_current_organization() IS NOT NULL
  $$;
--> statement-breakpoint
-- Claims an installation for the scoped organization. The web app calls it only after proving,
-- with the claimer's own GitHub user token, that they administer the account `acct_id`; the
-- account is passed back so a claim can't land on an installation that changed in between.
-- Returns
--   'claimed'  the scoped organization holds it now;
--   'already'  it held it already;
--   'taken'    another organization holds it (no silent takeover);
--   'unknown'  no such installation (its webhook hasn't arrived) or it is on another account.
CREATE OR REPLACE FUNCTION gustwork_github_claim(inst bigint, acct_id bigint, gh_user_id bigint, gh_login text, by_user uuid) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
DECLARE
  org uuid := gustwork_current_organization();
  r github_installations;
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'gustwork_github_claim: no organization in scope' USING ERRCODE = '42501';
  END IF;
  IF gh_user_id IS NULL OR gh_user_id <= 0 OR coalesce(gh_login, '') = '' THEN
    RAISE EXCEPTION 'gustwork_github_claim: invalid GitHub account' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO r FROM github_installations WHERE installation_id = inst FOR UPDATE;
  IF NOT FOUND OR r.account_id <> acct_id THEN
    RETURN 'unknown';
  END IF;
  IF r.organization_id = org THEN
    RETURN 'already';
  END IF;
  IF r.organization_id IS NOT NULL THEN
    RETURN 'taken';
  END IF;
  UPDATE github_installations
     SET organization_id = org, claimed_by_github_id = gh_user_id, claimed_by_github_login = left(gh_login, 100),
         claimed_by = (SELECT u.id FROM users u WHERE u.id = by_user AND u.organization_id = org), claimed_at = now()
   WHERE installation_id = inst;
  PERFORM gustwork_github_pause_account(org, r.account, false);
  RETURN 'claimed';
END $$;
--> statement-breakpoint
-- The scoped organization lets go of one of its own installations; its workspaces there pause.
CREATE OR REPLACE FUNCTION gustwork_github_release(inst bigint) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
DECLARE
  org uuid := gustwork_current_organization();
  acct text;
BEGIN
  IF org IS NULL THEN
    RETURN false;
  END IF;
  UPDATE github_installations
     SET organization_id = NULL, claimed_by_github_id = NULL, claimed_by_github_login = NULL, claimed_by = NULL, claimed_at = NULL
   WHERE installation_id = inst AND organization_id = org
  RETURNING account INTO acct;
  IF acct IS NULL THEN
    RETURN false;
  END IF;
  PERFORM gustwork_github_pause_account(org, acct, true);
  RETURN true;
END $$;
--> statement-breakpoint
-- The scoped organization's own installations: the only ones its runs may mint tokens from.
CREATE OR REPLACE FUNCTION gustwork_github_installations()
  RETURNS TABLE (installation_id bigint, account text, account_type text, suspended_at timestamptz, claimed_at timestamptz, claimed_by_github_login text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
    SELECT i.installation_id, i.account, i.account_type, i.suspended_at, i.claimed_at, i.claimed_by_github_login
      FROM github_installations i
     WHERE i.organization_id = gustwork_current_organization() AND gustwork_current_organization() IS NOT NULL
     ORDER BY i.account
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_github_pause_account(uuid, text, boolean) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_github_installation_seen(bigint, bigint, text, text, bigint, text, timestamptz) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_github_installation_suspended(bigint, timestamptz) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_github_installation_removed(bigint) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_github_route(bigint) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_github_installation_for_claim(bigint) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_github_claim(bigint, bigint, bigint, text, uuid) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_github_release(bigint) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_github_installations() FROM PUBLIC;
--> statement-breakpoint
DO $gustwork$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gustwork_app') THEN
    GRANT EXECUTE ON FUNCTION gustwork_github_installation_seen(bigint, bigint, text, text, bigint, text, timestamptz) TO gustwork_app;
    GRANT EXECUTE ON FUNCTION gustwork_github_installation_suspended(bigint, timestamptz) TO gustwork_app;
    GRANT EXECUTE ON FUNCTION gustwork_github_installation_removed(bigint) TO gustwork_app;
    GRANT EXECUTE ON FUNCTION gustwork_github_route(bigint) TO gustwork_app;
    GRANT EXECUTE ON FUNCTION gustwork_github_installation_for_claim(bigint) TO gustwork_app;
    GRANT EXECUTE ON FUNCTION gustwork_github_claim(bigint, bigint, bigint, text, uuid) TO gustwork_app;
    GRANT EXECUTE ON FUNCTION gustwork_github_release(bigint) TO gustwork_app;
    GRANT EXECUTE ON FUNCTION gustwork_github_installations() TO gustwork_app;
  END IF;
END $gustwork$;
