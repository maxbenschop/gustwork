ALTER TABLE "code_repos" ADD COLUMN "code_host" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "default_code_host" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "code_host" text;