ALTER TABLE "azure_devops_connections" ADD COLUMN "scope_path" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "bitbucket_connections" ADD COLUMN "scope_path" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "gitlab_connections" ADD COLUMN "scope_path" text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "azure_devops_connections_org_scope" ON "azure_devops_connections" USING btree ("organization_id","scope_path");--> statement-breakpoint
CREATE UNIQUE INDEX "bitbucket_connections_org_scope" ON "bitbucket_connections" USING btree ("organization_id","scope_path");--> statement-breakpoint
CREATE UNIQUE INDEX "gitlab_connections_org_scope" ON "gitlab_connections" USING btree ("organization_id","scope_path");