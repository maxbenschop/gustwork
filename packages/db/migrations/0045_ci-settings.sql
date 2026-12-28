ALTER TABLE "stack_items" ADD COLUMN "ci" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "ci_wait" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "ci_max_fixes" integer;