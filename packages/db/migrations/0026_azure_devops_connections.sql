CREATE TABLE "azure_devops_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"web_url" text NOT NULL,
	"organization" text NOT NULL,
	"auth_kind" text NOT NULL,
	"tenant_id" text,
	"client_id" text,
	"secret_enc" text,
	"username" text NOT NULL,
	"webhook_secret_enc" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "azure_devops_connections_organization_id_unique" UNIQUE("organization_id")
);
--> statement-breakpoint
ALTER TABLE "azure_devops_connections" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "azure_devops_connections" ADD CONSTRAINT "azure_devops_connections_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "azure_devops_connections" ADD CONSTRAINT "azure_devops_connections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "azure_devops_connections" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());