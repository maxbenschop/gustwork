ALTER TABLE "workspaces" ADD COLUMN "linked_workspaces" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "push_fork" text;