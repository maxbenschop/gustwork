CREATE TABLE "run_wip" (
	"organization_id" uuid DEFAULT gustwork_insert_organization() NOT NULL,
	"run_id" uuid PRIMARY KEY NOT NULL,
	"step" text NOT NULL,
	"item" integer,
	"final" boolean DEFAULT false NOT NULL,
	"anchor" text NOT NULL,
	"patch" text NOT NULL,
	"saved_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "run_wip" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "run_wip" ADD CONSTRAINT "run_wip_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_wip" ADD CONSTRAINT "run_wip_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "run_wip" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());