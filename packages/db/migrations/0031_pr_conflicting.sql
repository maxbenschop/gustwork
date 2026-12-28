ALTER TABLE "pull_requests" ADD COLUMN "conflicting" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "stack_items" ADD COLUMN "conflicting" boolean DEFAULT false NOT NULL;