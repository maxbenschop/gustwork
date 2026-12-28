CREATE TABLE "organization_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT gustwork_insert_organization() NOT NULL,
	"version" integer NOT NULL,
	"wrapped_key" text NOT NULL,
	"master_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "organization_keys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_keys" ADD CONSTRAINT "organization_keys_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "organization_keys_org_version" ON "organization_keys" USING btree ("organization_id","version");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "organization_keys" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());--> statement-breakpoint
-- The app adds an organization's first data key and reads its keys, but never changes or deletes
-- one: rotation, retiring and destroying keys run on the system handle (packages/db/src/keys.ts).
DO $gustwork$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gustwork_app') THEN
    REVOKE UPDATE, DELETE ON organization_keys FROM gustwork_app;
  END IF;
END $gustwork$;
