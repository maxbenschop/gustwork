CREATE TABLE "credential_expiry_alerts" (
	"organization_id" uuid DEFAULT gustwork_insert_organization() NOT NULL,
	"host" text NOT NULL,
	"expires_on" date NOT NULL,
	"days" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credential_expiry_alerts_organization_id_host_expires_on_days_pk" PRIMARY KEY("organization_id","host","expires_on","days")
);
--> statement-breakpoint
ALTER TABLE "credential_expiry_alerts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "azure_devops_connections" ADD COLUMN "secret_expires_at" date;--> statement-breakpoint
ALTER TABLE "bitbucket_connections" ADD COLUMN "token_expires_at" date;--> statement-breakpoint
ALTER TABLE "credential_expiry_alerts" ADD CONSTRAINT "credential_expiry_alerts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "credential_expiry_alerts" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());