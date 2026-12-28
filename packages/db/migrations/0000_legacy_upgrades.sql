-- Upgrades from before versioned migrations, once run by `pnpm db:push` (formerly UPGRADE_SQL).
-- On an empty database they only create pg_trgm; on one made by push they convert older
-- tables in place before 0001_baseline fills in the rest. Every block checks before it acts.
-- #71: the code search index uses trigram indexes. pg_trgm ships with Postgres and is a trusted
-- extension, so the database owner can create it.
create extension if not exists pg_trgm;

do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'notifications' and column_name = 'reason') then
    alter table notifications
      add column if not exists event text,
      add column if not exists events jsonb not null default '[]'::jsonb,
      add column if not exists tier text,
      add column if not exists group_key text,
      add column if not exists session_id uuid,
      add column if not exists run_id uuid,
      add column if not exists latest text,
      add column if not exists body text not null default '',
      add column if not exists count integer not null default 1,
      add column if not exists done_at timestamptz,
      add column if not exists snoozed_until timestamptz,
      add column if not exists email_at timestamptz,
      add column if not exists emailed_at timestamptz,
      add column if not exists slack_at timestamptz,
      add column if not exists slacked_at timestamptz,
      add column if not exists updated_at timestamptz not null default now();
    update notifications set
      event = case reason when 'mentioned' then 'mention' else 'reply' end,
      events = jsonb_build_array(case reason when 'mentioned' then 'mention' else 'reply' end),
      tier = 'updates',
      group_key = 'comment:' || coalesce(comment_id::text, id::text),
      latest = actor_name || case reason when 'mentioned' then ' mentioned you on "' else ' replied to your thread on "' end || title || '"',
      body = excerpt,
      updated_at = created_at;
    alter table notifications
      alter column event set not null,
      alter column tier set not null,
      alter column group_key set not null,
      alter column latest set not null,
      drop column reason,
      drop column actor_name,
      drop column excerpt;
  end if;
end $$;

-- #16: provider monthly budgets move from providers.monthly_budget_usd into budgets
-- (scope "provider"). Push would drop the column and lose them, so they are copied first.
-- Blocking, as before: the gateway still falls back to another model once one is spent.
-- Does nothing once the column is gone.
do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'providers' and column_name = 'monthly_budget_usd') then
    -- Constraint names match 0001_baseline's, so adopting this database adds no duplicates.
    create table if not exists budgets (
      id uuid primary key default gen_random_uuid() not null,
      organization_id uuid not null constraint budgets_organization_id_organizations_id_fk references organizations(id) on delete cascade,
      scope text not null,
      team_id uuid constraint budgets_team_id_teams_id_fk references teams(id) on delete cascade,
      provider_id uuid constraint budgets_provider_id_providers_id_fk references providers(id) on delete cascade,
      amount_usd integer not null,
      alert_at jsonb default '[80,100]'::jsonb not null,
      blocks boolean default false not null,
      notify_leads boolean default true not null,
      notify_admins boolean default false not null,
      slack_webhook_enc text,
      created_at timestamptz default now() not null
    );
    insert into budgets (organization_id, scope, provider_id, amount_usd, blocks, notify_leads, notify_admins)
    select (select id from organizations order by created_at limit 1), 'provider', p.id, p.monthly_budget_usd, true, false, true
    from providers p
    where p.monthly_budget_usd is not null
      and exists (select 1 from organizations)
      and not exists (select 1 from budgets b where b.scope = 'provider' and b.provider_id = p.id);
    alter table providers drop column monthly_budget_usd;
  end if;
end $$;

-- HALL-22: the requester's note moves out of plan_reviews.body into request_note, so a
-- re-request can't overwrite a reviewer's "Changes requested" comment. Rows still "requested"
-- only ever held the note in body. Does nothing once request_note exists.
do $$
begin
  if exists (select 1 from information_schema.tables where table_schema = current_schema() and table_name = 'plan_reviews')
     and not exists (select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'plan_reviews' and column_name = 'request_note') then
    alter table plan_reviews add column request_note text not null default '';
    update plan_reviews set request_note = body, body = '' where state = 'requested';
  end if;
end $$;
