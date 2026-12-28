ALTER TABLE "pull_requests" ADD COLUMN "reviewers" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD COLUMN "reviewers_requested_at" timestamp with time zone;