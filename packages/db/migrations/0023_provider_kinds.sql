ALTER TABLE "providers" ADD COLUMN "kind" text DEFAULT 'api' NOT NULL;--> statement-breakpoint
ALTER TABLE "providers" ADD COLUMN "settings" jsonb DEFAULT '{}'::jsonb NOT NULL;