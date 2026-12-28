-- HALL-77 (docs/scaling.md): indexes for large run tables, per-team concurrency limits and fair
-- queueing between teams.
--
-- The indexes use IF NOT EXISTS so an install with a large run_events table can build them first
-- with CREATE INDEX CONCURRENTLY (same names, see docs/scaling.md) and skip the write lock here.
ALTER TABLE "teams" ADD COLUMN "concurrent_runs" integer;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "run_events_run" ON "run_events" USING btree ("run_id","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runs_active" ON "runs" USING btree ("status","created_at") WHERE "runs"."status" in ('queued', 'running', 'taken_over');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runs_session" ON "runs" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runs_workspace_created" ON "runs" USING btree ("workspace_id","created_at");--> statement-breakpoint
-- Fair queueing between organizations (hosted) and between teams (everywhere). A worker woken by
-- any run job takes, in one statement, the oldest queued run of the least busy team, among teams
-- below their own limit (teams.concurrent_runs) and, when `plans` is true (hosted), organizations
-- below their plan's limit, least busy organization first. Workspaces without a team share one
-- bucket per organization. The job's own run only breaks an exact tie. One claim at a time across
-- workers, so two can't both take the last free slot. Returns the run and its organization, never
-- the row; nothing when every queued run is held by a limit.
--
-- The two-argument gustwork_claim_next_run (0016) stays for workers of the previous release during a
-- rolling upgrade.
CREATE OR REPLACE FUNCTION gustwork_claim_next_run(worker text, preferred uuid, plans boolean) RETURNS TABLE (run_id uuid, organization_id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
#variable_conflict use_column
DECLARE picked uuid; org uuid;
BEGIN
  IF coalesce(worker, '') = '' THEN
    RAISE EXCEPTION 'gustwork_claim_next_run: no worker id' USING ERRCODE = '22023';
  END IF;
  -- The same lock as the two-argument version, so old and new workers never claim at the same time.
  PERFORM pg_advisory_xact_lock(hashtext('gustwork-run-queue'));
  SELECT r.id, r.organization_id INTO picked, org
    FROM runs r
    JOIN workspaces w ON w.id = r.workspace_id
    LEFT JOIN teams t ON t.id = w.team_id
    LEFT JOIN (SELECT x.organization_id AS org_id, count(*)::int AS n FROM runs x
                WHERE x.status IN ('running', 'taken_over') GROUP BY x.organization_id) busy ON busy.org_id = r.organization_id
    LEFT JOIN (SELECT x.organization_id AS org_id, xw.team_id, count(*)::int AS n FROM runs x JOIN workspaces xw ON xw.id = x.workspace_id
                WHERE x.status IN ('running', 'taken_over') GROUP BY x.organization_id, xw.team_id) tbusy
           ON tbusy.org_id = r.organization_id AND tbusy.team_id IS NOT DISTINCT FROM w.team_id
    LEFT JOIN organization_plans op ON plans AND op.organization_id = r.organization_id
    LEFT JOIN billing_plans bp ON plans AND bp.id = coalesce(op.plan_id, 'trial')
   WHERE r.status = 'queued'
     AND (NOT plans
          OR coalesce(op.concurrent_runs, bp.concurrent_runs) IS NULL
          OR coalesce(busy.n, 0) < coalesce(op.concurrent_runs, bp.concurrent_runs))
     AND (t.concurrent_runs IS NULL OR coalesce(tbusy.n, 0) < t.concurrent_runs)
   ORDER BY CASE WHEN plans THEN coalesce(busy.n, 0) ELSE 0 END, coalesce(tbusy.n, 0), r.created_at,
            (r.id IS NOT DISTINCT FROM preferred) DESC, r.id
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
-- Queued runs a worker could start now, up to `max`: as many of each team's oldest as the team has
-- free slots, then as many of those as their organization has (`plans`: hosted). For the sweep
-- that gives a run held by a limit a fresh job once a slot frees. Ids only.
CREATE OR REPLACE FUNCTION gustwork_claimable_runs(max integer, plans boolean) RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
  WITH busy AS (
    SELECT x.organization_id, count(*)::int AS n FROM runs x WHERE x.status IN ('running', 'taken_over') GROUP BY x.organization_id
  ), tbusy AS (
    SELECT x.organization_id, w.team_id, count(*)::int AS n FROM runs x JOIN workspaces w ON w.id = x.workspace_id
     WHERE x.status IN ('running', 'taken_over') GROUP BY x.organization_id, w.team_id
  ), queued AS (
    SELECT r.id, r.organization_id, r.created_at, w.team_id,
           row_number() OVER (PARTITION BY r.organization_id, w.team_id ORDER BY r.created_at, r.id) AS k,
           coalesce(tb.n, 0) AS n, t.concurrent_runs AS cap
      FROM runs r
      JOIN workspaces w ON w.id = r.workspace_id
      LEFT JOIN teams t ON t.id = w.team_id
      LEFT JOIN tbusy tb ON tb.organization_id = r.organization_id AND tb.team_id IS NOT DISTINCT FROM w.team_id
     WHERE r.status = 'queued'
  ), team_free AS (
    SELECT q.id, q.organization_id, q.created_at, q.n + q.k AS team_rank,
           row_number() OVER (PARTITION BY q.organization_id ORDER BY q.n + q.k, q.created_at, q.id) AS k
      FROM queued q WHERE q.cap IS NULL OR q.n + q.k <= q.cap
  ), free AS (
    SELECT f.id, f.created_at, f.team_rank, coalesce(b.n, 0) + f.k AS org_rank,
           CASE WHEN plans THEN coalesce(op.concurrent_runs, bp.concurrent_runs) END AS cap
      FROM team_free f
      LEFT JOIN busy b ON b.organization_id = f.organization_id
      LEFT JOIN organization_plans op ON op.organization_id = f.organization_id
      LEFT JOIN billing_plans bp ON bp.id = coalesce(op.plan_id, 'trial')
  )
  SELECT id FROM free WHERE cap IS NULL OR org_rank <= cap
   ORDER BY CASE WHEN plans THEN org_rank ELSE 0 END, team_rank, created_at
   LIMIT max
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_claim_next_run(text, uuid, boolean) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_claimable_runs(integer, boolean) FROM PUBLIC;
--> statement-breakpoint
DO $gustwork$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gustwork_app') THEN
    GRANT EXECUTE ON FUNCTION gustwork_claim_next_run(text, uuid, boolean) TO gustwork_app;
    GRANT EXECUTE ON FUNCTION gustwork_claimable_runs(integer, boolean) TO gustwork_app;
  END IF;
END $gustwork$;
