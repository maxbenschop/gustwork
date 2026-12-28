CREATE TABLE "tracker_projects" (
	"tracker" text NOT NULL,
	"project" text NOT NULL,
	"workspace_id" uuid NOT NULL,
	"statuses" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tracker_projects_tracker_project_pk" PRIMARY KEY("tracker","project")
);
--> statement-breakpoint
ALTER TABLE "tracker_projects" ADD CONSTRAINT "tracker_projects_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;