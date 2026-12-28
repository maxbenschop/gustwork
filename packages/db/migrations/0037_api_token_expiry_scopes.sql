ALTER TABLE "api_tokens" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "api_tokens" ADD COLUMN "scopes" text[];--> statement-breakpoint
ALTER TABLE "device_codes" ADD COLUMN "scopes" text[];--> statement-breakpoint
ALTER TABLE "device_codes" ADD COLUMN "token_days" integer;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "legacy_tokens_until" timestamp with time zone;