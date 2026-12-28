-- Hosted sign-up (HALL-49, docs/hosted.md section 2).
--
-- Whether a slug is free: no organization has the same skeleton (the slug with look-alike
-- characters folded, computed by slugSkeleton in @gustwork/auth), and no organization deleted in
-- the last 365 days had it (SLUG_HOLD_DAYS). SECURITY DEFINER: a scoped connection sees only its
-- own organization, and sign-up has none. Returns a yes or no, never a row.
CREATE OR REPLACE FUNCTION gustwork_slug_available(skeleton text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
    SELECT NOT EXISTS (SELECT 1 FROM organizations o WHERE o.slug_skeleton = $1 OR o.slug = $1)
       AND NOT EXISTS (SELECT 1 FROM retired_slugs r WHERE (r.skeleton = $1 OR r.slug = $1) AND r.retired_at > now() - interval '365 days')
  $$;
--> statement-breakpoint
-- Sign-up: creates a hosted organization with its slug and region, or raises unique_violation
-- when the slug (or a look-alike, or a recently deleted one) is taken.
CREATE OR REPLACE FUNCTION gustwork_sign_up(org_name text, org_slug text, org_skeleton text, org_region text) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
DECLARE made uuid;
BEGIN
  IF org_slug IS NULL OR org_slug !~ '^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$' OR org_skeleton IS NULL OR org_skeleton = '' THEN
    RAISE EXCEPTION 'gustwork_sign_up: invalid slug' USING ERRCODE = '22023';
  END IF;
  IF NOT gustwork_slug_available(org_skeleton) OR NOT gustwork_slug_available(org_slug) THEN
    RAISE EXCEPTION 'gustwork_sign_up: slug taken' USING ERRCODE = '23505';
  END IF;
  INSERT INTO organizations (name, slug, slug_skeleton, region) VALUES (org_name, org_slug, org_skeleton, org_region) RETURNING id INTO made;
  RETURN made;
END $$;
--> statement-breakpoint
-- Deleting an organization holds its slug (see gustwork_slug_available).
CREATE OR REPLACE FUNCTION gustwork_retire_slug() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF OLD.slug IS NOT NULL THEN
    INSERT INTO retired_slugs (slug, skeleton, retired_at) VALUES (OLD.slug, coalesce(OLD.slug_skeleton, OLD.slug), now())
      ON CONFLICT (slug) DO UPDATE SET skeleton = excluded.skeleton, retired_at = excluded.retired_at;
  END IF;
  RETURN OLD;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS organizations_retire_slug ON organizations;
--> statement-breakpoint
CREATE TRIGGER organizations_retire_slug AFTER DELETE ON organizations FOR EACH ROW EXECUTE FUNCTION gustwork_retire_slug();
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_slug_available(text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_sign_up(text, text, text, text) FROM PUBLIC;
--> statement-breakpoint
DO $gustwork$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gustwork_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON signup_requests, retired_slugs TO gustwork_app;
    GRANT EXECUTE ON FUNCTION gustwork_slug_available(text) TO gustwork_app;
    GRANT EXECUTE ON FUNCTION gustwork_sign_up(text, text, text, text) TO gustwork_app;
  END IF;
END $gustwork$;
