ALTER TABLE "runs" ADD COLUMN "held_for_review_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "teams" ADD COLUMN "review_cap" integer;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "review_cap" integer;--> statement-breakpoint
CREATE INDEX "runs_held_for_review" ON "runs" USING btree ("workspace_id","held_for_review_at") WHERE "runs"."held_for_review_at" is not null;