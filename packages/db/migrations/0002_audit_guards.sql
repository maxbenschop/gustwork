-- Database rules drizzle-kit can't express (formerly GUARDS_SQL, applied after every push).
--
-- audit_events is append-only (docs/audit-log.md): UPDATE and TRUNCATE are refused, and DELETE
-- is allowed only for rows past the minimum retention (the worker's purge) or when their
-- organization is being deleted (the cascade). The guard allows one day of slack over the
-- 365-day minimum so that clock skew between the worker and the database can't fail a purge.
create or replace function gustwork_audit_events_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if old.created_at < now() - interval '364 days' then return old; end if;
    if not exists (select 1 from organizations where id = old.organization_id) then return old; end if;
  end if;
  raise exception 'audit_events is append-only (docs/audit-log.md)' using errcode = 'insufficient_privilege';
end $$;

create or replace trigger audit_events_append_only
  before update or delete on audit_events
  for each row execute function gustwork_audit_events_guard();

create or replace trigger audit_events_no_truncate
  before truncate on audit_events
  for each statement execute function gustwork_audit_events_guard();
