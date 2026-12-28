ALTER TABLE "organizations" ADD COLUMN "branch_pattern" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "branch_prefix" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "branch_pattern" text;