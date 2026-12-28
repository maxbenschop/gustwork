ALTER TABLE "workspaces" ADD COLUMN "paths" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "partial_clone" boolean DEFAULT true NOT NULL;