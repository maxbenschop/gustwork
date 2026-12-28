-- gustwork#190 (docs/business-units.md, "Policies"): Runs at once per unit. The organization's
-- policy may cap how many runs a business unit's teams have executing together
-- (organizations.policy -> 'unitRunLimits' -> '<unit id>'). The claim functions of 0030 also hold a
-- queued run while its team's unit is at that cap, so tightening the policy applies to runs already
-- queued. Same signatures, so workers of the previous release call these as well.

-- The cap for one unit from the organization's policy: a whole number above 0, else null (no cap).
CREATE OR REPLACE FUNCTION gustwork_unit_run_limit(policy jsonb, unit uuid) RETURNS integer
  LANGUAGE sql IMMUTABLE
  AS $$
  SELECT CASE WHEN unit IS NOT NULL AND jsonb_typeof(policy -> 'unitRunLimits' -> (unit::text)) = 'number'
               AND (policy -> 'unitRunLimits' ->> (unit::text))::numeric >= 1
              THEN floor((policy -> 'unitRunLimits' ->> (unit::text))::numeric)::integer END
$$;
--> statement-breakpoint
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
    JOIN organizations o ON o.id = r.organization_id
    LEFT JOIN teams t ON t.id = w.team_id
    LEFT JOIN (SELECT x.organization_id AS org_id, count(*)::int AS n FROM runs x
                WHERE x.status IN ('running', 'taken_over') GROUP BY x.organization_id) busy ON busy.org_id = r.organization_id
    LEFT JOIN (SELECT x.organization_id AS org_id, xw.team_id, count(*)::int AS n FROM runs x JOIN workspaces xw ON xw.id = x.workspace_id
                WHERE x.status IN ('running', 'taken_over') GROUP BY x.organization_id, xw.team_id) tbusy
           ON tbusy.org_id = r.organization_id AND tbusy.team_id IS NOT DISTINCT FROM w.team_id
    LEFT JOIN (SELECT x.organization_id AS org_id, xt.unit_id, count(*)::int AS n FROM runs x
                 JOIN workspaces xw ON xw.id = x.workspace_id JOIN teams xt ON xt.id = xw.team_id
                WHERE x.status IN ('running', 'taken_over') AND xt.unit_id IS NOT NULL GROUP BY x.organization_id, xt.unit_id) ubusy
           ON ubusy.org_id = r.organization_id AND ubusy.unit_id = t.unit_id
    LEFT JOIN organization_plans op ON plans AND op.organization_id = r.organization_id
    LEFT JOIN billing_plans bp ON plans AND bp.id = coalesce(op.plan_id, 'trial')
   WHERE r.status = 'queued'
     AND (NOT plans
          OR coalesce(op.concurrent_runs, bp.concurrent_runs) IS NULL
          OR coalesce(busy.n, 0) < coalesce(op.concurrent_runs, bp.concurrent_runs))
     AND (t.concurrent_runs IS NULL OR coalesce(tbusy.n, 0) < t.concurrent_runs)
     AND (gustwork_unit_run_limit(o.policy, t.unit_id) IS NULL OR coalesce(ubusy.n, 0) < gustwork_unit_run_limit(o.policy, t.unit_id))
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
-- free slots, then as many of those as their business unit has under the organization's cap, then as
-- many as their organization has (`plans`: hosted). Ids only.
CREATE OR REPLACE FUNCTION gustwork_claimable_runs(max integer, plans boolean) RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
  WITH busy AS (
    SELECT x.organization_id, count(*)::int AS n FROM runs x WHERE x.status IN ('running', 'taken_over') GROUP BY x.organization_id
  ), tbusy AS (
    SELECT x.organization_id, w.team_id, count(*)::int AS n FROM runs x JOIN workspaces w ON w.id = x.workspace_id
     WHERE x.status IN ('running', 'taken_over') GROUP BY x.organization_id, w.team_id
  ), ubusy AS (
    SELECT x.organization_id, t.unit_id, count(*)::int AS n FROM runs x JOIN workspaces w ON w.id = x.workspace_id JOIN teams t ON t.id = w.team_id
     WHERE x.status IN ('running', 'taken_over') AND t.unit_id IS NOT NULL GROUP BY x.organization_id, t.unit_id
  ), queued AS (
    SELECT r.id, r.organization_id, r.created_at, w.team_id, t.unit_id,
           row_number() OVER (PARTITION BY r.organization_id, w.team_id ORDER BY r.created_at, r.id) AS k,
           coalesce(tb.n, 0) AS n, t.concurrent_runs AS cap, gustwork_unit_run_limit(o.policy, t.unit_id) AS ucap
      FROM runs r
      JOIN workspaces w ON w.id = r.workspace_id
      JOIN organizations o ON o.id = r.organization_id
      LEFT JOIN teams t ON t.id = w.team_id
      LEFT JOIN tbusy tb ON tb.organization_id = r.organization_id AND tb.team_id IS NOT DISTINCT FROM w.team_id
     WHERE r.status = 'queued'
  ), team_free AS (
    SELECT q.id, q.organization_id, q.created_at, q.unit_id, q.ucap, q.n + q.k AS team_rank
      FROM queued q WHERE q.cap IS NULL OR q.n + q.k <= q.cap
  ), unit_free AS (
    SELECT f.id, f.organization_id, f.created_at, f.team_rank,
           row_number() OVER (PARTITION BY f.organization_id ORDER BY f.team_rank, f.created_at, f.id) AS k
      FROM (SELECT f.*, coalesce(ub.n, 0) + row_number() OVER (PARTITION BY f.organization_id, f.unit_id ORDER BY f.team_rank, f.created_at, f.id) AS unit_rank
              FROM team_free f
              LEFT JOIN ubusy ub ON ub.organization_id = f.organization_id AND ub.unit_id = f.unit_id) f
     WHERE f.ucap IS NULL OR f.unit_rank <= f.ucap
  ), free AS (
    SELECT f.id, f.created_at, f.team_rank, coalesce(b.n, 0) + f.k AS org_rank,
           CASE WHEN plans THEN coalesce(op.concurrent_runs, bp.concurrent_runs) END AS cap
      FROM unit_free f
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
