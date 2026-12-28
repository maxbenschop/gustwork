import { AUDIT_SOURCE_LABEL, auditActionLabel, type StoredAuditEvent } from "@gustwork/core";
import { auditEvents, runs, users } from "@gustwork/db";
import { and, eq } from "drizzle-orm";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActorName } from "@/components/audit/ActorName";
import { LocalTime } from "@/components/audit/LocalTime";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { isUuid } from "@/lib/audit-filters";
import { auditScopeFor, auditScopeWhere } from "@/lib/audit-query";
import { currentUser, denial } from "@/lib/auth";
import { db } from "@/lib/db";

export const metadata = { title: "Audit event" };

/** Where a target lives in Gustwork, when it still exists there. */
async function targetHref(e: StoredAuditEvent): Promise<string | null> {
  if (!e.targetId || !isUuid(e.targetId) || /\.(deleted|removed)$/.test(e.action)) return null;
  if (e.targetType === "person") {
    const [u] = await db.select({ id: users.id }).from(users).where(and(eq(users.id, e.targetId), eq(users.organizationId, e.organizationId)));
    return u ? `/admin/people/members/${u.id}` : null;
  }
  if (e.targetType === "team") return `/admin/people/teams/${e.targetId}`;
  if (e.targetType === "role") return `/admin/people/roles/${e.targetId}`;
  if (e.targetType === "workspace") return `/w/${e.targetId}`;
  if (e.targetType === "run") return `/runs/${e.targetId}`;
  return null;
}

export default async function AuditEventPage({ params }: { params: Promise<{ eventId: string }> }) {
  const me = await currentUser();
  // A business unit's admin opens only their units' events; anything else is not found (gustwork#217).
  const scope = await auditScopeFor(me);
  if (!scope) return <NoAccess reason={(await denial("view_audit_log")) ?? "You can't open the audit log."} />;
  const { eventId } = await params;
  if (!isUuid(eventId)) notFound();
  const [row] = await db
    .select()
    .from(auditEvents)
    .where(and(eq(auditEvents.id, eventId), eq(auditEvents.organizationId, me.organizationId), auditScopeWhere(scope)));
  if (!row) notFound();
  const e = row as StoredAuditEvent;
  const runId = typeof e.data.runId === "string" && isUuid(e.data.runId) ? e.data.runId : null;
  const [link, actorStill, run] = await Promise.all([
    targetHref(e),
    e.actorId ? db.select({ id: users.id }).from(users).where(eq(users.id, e.actorId)) : Promise.resolve([{ id: null }]),
    runId ? db.select({ id: runs.id }).from(runs).where(eq(runs.id, runId)) : Promise.resolve([]),
  ]);
  const iso = e.createdAt.toISOString();

  return (
    <div className="page page-read">
      <PageHeader kicker={<Link href="/admin/audit">Audit log</Link>} title={e.summary} description={auditActionLabel(e.action)} />

      <dl className="summary">
        <div>
          <dt>Actor</dt>
          <dd>
            <ActorName event={e} removed={!!e.actorId && actorStill.length === 0} />
          </dd>
        </div>
        <div>
          <dt>Time</dt>
          <dd>
            <LocalTime iso={iso} seconds /> <span className="faint">({iso.replace("T", " ").slice(0, 19)} UTC)</span>
          </dd>
        </div>
        <div>
          <dt>Source</dt>
          <dd>{AUDIT_SOURCE_LABEL[e.source]}</dd>
        </div>
        <div>
          <dt>IP address</dt>
          <dd>{e.ip ?? <span className="faint">Unknown</span>}</dd>
        </div>
        <div>
          <dt>Event ID</dt>
          <dd>
            <code>{e.id}</code>
          </dd>
        </div>
      </dl>

      {e.targetName && (
        <section className="section">
          <div className="section-head">
            <h2 className="section-title">Target</h2>
          </div>
          <p>
            {link ? (
              <Link href={link} className="link">
                {e.targetName}
              </Link>
            ) : (
              e.targetName
            )}{" "}
            <span className="faint">({e.targetType})</span>
          </p>
          {run.length > 0 && (
            <p style={{ marginTop: 4 }}>
              <Link href={`/runs/${runId}`} className="link">
                Open the run&rsquo;s timeline
              </Link>
            </p>
          )}
        </section>
      )}

      {e.changes.length > 0 && (
        <section className="section">
          <div className="section-head">
            <h2 className="section-title">Changes</h2>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Field</th>
                  <th scope="col">Before</th>
                  <th scope="col">After</th>
                </tr>
              </thead>
              <tbody>
                {e.changes.map((c) => (
                  <tr key={c.field}>
                    <th scope="row" style={{ textAlign: "left", fontWeight: 500 }}>
                      {c.field}
                    </th>
                    <td>{c.before ?? <span className="dim">None</span>}</td>
                    <td>{c.after ?? <span className="dim">None</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="section">
        <h2 className="section-title">Raw event</h2>
        <p className="section-desc">
          Secrets are never stored. Keys keep only their last 4 characters.
        </p>
        {/* Rendered as text, never as HTML. */}
        <pre className="audit-json">
          {JSON.stringify(
            {
              id: e.id,
              time: iso,
              action: e.action,
              actor: { id: e.actorId, name: e.actorName, kind: e.actorKind },
              target: e.targetType ? { type: e.targetType, id: e.targetId, name: e.targetName } : null,
              changes: e.changes,
              data: e.data,
              source: e.source,
              ip: e.ip,
            },
            null,
            2,
          )}
        </pre>
      </section>
    </div>
  );
}
