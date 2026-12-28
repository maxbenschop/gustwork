ALTER TABLE "workspaces" ADD COLUMN "commit_author_name" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "commit_author_email" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "commit_co_author" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "commit_sign_off" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "commit_signing_key_enc" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "commit_signing_public_key" text;