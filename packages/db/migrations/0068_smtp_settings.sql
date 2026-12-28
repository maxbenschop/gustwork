CREATE TABLE "smtp_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT gustwork_insert_organization() NOT NULL,
	"host" text NOT NULL,
	"port" integer NOT NULL,
	"security" text NOT NULL,
	"username" text,
	"password_enc" text,
	"from_address" text NOT NULL,
	"tested_at" timestamp with time zone,
	"failing_since" timestamp with time zone,
	"last_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "smtp_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "smtp_settings" ADD CONSTRAINT "smtp_settings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "smtp_settings_organization" ON "smtp_settings" USING btree ("organization_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "smtp_settings" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());