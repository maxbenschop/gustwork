import { AUDIT_STREAM_LABEL, streamDestination } from "@gustwork/core";
import { auditStreamFailures, auditStreams, isHosted } from "@gustwork/db";
import { asc, desc, eq } from "drizzle-orm";
import Link from "next/link";
import { ConfirmDialog } from "@/components/Dialog";
import { ActionForm, SubmitButton } from "@/components/forms";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { Time } from "@/components/Time";
import { currentUser, denial } from "@/lib/auth";
import { db } from "@/lib/db";
import { addAuditStream, deleteAuditStream, retryStreamFailures, setAuditStreamEnabled, testAuditStream } from "./actions";
import { AddStreamDialog, TestStreamButton } from "./StreamControls";

export const metadata = { title: "Audit streaming" };

/**
 * Admin → Audit log → Streaming (HALL-68): where the audit log is copied to, whether it gets
 * there, and the deliveries that failed. Seeing it needs "View audit log"; changing it, the owner.
 */
export default async function AuditStreamingPage() {
  const blocked = await denial("view_audit_log");
  if (blocked) return <NoAccess reason={blocked} />;
  const [me, readOnly] = await Promise.all([currentUser(), denial("manage_organization")]);
  const [streams, failures] = await Promise.all([
    db.select().from(auditStreams).where(eq(auditStreams.organizationId, me.organizationId)).orderBy(asc(auditStreams.createdAt)),
    db.select().from(auditStreamFailures).where(eq(auditStreamFailures.organizationId, me.organizationId)).orderBy(desc(auditStreamFailures.createdAt)),
  ]);
  const failuresOf = (id: string) => failures.filter((f) => f.streamId === id);

  return (
    <div className="page page-read">
      <PageHeader
        kicker={<Link href="/admin/audit">Audit log</Link>}
        title="Streaming"
        description="Send every audit event to your SIEM or storage as it happens, as well as keeping it here."
        actions={<AddStreamDialog unavailable={readOnly} hosted={isHosted()} add={addAuditStream} />}
      />
      {readOnly && (
        <p className="form-note" style={{ marginBottom: 16 }}>
          {readOnly}
        </p>
      )}

      {streams.length === 0 ? (
        <p className="muted">
          No streams yet. Webhooks, Splunk, Datadog and syslog get each event within a minute; S3 and Google Cloud Storage get one JSON Lines file per hour. Changes to streams are recorded in the audit log.
        </p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Stream</th>
                <th scope="col">Destination</th>
                <th scope="col">Status</th>
                <th scope="col">Delivered</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {streams.map((s) => {
                const failed = failuresOf(s.id);
                return (
                  <tr key={s.id}>
                    <td>
                      <strong>{s.name}</strong>
                      <div className="faint">{AUDIT_STREAM_LABEL[s.kind]}</div>
                    </td>
                    <td className="code truncate" style={{ maxWidth: 280 }}>
                      {streamDestination(s.config)}
                    </td>
                    <td style={{ whiteSpace: "normal" }}>
                      {!s.enabled ? (
                        <Badge tone="neutral">Paused</Badge>
                      ) : s.failures > 0 ? (
                        <Badge tone="warn">Retrying</Badge>
                      ) : failed.length ? (
                        <Badge tone="bad">Some deliveries failed</Badge>
                      ) : (
                        <Badge tone="ok">On</Badge>
                      )}
                      {s.lastError && (s.failures > 0 || failed.length > 0) && (
                        <div className="faint">
                          {s.lastError}
                          {s.retryAt && s.failures > 0 && (
                            <>
                              {" "}
                              Next try <Time date={s.retryAt} />.
                            </>
                          )}
                        </div>
                      )}
                    </td>
                    <td>
                      {s.delivered.toLocaleString("en")}
                      {s.lastDeliveredAt && (
                        <div className="faint">
                          last <Time date={s.lastDeliveredAt} />
                        </div>
                      )}
                    </td>
                    <td className="row-actions">
                      {!readOnly && (
                        <div className="row end">
                          <TestStreamButton test={testAuditStream.bind(null, s.id)} />
                          <ActionForm action={setAuditStreamEnabled.bind(null, s.id, !s.enabled)} success={s.enabled ? "Stream paused" : "Stream resumed"}>
                            <SubmitButton className="btn btn-ghost" pendingLabel="Saving…">
                              {s.enabled ? "Pause" : "Resume"}
                            </SubmitButton>
                          </ActionForm>
                          <ConfirmDialog
                            trigger="Remove"
                            triggerClassName="btn btn-ghost"
                            title={`Remove ${s.name}?`}
                            consequences={<p>Events stop going to {streamDestination(s.config)}. What it already received stays there, and the audit log here is unchanged.</p>}
                            confirmLabel="Remove stream"
                            pendingLabel="Removing…"
                            successMessage="Stream removed"
                            action={deleteAuditStream.bind(null, s.id)}
                          />
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="table-foot">
        A paused stream picks up where it stopped when resumed. A delivery that keeps failing is tried again for about two hours, with longer waits each time, then listed below so the
        stream can move on.
      </p>

      <section className="section" aria-labelledby="failed-title">
        <div className="section-head">
          <h2 id="failed-title" className="section-title">
            Failed deliveries
          </h2>
        </div>
        {failures.length === 0 ? (
          <p className="muted">None. Every event was delivered, or is still being tried.</p>
        ) : (
          streams
            .filter((s) => failuresOf(s.id).length)
            .map((s) => {
              const failed = failuresOf(s.id);
              const events = failed.reduce((n, f) => n + f.eventIds.length, 0);
              return (
                <div key={s.id} className="card stack" style={{ gap: 8, marginBottom: 12 }}>
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <strong>
                      {s.name}: {events.toLocaleString("en")} {events === 1 ? "event" : "events"} in {failed.length} {failed.length === 1 ? "batch" : "batches"}
                    </strong>
                    {!readOnly && (
                      <div className="row">
                        <ActionForm action={retryStreamFailures.bind(null, s.id, false)} success="They'll be sent again within a minute">
                          <SubmitButton className="btn btn-md" pendingLabel="Queueing…">
                            Retry all
                          </SubmitButton>
                        </ActionForm>
                        <ConfirmDialog
                          trigger="Discard"
                          triggerClassName="btn btn-ghost"
                          title="Discard the failed deliveries?"
                          consequences={<p>{s.name} won't get these events. They stay in the audit log here, and you can still export them.</p>}
                          confirmLabel="Discard"
                          action={retryStreamFailures.bind(null, s.id, true)}
                        />
                      </div>
                    )}
                  </div>
                  <table className="table">
                    <thead>
                      <tr>
                        <th scope="col">Events from</th>
                        <th scope="col">To</th>
                        <th scope="col">Tries</th>
                        <th scope="col">Last error</th>
                      </tr>
                    </thead>
                    <tbody>
                      {failed.map((f) => (
                        <tr key={f.id}>
                          <td>
                            <Time date={f.fromAt} />
                          </td>
                          <td>
                            <Time date={f.toAt} />
                          </td>
                          <td>
                            {f.attempts}
                            {f.retryRequestedAt && <div className="faint">retry queued</div>}
                          </td>
                          <td className="muted" style={{ whiteSpace: "normal" }}>
                            {f.error}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            })
        )}
      </section>
    </div>
  );
}
