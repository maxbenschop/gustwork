CREATE TABLE "retired_slugs" (
	"slug" text PRIMARY KEY NOT NULL,
	"skeleton" text NOT NULL,
	"retired_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "signup_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"email_domain" text NOT NULL,
	"owner_name" text NOT NULL,
	"org_name" text NOT NULL,
	"slug" text NOT NULL,
	"ip" text,
	"token_hash" text NOT NULL,
	"code_hash" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signup_requests_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "slug_skeleton" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "region" text;--> statement-breakpoint
CREATE INDEX "retired_slugs_skeleton" ON "retired_slugs" USING btree ("skeleton");--> statement-breakpoint
CREATE INDEX "signup_requests_email" ON "signup_requests" USING btree ("email","created_at");--> statement-breakpoint
CREATE INDEX "signup_requests_domain" ON "signup_requests" USING btree ("email_domain","created_at");--> statement-breakpoint
CREATE INDEX "signup_requests_ip" ON "signup_requests" USING btree ("ip","created_at");--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_slug_skeleton_unique" UNIQUE("slug_skeleton");