CREATE TABLE "github_apps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"app_id" text NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"html_url" text NOT NULL,
	"owner" text NOT NULL,
	"web_url" text NOT NULL,
	"api_url" text NOT NULL,
	"client_id" text,
	"client_secret_enc" text,
	"private_key_enc" text NOT NULL,
	"webhook_secret_enc" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_apps_organization_id_unique" UNIQUE("organization_id")
);
--> statement-breakpoint
CREATE TABLE "setup_steps" (
	"organization_id" uuid NOT NULL,
	"step" text NOT NULL,
	"completed_at" timestamp with time zone,
	"skipped_at" timestamp with time zone,
	"skipped_by" uuid,
	CONSTRAINT "setup_steps_organization_id_step_pk" PRIMARY KEY("organization_id","step")
);
--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "setup_hidden_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "github_apps" ADD CONSTRAINT "github_apps_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_apps" ADD CONSTRAINT "github_apps_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "setup_steps" ADD CONSTRAINT "setup_steps_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "setup_steps" ADD CONSTRAINT "setup_steps_skipped_by_users_id_fk" FOREIGN KEY ("skipped_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;