-- Guest teams (gustwork#221): a run is billed to, and follows the Access of, the guest team its
-- starter works through, when they are not in the workspace's own team. The same rule as
-- `actingTeam` in @gustwork/core (guests.ts): in the owning team, nothing changes; otherwise the
-- first guest team that may plan and hand off and that they are in, by lower-cased name in byte
-- order, then id. Set on insert only, so a run keeps its team when memberships change later, and
-- every way a run is inserted (the web app, follow-up turns, restacks) follows it.
-- SECURITY INVOKER: the tables it reads are the inserting organization's, under row-level security.
CREATE OR REPLACE FUNCTION gustwork_run_team() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.team_id IS NULL AND NEW.created_by IS NOT NULL THEN
    SELECT g.team_id INTO NEW.team_id
      FROM workspace_guests g
      JOIN teams t ON t.id = g.team_id
      JOIN team_members m ON m.team_id = g.team_id AND m.user_id = NEW.created_by
      JOIN workspaces w ON w.id = NEW.workspace_id
     WHERE g.workspace_id = NEW.workspace_id
       AND g.level = 'hand_off'
       AND (w.team_id IS NULL OR NOT EXISTS (SELECT 1 FROM team_members o WHERE o.team_id = w.team_id AND o.user_id = NEW.created_by))
     ORDER BY lower(t.name) COLLATE "C", t.id
     LIMIT 1;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER runs_team BEFORE INSERT ON runs FOR EACH ROW EXECUTE FUNCTION gustwork_run_team();
