import { AUDIT_ACTIONS, AUDIT_CATEGORIES, AUDIT_SOURCE_LABEL, auditRetentionDays } from "@gustwork/core";
import { businessUnits, teams, users, workspaces } from "@gustwork/db";
import { asc, eq, inArray } from "drizzle-orm";
import { Search } from "lucide-react";
import Link from "next/link";
import { ActorName } from "@/components/audit/ActorName";
import { ExportDialog } from "@/components/audit/ExportDialog";
import { LocalTime } from "@/components/audit/LocalTime";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { Time } from "@/components/Time";
import { filtersToParams, isFiltered, parseAuditFilters, type AuditFilters } from "@/lib/audit-filters";
import { auditActors, auditScopeFor, listAuditEvents, oldestAuditEvent, PAGE_SIZE } from "@/lib/audit-query";
import { currentUser, denial } from "@/lib/auth";
import { db } from "@/lib/db";

export const metadata = { title: "Audit log" };

const BASE = "/admin/audit";
/** "Payments", "Payments and Risk", "Payments, Risk and Cards". */
const listWords = (names: string[]) => (names.length < 2 ? (names[0] ?? "your business unit") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);
/** What a business unit admin's view holds (docs/audit-log.md, "Business unit admins"). */
const unitIntro = (names: string[]) =>
  names.length > 1
    ? `What people on the teams of ${listWords(names)} did, and changes to those units, their teams and workspaces.`
    : `What people on ${listWords(names)}'s teams did, and changes to ${listWords(names)}, its teams and workspaces.`;
const href = (f: AuditFilters, o: Partial<AuditFilters> = {}) => `${BASE}?${filtersToParams(f, { page: 1, ...o })}`;

export default async function AuditLogPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const me = await currentUser();
  // View audit log reads the whole log; a business unit's admin reads their units' events (gustwork#217).
  const scope = await auditScopeFor(me);
  if (!scope) return <NoAccess reason={(await denial("view_audit_log")) ?? "You can't open the audit log."} />;
  const units = scope.kind === "units" ? scope : null;
  const f = parseAuditFilters(await searchParams);
  const none = Promise.resolve([] as { id: string; name: string }[]);
  const [result, actors, people, teamRows, workspaceRows, oldest, unitRows] = await Promise.all([
    listAuditEvents(me.organizationId, f, scope),
    auditActors(me.organizationId, scope),
    db.select({ id: users.id }).from(users).where(eq(users.organizationId, me.organizationId)),
    units
      ? units.teamIds.length
        ? db.select({ id: teams.id, name: teams.name }).from(teams).where(inArray(teams.id, units.teamIds)).orderBy(asc(teams.name))
        : none
      : db.select({ id: teams.id, name: teams.name }).from(teams).where(eq(teams.organizationId, me.organizationId)).orderBy(asc(teams.name)),
    units
      ? units.workspaceIds.length
        ? db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(inArray(workspaces.id, units.workspaceIds)).orderBy(asc(workspaces.name))
        : none
      : db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).orderBy(asc(workspaces.name)),
    oldestAuditEvent(me.organizationId, scope),
    units ? db.select({ id: businessUnits.id, name: businessUnits.name }).from(businessUnits).where(inArray(businessUnits.id, units.unitIds)).orderBy(asc(businessUnits.name)) : none,
  ]);
  const unitNames = unitRows.map((u) => u.name);
  const current = new Set(people.map((p) => p.id));
  const retention = auditRetentionDays(process.env.GUSTWORK_AUDIT_RETENTION_DAYS);
  const filtered = isFiltered(f);
  const total = "timedOut" in result ? 0 : result.total;
  const exportParams = [...filtersToParams({ ...f, page: 1 }).entries()];

  return (
    <div className="page">
      <PageHeader
        title="Audit log"
        description={
          <>
            {units ? unitIntro(unitNames) : "Who changed what, and when."} Events are kept for {retention.toLocaleString("en")} days
            {oldest && (
              <>
                ; the oldest is from <Time date={oldest} mode="date" />
              </>
            )}
            .
          </>
        }
        actions={
          <div className="row" style={{ gap: 8 }}>
            {!units && (
              <Link href="/admin/audit/streaming" className="btn btn-md">
                Streaming
              </Link>
            )}
            <ExportDialog params={exportParams} count={total} />
          </div>
        }
      />

      <nav className="chips" aria-label="Event type">
        <Link href={href(f, { category: null, action: null })} className="chip" aria-current={!f.category ? "page" : undefined}>
          All
        </Link>
        {AUDIT_CATEGORIES.map((c) => (
          <Link key={c.id} href={href(f, { category: c.id, action: null })} className="chip" aria-current={f.category === c.id ? "page" : undefined}>
            {c.label}
          </Link>
        ))}
      </nav>

      <form method="get" action={BASE} className="audit-filters" role="search" aria-label="Filter events">
        {f.category && <input type="hidden" name="category" value={f.category} />}
        <label className="search audit-search">
          <Search size={15} strokeWidth={2} aria-hidden="true" />
          <span className="sr-only">Search</span>
          <input name="q" defaultValue={f.q} placeholder="Search by person, object or event ID" />
        </label>
        <label className="audit-filter">
          <span className="sr-only">Actor</span>
          <select name="actor" className="select" defaultValue={f.actor ?? ""}>
            <option value="">Any actor</option>
            {actors
              .filter((a) => a.id || a.kind === "system")
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((a) => (
                <option key={a.id ?? "system"} value={a.id ?? "system"}>
                  {a.name}
                  {a.id && !current.has(a.id) ? " (removed)" : ""}
                </option>
              ))}
          </select>
        </label>
        <label className="audit-filter">
          <span className="sr-only">Event</span>
          <select name="action" className="select" defaultValue={f.action ?? ""}>
            <option value="">Any event</option>
            {AUDIT_CATEGORIES.filter((c) => !f.category || c.id === f.category).map((c) => (
              <optgroup key={c.id} label={c.label}>
                {Object.entries(AUDIT_ACTIONS)
                  .filter(([, d]) => d.category === c.id)
                  .map(([id, d]) => (
                    <option key={id} value={id}>
                      {d.label}
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
        </label>
        {teamRows.length > 0 && (
          <label className="audit-filter">
            <span className="sr-only">Team</span>
            <select name="team" className="select" defaultValue={f.team ?? ""}>
              <option value="">Any team</option>
              {teamRows.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {workspaceRows.length > 0 && (
          <label className="audit-filter">
            <span className="sr-only">Workspace</span>
            <select name="workspace" className="select" defaultValue={f.workspace ?? ""}>
              <option value="">Any workspace</option>
              {workspaceRows.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="audit-range">
          <label className="audit-filter audit-date">
            <span className="faint">From</span>
            <input type="date" name="from" className="input" defaultValue={f.from ?? ""} aria-label="From date (UTC)" />
          </label>
          <label className="audit-filter audit-date">
            <span className="faint">To</span>
            <input type="date" name="to" className="input" defaultValue={f.to ?? ""} aria-label="To date (UTC)" />
          </label>
          <button className="btn btn-md">Apply</button>
          {filtered && (
            <Link href={BASE} className="btn btn-md btn-ghost">
              Clear filters
            </Link>
          )}
        </div>
      </form>

      {"timedOut" in result ? (
        <div className="banner" data-tone="bad" role="alert">
          <strong>The query timed out after 30 seconds.</strong> Narrow the date range.
        </div>
      ) : result.rows.length === 0 ? (
        <div className="empty" role="status">
          <strong>{filtered ? "No events match these filters." : units ? `No events in ${listWords(unitNames)} in the last 30 days.` : "No events in the last 30 days."}</strong>
          {filtered ? (
            <Link href={BASE} className="btn btn-md">
              Clear filters
            </Link>
          ) : (
            <p>Changes to people, roles, keys and settings, hand-offs and cancellations appear here.</p>
          )}
        </div>
      ) : (
        <>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Event</th>
                  <th>Actor</th>
                  <th>Target</th>
                  <th>Source</th>
                  <th className="num">Time</th>
                </tr>
              </thead>
              <tbody>
                {result.rows.map((e) => (
                  <tr key={e.id}>
                    <td>
                      <Link href={`${BASE}/${e.id}`} className="cell">
                        {e.summary}
                      </Link>
                    </td>
                    <td>
                      <ActorName event={e} removed={!!e.actorId && !current.has(e.actorId)} />
                    </td>
                    <td className="muted">{e.targetName ?? <span className="dim">None</span>}</td>
                    <td className="muted">{AUDIT_SOURCE_LABEL[e.source]}</td>
                    <td className="num muted" style={{ whiteSpace: "nowrap" }}>
                      <LocalTime iso={e.createdAt.toISOString()} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="row between table-foot">
            <span>
              {total === 1 ? "1 event" : `${total.toLocaleString("en")} events`}
              {total > PAGE_SIZE && `, showing ${((f.page - 1) * PAGE_SIZE + 1).toLocaleString("en")}–${Math.min(f.page * PAGE_SIZE, total).toLocaleString("en")}`}
            </span>
            {total > PAGE_SIZE && (
              <nav className="row" aria-label="Pages">
                {f.page > 1 && (
                  <Link href={href(f, { page: f.page - 1 })} className="btn">
                    Newer
                  </Link>
                )}
                {f.page * PAGE_SIZE < total && (
                  <Link href={href(f, { page: f.page + 1 })} className="btn">
                    Older
                  </Link>
                )}
              </nav>
            )}
          </div>
        </>
      )}
    </div>
  );
}
