-- HALL-48: every tenant row carries organization_id, and row-level security limits each query
-- to the organization the connection is scoped to (docs/hosted.md section 1).
--
-- On an install with one organization (every install before hosted Gustwork) the backfill puts
-- every row in that organization and nothing else changes: the connection is scoped to it.

-- The organization this connection is scoped to (orgDb sets gustwork.organization_id), or null.
CREATE OR REPLACE FUNCTION gustwork_current_organization() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('gustwork.organization_id', true), '')::uuid $$;
--> statement-breakpoint
-- The default for organization_id: the scoped organization, else the only one there is. With
-- neither (several organizations and no scope) it is null and the insert fails.
CREATE OR REPLACE FUNCTION gustwork_insert_organization() RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$ SELECT coalesce(gustwork_current_organization(), (SELECT CASE WHEN count(*) = 1 THEN (array_agg(o.id))[1] END FROM organizations o)) $$;
--> statement-breakpoint
-- Rows without an organization of their own (workspaces, models, tools, environments, indexed
-- repositories) go to the oldest organization. An install that has such rows but no
-- organization yet (one from before first-run setup) gets one, which setup then takes over.
DO $gustwork$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM "organizations")
     AND (EXISTS (SELECT 1 FROM "workspaces") OR EXISTS (SELECT 1 FROM "providers") OR EXISTS (SELECT 1 FROM "mcp_servers")
          OR EXISTS (SELECT 1 FROM "environments") OR EXISTS (SELECT 1 FROM "code_repos") OR EXISTS (SELECT 1 FROM "test_maps")
          OR EXISTS (SELECT 1 FROM "device_codes")) THEN
    INSERT INTO "organizations" ("name") VALUES ('Gustwork');
  END IF;
END $gustwork$;
--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "providers" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "environments" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "code_repos" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "team_members" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "workspace_blueprints" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "doc_sources" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "doc_pages" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "code_files" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "code_symbols" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "plan_versions" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "plan_reviews" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "comments" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "run_events" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "takeovers" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "sandbox_sessions" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "stack_items" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "pull_requests" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "test_maps" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "readiness_reports" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "slack_channels" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "slack_threads" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "tracker_projects" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "eval_cases" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "eval_runs" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "eval_results" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "model_calls" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "budget_alerts" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "identities" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "sign_in_links" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "api_tokens" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "device_codes" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "notification_settings" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
ALTER TABLE "notification_mutes" ADD COLUMN "organization_id" uuid;
--> statement-breakpoint
UPDATE "workspaces" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "providers" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "mcp_servers" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "environments" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "code_repos" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "team_members" c SET "organization_id" = p."organization_id" FROM "teams" p WHERE p."id" = c."team_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "team_members" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "workspace_blueprints" c SET "organization_id" = p."organization_id" FROM "workspaces" p WHERE p."id" = c."workspace_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "workspace_blueprints" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "doc_sources" c SET "organization_id" = p."organization_id" FROM "workspaces" p WHERE p."id" = c."workspace_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "doc_sources" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "doc_pages" c SET "organization_id" = p."organization_id" FROM "doc_sources" p WHERE p."id" = c."source_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "doc_pages" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "code_files" c SET "organization_id" = p."organization_id" FROM "code_repos" p WHERE p."id" = c."repo_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "code_files" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "code_symbols" c SET "organization_id" = p."organization_id" FROM "code_repos" p WHERE p."id" = c."repo_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "code_symbols" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "sessions" c SET "organization_id" = p."organization_id" FROM "workspaces" p WHERE p."id" = c."workspace_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "sessions" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "messages" c SET "organization_id" = p."organization_id" FROM "sessions" p WHERE p."id" = c."session_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "messages" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "plans" c SET "organization_id" = p."organization_id" FROM "sessions" p WHERE p."id" = c."session_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "plans" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "plan_versions" c SET "organization_id" = p."organization_id" FROM "plans" p WHERE p."id" = c."plan_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "plan_versions" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "plan_reviews" c SET "organization_id" = p."organization_id" FROM "plan_versions" p WHERE p."id" = c."plan_version_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "plan_reviews" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "comments" c SET "organization_id" = p."organization_id" FROM "plan_versions" p WHERE p."id" = c."plan_version_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "comments" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "runs" c SET "organization_id" = p."organization_id" FROM "workspaces" p WHERE p."id" = c."workspace_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "runs" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "run_events" c SET "organization_id" = p."organization_id" FROM "runs" p WHERE p."id" = c."run_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "run_events" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "takeovers" c SET "organization_id" = p."organization_id" FROM "runs" p WHERE p."id" = c."run_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "takeovers" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "sandbox_sessions" c SET "organization_id" = p."organization_id" FROM "runs" p WHERE p."id" = c."run_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "sandbox_sessions" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "stack_items" c SET "organization_id" = p."organization_id" FROM "runs" p WHERE p."id" = c."run_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "stack_items" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "pull_requests" c SET "organization_id" = p."organization_id" FROM "workspaces" p WHERE p."id" = c."workspace_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "pull_requests" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "test_maps" c SET "organization_id" = p."organization_id" FROM "runs" p WHERE p."id" = c."run_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "test_maps" c SET "organization_id" = p."organization_id" FROM "users" p WHERE p."id" = c."uploaded_by" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "test_maps" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "readiness_reports" c SET "organization_id" = p."organization_id" FROM "workspaces" p WHERE p."id" = c."workspace_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "readiness_reports" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "slack_channels" c SET "organization_id" = p."organization_id" FROM "workspaces" p WHERE p."id" = c."workspace_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "slack_channels" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "slack_threads" c SET "organization_id" = p."organization_id" FROM "sessions" p WHERE p."id" = c."session_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "slack_threads" c SET "organization_id" = p."organization_id" FROM "users" p WHERE p."id" = c."started_by" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "slack_threads" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "tracker_projects" c SET "organization_id" = p."organization_id" FROM "workspaces" p WHERE p."id" = c."workspace_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "tracker_projects" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "eval_cases" c SET "organization_id" = p."organization_id" FROM "eval_sets" p WHERE p."id" = c."eval_set_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "eval_cases" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "eval_runs" c SET "organization_id" = p."organization_id" FROM "eval_sets" p WHERE p."id" = c."eval_set_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "eval_runs" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "eval_results" c SET "organization_id" = p."organization_id" FROM "eval_runs" p WHERE p."id" = c."eval_run_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "eval_results" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "model_calls" c SET "organization_id" = p."organization_id" FROM "runs" p WHERE p."id" = c."run_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "model_calls" c SET "organization_id" = p."organization_id" FROM "eval_runs" p WHERE p."id" = c."eval_run_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "model_calls" c SET "organization_id" = p."organization_id" FROM "users" p WHERE p."id" = c."user_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "model_calls" c SET "organization_id" = p."organization_id" FROM "providers" p WHERE p."id" = c."provider_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "model_calls" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "budget_alerts" c SET "organization_id" = p."organization_id" FROM "budgets" p WHERE p."id" = c."budget_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "budget_alerts" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "identities" c SET "organization_id" = p."organization_id" FROM "users" p WHERE p."id" = c."user_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "identities" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "auth_sessions" c SET "organization_id" = p."organization_id" FROM "users" p WHERE p."id" = c."user_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "auth_sessions" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "sign_in_links" c SET "organization_id" = p."organization_id" FROM "users" p WHERE p."id" = c."user_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "sign_in_links" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "api_tokens" c SET "organization_id" = p."organization_id" FROM "users" p WHERE p."id" = c."user_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "api_tokens" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "device_codes" c SET "organization_id" = p."organization_id" FROM "users" p WHERE p."id" = c."user_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "device_codes" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "notifications" c SET "organization_id" = p."organization_id" FROM "users" p WHERE p."id" = c."user_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "notifications" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "notification_settings" c SET "organization_id" = p."organization_id" FROM "users" p WHERE p."id" = c."user_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "notification_settings" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
UPDATE "notification_mutes" c SET "organization_id" = p."organization_id" FROM "users" p WHERE p."id" = c."user_id" AND c."organization_id" IS NULL;
--> statement-breakpoint
UPDATE "notification_mutes" SET "organization_id" = (SELECT o.id FROM "organizations" o ORDER BY o.created_at, o.id LIMIT 1) WHERE "organization_id" IS NULL;
--> statement-breakpoint
ALTER TABLE "workspaces" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "workspaces" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "providers" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "providers" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "mcp_servers" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "mcp_servers" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "environments" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "environments" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "code_repos" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "code_repos" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "team_members" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "team_members" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "workspace_blueprints" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "workspace_blueprints" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "doc_sources" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "doc_sources" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "doc_pages" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "doc_pages" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "code_files" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "code_files" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "code_symbols" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "code_symbols" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "sessions" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "sessions" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "messages" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "messages" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "plans" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "plans" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "plan_versions" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "plan_versions" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "plan_reviews" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "plan_reviews" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "comments" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "comments" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "run_events" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "run_events" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "takeovers" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "takeovers" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "sandbox_sessions" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "sandbox_sessions" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "stack_items" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "stack_items" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "pull_requests" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "pull_requests" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "test_maps" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "test_maps" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "readiness_reports" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "readiness_reports" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "slack_channels" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "slack_channels" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "slack_threads" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "slack_threads" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "tracker_projects" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "tracker_projects" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "eval_cases" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "eval_cases" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "eval_runs" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "eval_runs" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "eval_results" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "eval_results" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "model_calls" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "model_calls" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "budget_alerts" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "budget_alerts" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "identities" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "identities" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "auth_sessions" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "auth_sessions" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "sign_in_links" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "sign_in_links" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "api_tokens" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "api_tokens" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "device_codes" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "device_codes" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "notifications" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "notifications" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "notification_settings" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "notification_settings" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "notification_mutes" ALTER COLUMN "organization_id" SET DEFAULT gustwork_insert_organization();
--> statement-breakpoint
ALTER TABLE "notification_mutes" ALTER COLUMN "organization_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "budget_alerts" ADD CONSTRAINT "budget_alerts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "code_files" ADD CONSTRAINT "code_files_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "code_repos" ADD CONSTRAINT "code_repos_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "code_symbols" ADD CONSTRAINT "code_symbols_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "device_codes" ADD CONSTRAINT "device_codes_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "doc_pages" ADD CONSTRAINT "doc_pages_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "doc_sources" ADD CONSTRAINT "doc_sources_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "environments" ADD CONSTRAINT "environments_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "eval_cases" ADD CONSTRAINT "eval_cases_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "eval_results" ADD CONSTRAINT "eval_results_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identities" ADD CONSTRAINT "identities_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD CONSTRAINT "mcp_servers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "model_calls" ADD CONSTRAINT "model_calls_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "notification_mutes" ADD CONSTRAINT "notification_mutes_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "notification_settings" ADD CONSTRAINT "notification_settings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "plan_reviews" ADD CONSTRAINT "plan_reviews_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "plan_versions" ADD CONSTRAINT "plan_versions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "plans" ADD CONSTRAINT "plans_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "providers" ADD CONSTRAINT "providers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "pull_requests" ADD CONSTRAINT "pull_requests_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "readiness_reports" ADD CONSTRAINT "readiness_reports_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "run_events" ADD CONSTRAINT "run_events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "sandbox_sessions" ADD CONSTRAINT "sandbox_sessions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "sign_in_links" ADD CONSTRAINT "sign_in_links_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "slack_channels" ADD CONSTRAINT "slack_channels_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "slack_threads" ADD CONSTRAINT "slack_threads_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "stack_items" ADD CONSTRAINT "stack_items_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "takeovers" ADD CONSTRAINT "takeovers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "test_maps" ADD CONSTRAINT "test_maps_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tracker_projects" ADD CONSTRAINT "tracker_projects_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "workspace_blueprints" ADD CONSTRAINT "workspace_blueprints_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "code_repos" DROP CONSTRAINT "code_repos_repo_unique";
--> statement-breakpoint
ALTER TABLE "environments" DROP CONSTRAINT "environments_name_unique";
--> statement-breakpoint
ALTER TABLE "mcp_servers" DROP CONSTRAINT "mcp_servers_name_unique";
--> statement-breakpoint
ALTER TABLE "sessions" DROP CONSTRAINT "sessions_issue_key_unique";
--> statement-breakpoint
DROP INDEX "pull_requests_repo_number";
--> statement-breakpoint
DROP INDEX "slack_threads_channel_ts";
--> statement-breakpoint
DROP INDEX "test_maps_repo_commit";
--> statement-breakpoint
ALTER TABLE "tracker_projects" DROP CONSTRAINT "tracker_projects_tracker_project_pk";
--> statement-breakpoint
ALTER TABLE "slack_channels" DROP CONSTRAINT "slack_channels_pkey";
--> statement-breakpoint
ALTER TABLE "slack_channels" ADD CONSTRAINT "slack_channels_organization_id_channel_id_pk" PRIMARY KEY("organization_id","channel_id");
--> statement-breakpoint
ALTER TABLE "tracker_projects" ADD CONSTRAINT "tracker_projects_organization_id_tracker_project_pk" PRIMARY KEY("organization_id","tracker","project");
--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "slug" text;
--> statement-breakpoint
CREATE UNIQUE INDEX "code_repos_org_repo" ON "code_repos" USING btree ("organization_id","repo");
--> statement-breakpoint
CREATE UNIQUE INDEX "environments_org_name" ON "environments" USING btree ("organization_id","name");
--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_servers_org_name" ON "mcp_servers" USING btree ("organization_id","name");
--> statement-breakpoint
CREATE UNIQUE INDEX "pull_requests_org_repo_number" ON "pull_requests" USING btree ("organization_id","repo","number");
--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_org_issue_key" ON "sessions" USING btree ("organization_id","issue_key");
--> statement-breakpoint
CREATE UNIQUE INDEX "slack_threads_org_channel_ts" ON "slack_threads" USING btree ("organization_id","channel_id","thread_ts");
--> statement-breakpoint
CREATE UNIQUE INDEX "test_maps_org_repo_commit" ON "test_maps" USING btree ("organization_id","repo","commit");
--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_slug_unique" UNIQUE("slug");
--> statement-breakpoint
-- Lookups by organization: every query now filters on it.
--> statement-breakpoint
CREATE INDEX "workspaces_organization" ON "workspaces" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX "providers_organization" ON "providers" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX "runs_organization" ON "runs" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX "model_calls_organization" ON "model_calls" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX "notifications_organization" ON "notifications" USING btree ("organization_id");
--> statement-breakpoint
ALTER TABLE "api_tokens" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "audit_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "auth_sessions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "budget_alerts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "budgets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "code_files" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "code_repos" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "code_symbols" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "comments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "deployments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "device_codes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "doc_pages" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "doc_sources" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "environments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "eval_cases" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "eval_results" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "eval_runs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "eval_sets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "github_apps" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "identities" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "identity_providers" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "invitations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "join_requests" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "mcp_servers" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "messages" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "model_calls" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "notification_mutes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "notification_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "notifications" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "organizations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "plan_reviews" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "plan_versions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "plans" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "providers" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "pull_requests" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "readiness_reports" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "reviewer_live" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "reviewer_versions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "roles" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "run_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "runs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "sandbox_sessions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "sessions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "setup_steps" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "sign_in_links" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "slack_channels" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "slack_threads" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "stack_items" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "takeovers" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "team_members" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "teams" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "test_maps" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "tracker_projects" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "users" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "workspace_blueprints" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "workspaces" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Not FORCE: the tables' owner (the role that ran this migration) skips the policies. A self-hosted
-- install on managed Postgres connects as that owner without being a superuser, and the SECURITY
-- DEFINER functions below run as it; with FORCE they would all see no rows. Hosted web and worker
-- connect as gustwork_app, which owns nothing, and refuse to start otherwise (connectionRoleProblem).
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "api_tokens" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "audit_events" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "auth_sessions" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "budget_alerts" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "budgets" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "code_files" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "code_repos" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "code_symbols" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "comments" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "deployments" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "device_codes" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "doc_pages" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "doc_sources" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "environments" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "eval_cases" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "eval_results" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "eval_runs" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "eval_sets" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "github_apps" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "identities" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "identity_providers" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "invitations" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "join_requests" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "mcp_servers" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "messages" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "model_calls" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "notification_mutes" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "notification_settings" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "notifications" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "own_organization" ON "organizations" AS PERMISSIVE FOR ALL TO public USING (id = gustwork_current_organization()) WITH CHECK (id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "plan_reviews" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "plan_versions" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "plans" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "providers" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "pull_requests" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "readiness_reports" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "reviewer_live" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "reviewer_versions" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "roles" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "run_events" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "runs" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "sandbox_sessions" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "sessions" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "setup_steps" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "sign_in_links" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "slack_channels" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "slack_threads" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "stack_items" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "takeovers" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "team_members" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "teams" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "test_maps" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tracker_projects" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "users" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "workspace_blueprints" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "workspaces" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());
--> statement-breakpoint
-- gustwork_app: the role web and workers connect as (or are members of). It owns nothing and has
-- no BYPASSRLS, so every policy above applies to it. Creating it needs CREATEROLE; without that
-- privilege the migration goes on and the operator creates it (docs/hosted.md).
DO $gustwork$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gustwork_app') THEN
    CREATE ROLE gustwork_app NOLOGIN NOBYPASSRLS;
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'gustwork: could not create role gustwork_app (needs CREATEROLE); create it and run the grants in docs/hosted.md';
END $gustwork$;
--> statement-breakpoint
-- The resolver (docs/hosted.md section 1): finds the organization a key belongs to before there
-- is a scoped connection to look with. It returns the organization's id and the id of the row
-- found, never the row. tenancy.ts lists these functions; a test fails when one is added
-- without being reviewed there.
CREATE OR REPLACE FUNCTION gustwork_resolve(kind text, key text) RETURNS TABLE (organization_id uuid, row_id text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$
#variable_conflict use_column
BEGIN
  CASE kind
    WHEN 'slug' THEN RETURN QUERY SELECT o.id, o.id::text FROM organizations o WHERE o.slug = key;
    WHEN 'sole' THEN RETURN QUERY SELECT o.id, o.id::text FROM organizations o WHERE (SELECT count(*) FROM organizations) = 1;
    WHEN 'invite_link' THEN RETURN QUERY SELECT o.id, o.id::text FROM organizations o WHERE o.invite_link_token = key;
    WHEN 'auth_session' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM auth_sessions r WHERE r.token_hash = key;
    WHEN 'api_token' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM api_tokens r WHERE r.token_hash = key;
    WHEN 'device_code' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM device_codes r WHERE r.device_code_hash = key;
    WHEN 'user_code' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM device_codes r WHERE r.user_code = key;
    WHEN 'sign_in_link' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM sign_in_links r WHERE r.token_hash = key;
    WHEN 'invitation' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM invitations r WHERE r.token_hash = key;
    WHEN 'sandbox_session' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM sandbox_sessions r WHERE r.token_hash = key;
    WHEN 'run' THEN RETURN QUERY SELECT r.organization_id, r.id::text FROM runs r WHERE r.id::text = key;
    ELSE RAISE EXCEPTION 'gustwork_resolve: unknown kind %', kind;
  END CASE;
END $$;
--> statement-breakpoint
-- Sign-up and first-run setup: the one way to add an organization from a scoped connection.
CREATE OR REPLACE FUNCTION gustwork_create_organization(name text) RETURNS uuid
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path FROM CURRENT
  AS $$ INSERT INTO organizations (name) VALUES (name) RETURNING id $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_resolve(text, text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION gustwork_create_organization(text) FROM PUBLIC;
--> statement-breakpoint
DO $gustwork$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gustwork_app') THEN
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO gustwork_app', current_schema());
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO gustwork_app', current_schema());
    EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO gustwork_app', current_schema());
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO gustwork_app', current_schema());
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO gustwork_app', current_schema());
    GRANT EXECUTE ON FUNCTION gustwork_resolve(text, text) TO gustwork_app;
    GRANT EXECUTE ON FUNCTION gustwork_create_organization(text) TO gustwork_app;
  END IF;
END $gustwork$;
