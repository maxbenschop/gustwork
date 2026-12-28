CREATE TABLE "repository_owners" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT gustwork_insert_organization() NOT NULL,
	"pattern" text NOT NULL,
	"unit_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "repository_owners" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "repository_owners" ADD CONSTRAINT "repository_owners_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repository_owners" ADD CONSTRAINT "repository_owners_unit_id_business_units_id_fk" FOREIGN KEY ("unit_id") REFERENCES "public"."business_units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "repository_owners_org_pattern" ON "repository_owners" USING btree ("organization_id","pattern");--> statement-breakpoint
CREATE INDEX "repository_owners_unit" ON "repository_owners" USING btree ("unit_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "repository_owners" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());