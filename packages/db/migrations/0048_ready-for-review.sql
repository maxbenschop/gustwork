ALTER TABLE "pull_requests" ADD COLUMN "draft" boolean;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD COLUMN "ready_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD COLUMN "ready_requested_by" uuid;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD COLUMN "ready_error" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "ready_when_green" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD CONSTRAINT "pull_requests_ready_requested_by_users_id_fk" FOREIGN KEY ("ready_requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;