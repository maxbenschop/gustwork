-- Hosted limits, fair queueing and metering (HALL-52, docs/hosted.md section 4).
--
-- Rights: the operator's catalogue (billing_plans), each organization's plan and overrides
-- (organization_plans) and the record of what went to the billing provider (billing_reports) are
-- read-only for gustwork_app; the operator and the worker's daily job write them with the system
-- role. usage_events may be read and appended to, never changed.
DO $gustwork$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gustwork_app') THEN
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON billing_plans, organization_plans, billing_reports FROM gustwork_app;
    REVOKE UPDATE, DELETE, TRUNCATE ON usage_events FROM gustwork_app;
  END IF;
END $gustwork$;
--> statement-breakpoint
-- usage_events is append-only, as audit_events: a row may only go with its organization (the cascade).
CREATE OR REPLACE FUNCTION gustwork_usage_events_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF tg_op = 'DELETE' AND NOT EXISTS (SELECT 1 FROM organizations WHERE id = old.organization_id) THEN
    RETURN old;
  END IF;
  RAISE EXCEPTION 'usage_events is append-only (docs/hosted.md section 4)' USING ERRCODE = 'insufficient_privilege';
END $$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER usage_events_append_only
  BEFORE UPDATE OR DELETE ON usage_events
  FOR EACH ROW EXECUTE FUNCTION gustwork_usage_events_guard();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER usage_events_no_truncate
  BEFORE TRUNCATE ON usage_events
  FOR EACH STATEMENT EXECUTE FUNCTION gustwork_usage_events_guard();
--> statement-breakpoint
-- Starting plans. The numbers are placeholders until the owner decides plans and prices; the
-- operator changes them here (or per organization in organization_plans) without a release.
INSERT INTO billing_plans (id, name, concurrent_runs, sandbox_hours, sandbox_hours_period, storage_gb, code_search_repos, seats)
VALUES ('trial', 'Trial', 2, 20, 'trial', 5, 5, 5),
       ('team', 'Team', 10, 500, 'month', 50, 50, NULL)
ON CONFLICT (id) DO NOTHING;
--> statement-breakpoint
-- Fair queueing. A worker woken by any run job takes the queued run of the organization with the
-- fewest runs executing, among organizations below their concurrency limit (oldest run first; the
-- job's own run only breaks an exact tie), and marks it running for itself in the same statement. One claim at a
-- time across workers, so two can't both take an organization's last free slot. Returns the run
-- and its organization, never the row; nothing when every queued run is held by its plan's limit.
CREATE OR REPLACE FUNCTION gustwork_claim_next_run(worker text, preferred uuid) RETURNS TABLE (run_id uuid, organization_id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
#variable_conflict use_column
DECLARE picked uuid; org uuid;
BEGIN
  IF coalesce(worker, '') = '' THEN
    RAISE EXCEPTION 'gustwork_claim_next_run: no worker id' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('gustwork-run-queue'));
  SELECT r.id, r.organization_id INTO picked, org
    FROM runs r
    LEFT JOIN (SELECT x.organization_id AS org_id, count(*)::int AS n FROM runs x
                WHERE x.status IN ('running', 'taken_over') GROUP BY x.organization_id) busy ON busy.org_id = r.organization_id
    LEFT JOIN organization_plans op ON op.organization_id = r.organization_id
    LEFT JOIN billing_plans bp ON bp.id = coalesce(op.plan_id, 'trial')
   WHERE r.status = 'queued'
     AND (coalesce(op.concurrent_runs, bp.concurrent_runs) IS NULL
          OR coalesce(busy.n, 0) < coalesce(op.concurrent_runs, bp.concurrent_runs))
   ORDER BY coalesce(busy.n, 0), r.created_at, (r.id IS NOT DISTINCT FROM preferred) DESC, r.id
   LIMIT 1
   FOR UPDATE OF r SKIP LOCKED;
  IF picked IS NULL THEN
    RETURN;
  END IF;
  UPDATE runs SET status = 'running', started_at = coalesce(started_at, now()), worker_id = worker, heartbeat_at = now()
   WHERE id = picked AND status = 'queued';
  run_id := picked;
  organization_id := org;
  RETURN NEXT;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_claim_next_run(text, uuid) FROM PUBLIC;
--> statement-breakpoint
DO $gustwork$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gustwork_app') THEN
    GRANT EXECUTE ON FUNCTION gustwork_claim_next_run(text, uuid) TO gustwork_app;
  END IF;
END $gustwork$;
