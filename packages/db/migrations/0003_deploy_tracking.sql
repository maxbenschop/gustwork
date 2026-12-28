CREATE TABLE "deployments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"source" text NOT NULL,
	"external_id" text DEFAULT '' NOT NULL,
	"repo" text NOT NULL,
	"sha" text NOT NULL,
	"environment" text NOT NULL,
	"status" text NOT NULL,
	"url" text,
	"log_url" text,
	"description" text,
	"history" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"pull_request_id" uuid,
	"run_id" uuid,
	"investigated_at" timestamp with time zone,
	"investigated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pull_requests" ADD COLUMN "merge_sha" text;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD COLUMN "merged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "deploy_status" text;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_pull_request_id_pull_requests_id_fk" FOREIGN KEY ("pull_request_id") REFERENCES "public"."pull_requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_investigated_by_users_id_fk" FOREIGN KEY ("investigated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "deployments_identity" ON "deployments" USING btree ("organization_id","source","repo","environment","sha","external_id");--> statement-breakpoint
CREATE INDEX "deployments_run" ON "deployments" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "deployments_repo_time" ON "deployments" USING btree ("repo","updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "pull_requests_merge_sha" ON "pull_requests" USING btree ("merge_sha");