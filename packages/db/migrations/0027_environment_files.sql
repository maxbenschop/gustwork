CREATE TABLE "environment_files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT gustwork_insert_organization() NOT NULL,
	"environment_id" uuid NOT NULL,
	"path" text NOT NULL,
	"content_enc" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "environment_files" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "environment_files" ADD CONSTRAINT "environment_files_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_files" ADD CONSTRAINT "environment_files_environment_id_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "environment_files_env_path" ON "environment_files" USING btree ("environment_id","path");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "environment_files" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());