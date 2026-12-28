ALTER TABLE "organizations" ADD COLUMN "branch_cleanup_days" integer;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "branches_cleaned_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "runs_branch_cleanup" ON "runs" USING btree ("finished_at") WHERE "runs"."status" in ('failed', 'cancelled') and "runs"."branch" is not null and "runs"."branches_cleaned_at" is null;