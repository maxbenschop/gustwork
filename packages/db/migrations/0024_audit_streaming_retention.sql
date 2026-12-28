CREATE TABLE "audit_stream_failures" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT gustwork_insert_organization() NOT NULL,
	"stream_id" uuid NOT NULL,
	"event_ids" uuid[] NOT NULL,
	"from_at" timestamp with time zone NOT NULL,
	"to_at" timestamp with time zone NOT NULL,
	"attempts" integer NOT NULL,
	"error" text NOT NULL,
	"retry_requested_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "audit_stream_failures" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "audit_streams" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid DEFAULT gustwork_insert_organization() NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"config" jsonb NOT NULL,
	"secret_enc" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"cursor_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cursor_id" uuid,
	"failures" integer DEFAULT 0 NOT NULL,
	"retry_at" timestamp with time zone,
	"last_error" text,
	"last_delivered_at" timestamp with time zone,
	"delivered" bigint DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "audit_streams" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "model_call_bodies" (
	"call_id" bigint PRIMARY KEY NOT NULL,
	"organization_id" uuid DEFAULT gustwork_insert_organization() NOT NULL,
	"request" text NOT NULL,
	"response" text NOT NULL,
	"truncated" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "model_call_bodies" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "code_repos" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "retention" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "store_model_call_bodies" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "redaction" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "erased_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "audit_stream_failures" ADD CONSTRAINT "audit_stream_failures_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_stream_failures" ADD CONSTRAINT "audit_stream_failures_stream_id_audit_streams_id_fk" FOREIGN KEY ("stream_id") REFERENCES "public"."audit_streams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_streams" ADD CONSTRAINT "audit_streams_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_streams" ADD CONSTRAINT "audit_streams_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_call_bodies" ADD CONSTRAINT "model_call_bodies_call_id_model_calls_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."model_calls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_call_bodies" ADD CONSTRAINT "model_call_bodies_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_stream_failures_stream" ON "audit_stream_failures" USING btree ("stream_id","created_at");--> statement-breakpoint
CREATE INDEX "model_call_bodies_created" ON "model_call_bodies" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "messages_org_created" ON "messages" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "run_events_org_created" ON "run_events" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "audit_stream_failures" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "audit_streams" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "model_call_bodies" AS PERMISSIVE FOR ALL TO public USING (organization_id = gustwork_current_organization()) WITH CHECK (organization_id = gustwork_current_organization());--> statement-breakpoint
-- Erasure requests (HALL-68, docs/data.md): audit events stay, but the person's name, email and IP
-- in them are replaced with a pseudonym. The append-only guard (0002_audit_guards) allows that one
-- update: only inside a transaction that names, in `gustwork.audit_erasure`, a person of the same
-- organization whose erasure is already recorded (users.erased_at), and only to the descriptive
-- columns. Who did what, to which object, when and from where stays as it was.
create or replace function gustwork_audit_events_guard() returns trigger language plpgsql as $$
declare
  erased text := nullif(current_setting('gustwork.audit_erasure', true), '');
begin
  if tg_op = 'DELETE' then
    if old.created_at < now() - interval '364 days' then return old; end if;
    if not exists (select 1 from organizations where id = old.organization_id) then return old; end if;
  end if;
  if tg_op = 'UPDATE' and erased is not null
    and exists (select 1 from users u where u.id::text = erased and u.organization_id = old.organization_id and u.erased_at is not null)
    and new.id = old.id and new.organization_id = old.organization_id and new.action = old.action and new.category = old.category
    and new.actor_id is not distinct from old.actor_id and new.actor_kind = old.actor_kind
    and new.target_type is not distinct from old.target_type and new.target_id is not distinct from old.target_id
    and new.source = old.source and new.created_at = old.created_at
  then
    return new;
  end if;
  raise exception 'audit_events is append-only (docs/audit-log.md)' using errcode = 'insufficient_privilege';
end $$;
