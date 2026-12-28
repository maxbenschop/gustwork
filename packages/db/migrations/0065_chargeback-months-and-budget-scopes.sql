CREATE TABLE "chargeback_months" (
	"organization_id" uuid DEFAULT gustwork_insert_organization() NOT NULL,
	"month" text NOT NULL,
	"closed_at" timestamp with time zone,
	"closed_by" uuid,
	"reopened_at" timestamp with time zone,
	"reopened_by" uuid,
	CONSTRAINT "chargeback_months_organization_id_month_pk" PRIMARY KEY("organization_id","month")
);
--> statement-breakpoint
ALTER TABLE "chargeback_months" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "chargeback_runs" (
	"organization_id" uuid DEFAULT gustwork_insert_organization() NOT NULL,
	"month" text NOT NULL,
	"run_id" uuid NOT NULL,
	"team_id" uuid,
	"team_name" text,
	"unit_id" uuid,
	"unit_name" text,
	"cost_centre" text,
	CONSTRAINT "chargeback_runs_organization_id_month_run_id_pk" PRIMARY KEY("organization_id","month","run_id")
);
--> statement-breakpoint
ALTER TABLE "chargeback_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "budgets" ADD COLUMN "user_id" uuid;--> statement-breakpoint
ALTER TABLE "budgets" ADD COLUMN "unit_id" uuid;--> statement-breakpoint
ALTER TABLE "budgets" ADD COLUMN "includes_sandbox" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "chargeback_months" ADD CONSTRAINT "chargeback_months_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chargeback_months" ADD CONSTRAINT "chargeback_months_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chargeback_months" ADD CONSTRAINT "chargeback_months_reopened_by_users_id_fk" FOREIGN KEY ("reopened_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chargeback_runs" ADD CONSTRAINT "chargeback_runs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_unit_id_business_units_id_fk" FOREIGN KEY ("unit_id") REFERENCES "public"."business_units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "chargeback_months" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "chargeback_runs" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());