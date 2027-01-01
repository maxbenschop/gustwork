ALTER TABLE "pull_requests" ADD COLUMN "ai_fix_round" jsonb;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "fix_findings" boolean DEFAULT false NOT NULL;