-- gustwork#216 (docs/scaling.md, "Fair queueing and team limits"): fair queueing between business units.
-- Before, the claim functions took the least busy team, so a unit with ten teams got about ten times the
-- share of a unit with one. Now, in an organization that has business units, the least busy unit comes
-- first (teams outside a unit, and workspaces without a team, are the organization's own bucket), then its
-- least busy team. "Busy" is runs executing divided by the unit's weight (organizations.policy ->
-- 'unitWeights' -> '<unit id>', default 1), so a unit of weight 2 gets twice the share of one of weight 1.
-- An organization without business units queues exactly as before: its unit key is its team's busy count,
-- the same as the team key, which also keeps it comparable with organizations that have units. Same signatures and otherwise the same
-- bodies as 0055 (held-for-review runs, team caps, unit caps, plans), so workers of the previous release
-- call these as well.

-- The weight of one unit's bucket from the organization's policy: a whole number from 1 to 100, else 1,
-- the same rule as unitWeight in packages/core/src/org-policy.ts (so System shows the share the queue
-- uses). The organization's own bucket (unit null) is always 1.
CREATE OR REPLACE FUNCTION gustwork_unit_weight(policy jsonb, unit uuid) RETURNS numeric
  LANGUAGE sql IMMUTABLE
  AS $$
  SELECT CASE WHEN unit IS NOT NULL AND jsonb_typeof(policy -> 'unitWeights' -> (unit::text)) = 'number'
               AND (policy -> 'unitWeights' ->> (unit::text))::numeric BETWEEN 1 AND 100
               AND (policy -> 'unitWeights' ->> (unit::text))::numeric = trunc((policy -> 'unitWeights' ->> (unit::text))::numeric)
              THEN (policy -> 'unitWeights' ->> (unit::text))::numeric ELSE 1 END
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
    LEFT JOIN (SELECT DISTINCT bu.organization_id AS org_id FROM business_units bu) hasu ON hasu.org_id = r.organization_id
    LEFT JOIN (SELECT x.organization_id AS org_id, count(*)::int AS n FROM runs x
                WHERE x.status IN ('running', 'taken_over') GROUP BY x.organization_id) busy ON busy.org_id = r.organization_id
    LEFT JOIN (SELECT x.organization_id AS org_id, xw.team_id, count(*)::int AS n FROM runs x JOIN workspaces xw ON xw.id = x.workspace_id
                WHERE x.status IN ('running', 'taken_over') GROUP BY x.organization_id, xw.team_id) tbusy
           ON tbusy.org_id = r.organization_id AND tbusy.team_id IS NOT DISTINCT FROM w.team_id
    -- Runs executing per unit; unit null is the organization's own bucket.
    LEFT JOIN (SELECT x.organization_id AS org_id, xt.unit_id, count(*)::int AS n FROM runs x
                 JOIN workspaces xw ON xw.id = x.workspace_id LEFT JOIN teams xt ON xt.id = xw.team_id
                WHERE x.status IN ('running', 'taken_over') GROUP BY x.organization_id, xt.unit_id) ubusy
           ON ubusy.org_id = r.organization_id AND ubusy.unit_id IS NOT DISTINCT FROM t.unit_id
    LEFT JOIN organization_plans op ON plans AND op.organization_id = r.organization_id
    LEFT JOIN billing_plans bp ON plans AND bp.id = coalesce(op.plan_id, 'trial')
   WHERE r.status = 'queued'
     AND r.held_for_review_at IS NULL
     AND (NOT plans
          OR coalesce(op.concurrent_runs, bp.concurrent_runs) IS NULL
          OR coalesce(busy.n, 0) < coalesce(op.concurrent_runs, bp.concurrent_runs))
     AND (t.concurrent_runs IS NULL OR coalesce(tbusy.n, 0) < t.concurrent_runs)
     AND (gustwork_unit_run_limit(o.policy, t.unit_id) IS NULL OR coalesce(ubusy.n, 0) < gustwork_unit_run_limit(o.policy, t.unit_id))
   ORDER BY CASE WHEN plans THEN coalesce(busy.n, 0) ELSE 0 END,
            -- An organization without units uses its team's busy count, so it stays comparable with one
            -- that has units when several organizations share workers. Within it, the order is as before.
            CASE WHEN hasu.org_id IS NULL THEN coalesce(tbusy.n, 0) ELSE coalesce(ubusy.n, 0) / gustwork_unit_weight(o.policy, t.unit_id) END,
            coalesce(tbusy.n, 0), r.created_at,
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
-- many as their organization has (`plans`: hosted). Within an organization with units, runs are taken
-- unit by unit in turn (by weight), then team by team. Ids only.
CREATE OR REPLACE FUNCTION gustwork_claimable_runs(max integer, plans boolean) RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
  WITH busy AS (
    SELECT x.organization_id, count(*)::int AS n FROM runs x WHERE x.status IN ('running', 'taken_over') GROUP BY x.organization_id
  ), tbusy AS (
    SELECT x.organization_id, w.team_id, count(*)::int AS n FROM runs x JOIN workspaces w ON w.id = x.workspace_id
     WHERE x.status IN ('running', 'taken_over') GROUP BY x.organization_id, w.team_id
  ), ubusy AS (
    SELECT x.organization_id, t.unit_id, count(*)::int AS n FROM runs x JOIN workspaces w ON w.id = x.workspace_id LEFT JOIN teams t ON t.id = w.team_id
     WHERE x.status IN ('running', 'taken_over') GROUP BY x.organization_id, t.unit_id
  ), hasu AS (
    SELECT DISTINCT bu.organization_id FROM business_units bu
  ), queued AS (
    SELECT r.id, r.organization_id, r.created_at, w.team_id, t.unit_id,
           row_number() OVER (PARTITION BY r.organization_id, w.team_id ORDER BY r.created_at, r.id) AS k,
           coalesce(tb.n, 0) AS n, t.concurrent_runs AS cap, gustwork_unit_run_limit(o.policy, t.unit_id) AS ucap,
           gustwork_unit_weight(o.policy, t.unit_id) AS weight, (h.organization_id IS NOT NULL) AS has_units
      FROM runs r
      JOIN workspaces w ON w.id = r.workspace_id
      JOIN organizations o ON o.id = r.organization_id
      LEFT JOIN teams t ON t.id = w.team_id
      LEFT JOIN tbusy tb ON tb.organization_id = r.organization_id AND tb.team_id IS NOT DISTINCT FROM w.team_id
      LEFT JOIN hasu h ON h.organization_id = r.organization_id
     WHERE r.status = 'queued' AND r.held_for_review_at IS NULL
  ), team_free AS (
    SELECT q.id, q.organization_id, q.created_at, q.unit_id, q.ucap, q.weight, q.has_units, q.n + q.k AS team_rank
      FROM queued q WHERE q.cap IS NULL OR q.n + q.k <= q.cap
  ), unit_ranked AS (
    SELECT f.*, coalesce(ub.n, 0) + row_number() OVER (PARTITION BY f.organization_id, f.unit_id ORDER BY f.team_rank, f.created_at, f.id) AS unit_rank
      FROM team_free f
      LEFT JOIN ubusy ub ON ub.organization_id = f.organization_id AND ub.unit_id IS NOT DISTINCT FROM f.unit_id
  ), unit_free AS (
    SELECT f.id, f.organization_id, f.created_at, f.team_rank, f.unit_key,
           row_number() OVER (PARTITION BY f.organization_id ORDER BY f.unit_key, f.team_rank, f.created_at, f.id) AS k
      FROM (SELECT u.*, CASE WHEN u.has_units THEN u.unit_rank / u.weight ELSE u.team_rank END AS unit_key FROM unit_ranked u) f
     WHERE f.ucap IS NULL OR f.unit_rank <= f.ucap
  ), free AS (
    SELECT f.id, f.created_at, f.team_rank, f.unit_key, coalesce(b.n, 0) + f.k AS org_rank,
           CASE WHEN plans THEN coalesce(op.concurrent_runs, bp.concurrent_runs) END AS cap
      FROM unit_free f
      LEFT JOIN busy b ON b.organization_id = f.organization_id
      LEFT JOIN organization_plans op ON op.organization_id = f.organization_id
      LEFT JOIN billing_plans bp ON bp.id = coalesce(op.plan_id, 'trial')
  )
  SELECT id FROM free WHERE cap IS NULL OR org_rank <= cap
   ORDER BY CASE WHEN plans THEN org_rank ELSE 0 END, unit_key, team_rank, created_at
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
