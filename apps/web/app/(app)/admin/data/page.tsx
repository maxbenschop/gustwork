import { HOLD_KIND_LABEL, MAX_REDACTION_PATTERNS, RETENTION_INFO, RETENTION_KINDS, auditRetentionDays, effectiveRetention, MAX_RETENTION_DAYS, MIN_RETENTION_DAYS, retentionLabel } from "@gustwork/core";
import { auditEvents, legalHolds, users, workspaces } from "@gustwork/db";
import { and, asc, desc, eq, isNotNull, isNull } from "drizzle-orm";
import Link from "next/link";
import { ConfirmDialog } from "@/components/Dialog";
import { ActionForm, SubmitButton } from "@/components/forms";
import { PageHeader } from "@/components/PageHeader";
import { Time } from "@/components/Time";
import { denial, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { releaseLegalHold, setDataSettings, setRetention } from "./actions";
import { PlaceHoldDialog } from "./LegalHolds";

export const metadata = { title: "Data" };

/**
 * Admin → Data (HALL-68, docs/data.md): how long Gustwork keeps each kind of data, what it keeps of
 * model calls, what it redacts, legal holds (gustwork#223), and the people whose personal data was
 * erased. Owner only to change. What is on hold and why is for people who can place holds: the page is
 * open to everyone, the person on hold included (gustwork#417).
 */
export default async function DataPage() {
  const [org, readOnly] = await Promise.all([organization(), denial("manage_organization")]);
  const retention = effectiveRetention(org.retention);
  const [purges, erased, holds, workspaceRows, peopleRows] = await Promise.all([
    db
      .select({ id: auditEvents.id, data: auditEvents.data, summary: auditEvents.summary, createdAt: auditEvents.createdAt })
      .from(auditEvents)
      .where(and(eq(auditEvents.organizationId, org.id), eq(auditEvents.action, "data.purged")))
      .orderBy(desc(auditEvents.createdAt))
      .limit(10),
    db.select({ id: users.id, name: users.name, erasedAt: users.erasedAt }).from(users).where(and(eq(users.organizationId, org.id), isNotNull(users.erasedAt))).orderBy(desc(users.erasedAt)),
    readOnly ? Promise.resolve([]) : db.select().from(legalHolds).where(eq(legalHolds.organizationId, org.id)).orderBy(desc(legalHolds.createdAt)),
    readOnly ? Promise.resolve([]) : db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(eq(workspaces.organizationId, org.id)).orderBy(asc(workspaces.name)),
    // Removed people too: a hold often starts when someone leaves. Erased ones have nothing left to hold.
    readOnly ? Promise.resolve([]) : db.select({ id: users.id, name: users.name }).from(users).where(and(eq(users.organizationId, org.id), isNull(users.erasedAt))).orderBy(asc(users.name)),
  ]);

  return (
    <div className="page page-read">
      <PageHeader title="Data" description="How long Gustwork keeps what your organization does in it, and what it never keeps." />
      {readOnly && (
        <p className="form-note" style={{ marginBottom: 16 }}>
          {readOnly}
        </p>
      )}

      <section className="section" aria-labelledby="retention-title">
        <div className="section-head">
          <h2 id="retention-title" className="section-title">
            Retention
          </h2>
        </div>
        <p className="section-desc">
          Every night, data older than its period is deleted for good, and the audit log records how much went. Leave a period empty to keep that data until what it belongs to is deleted. The
          audit log itself is kept {auditRetentionDays(process.env.GUSTWORK_AUDIT_RETENTION_DAYS).toLocaleString("en")} days (
          <Link href="/admin/audit/streaming" className="link">
            stream it
          </Link>{" "}
          to keep it longer elsewhere).
        </p>
        <ActionForm action={setRetention} success="Retention saved" keepValues inlineError className="stack" style={{ gap: 12 }}>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Data</th>
                  <th scope="col">Keep for (days)</th>
                </tr>
              </thead>
              <tbody>
                {RETENTION_KINDS.map((k) => {
                  const info = RETENTION_INFO[k];
                  return (
                    <tr key={k}>
                      <td style={{ whiteSpace: "normal" }}>
                        <label htmlFor={`retention-${k}`} className="strong">
                          {info.label}
                        </label>
                        <div className="faint">
                          {info.description} Default: {retentionLabel(info.defaultDays).toLowerCase()}.
                        </div>
                      </td>
                      <td style={{ width: 160 }}>
                        <input
                          id={`retention-${k}`}
                          name={k}
                          type="number"
                          min={MIN_RETENTION_DAYS}
                          max={MAX_RETENTION_DAYS}
                          step={1}
                          className="input"
                          placeholder="Keep"
                          defaultValue={retention[k] ?? ""}
                          disabled={!!readOnly}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <label className="choice-row">
            <input type="checkbox" name="scopesLonger" defaultChecked={org.retentionScopesLonger} disabled={!!readOnly} />
            <span>
              <strong>Let business units and workspaces keep data longer</strong>
              <span className="hint" style={{ display: "block" }}>
                Off: a unit (People → Business units → Retention) or a workspace (Settings → Retention) can only set shorter periods than these. On: their own period replaces the
                organization&apos;s. Either way the strictest of a unit&apos;s and its workspace&apos;s applies.
              </span>
            </span>
          </label>
          {!readOnly && (
            <div className="row end">
              <SubmitButton pendingLabel="Saving…">Save retention</SubmitButton>
            </div>
          )}
        </ActionForm>
      </section>

      <section className="section" aria-labelledby="calls-title">
        <div className="section-head">
          <h2 id="calls-title" className="section-title">
            Model calls and redaction
          </h2>
        </div>
        <ActionForm action={setDataSettings} success="Saved" keepValues inlineError className="stack" style={{ gap: 12 }}>
          <label className="choice-row">
            <input type="checkbox" name="storeModelCallBodies" defaultChecked={org.storeModelCallBodies} disabled={!!readOnly} />
            <span>
              <strong>Store model call bodies</strong>
              <span className="hint" style={{ display: "block" }}>
                Off: Gustwork keeps only each call&apos;s metadata (model, tokens, cost, status, time), which usage and budgets need. On: it also keeps the first 256 KB of each request and
                response, redacted, for {retentionLabel(retention.model_call_bodies).toLowerCase()}. Applies to runs that start after the change.
              </span>
            </span>
          </label>
          <label className="choice-row">
            <input type="checkbox" name="cardNumbers" defaultChecked={org.redaction.cardNumbers ?? false} disabled={!!readOnly} />
            <span>
              <strong>Redact card numbers</strong>
              <span className="hint" style={{ display: "block" }}>
                Numbers of 13 to 19 digits that pass the card checksum. API keys, tokens and private keys are always redacted.
              </span>
            </span>
          </label>
          <label className="field">
            Your own patterns
            <textarea name="patterns" className="input code" rows={4} defaultValue={(org.redaction.patterns ?? []).join("\n")} placeholder={"CUST-\\d{6}\n\\b\\d{3}-\\d{2}-\\d{4}\\b"} disabled={!!readOnly} />
            <span className="hint">
              One regular expression per line (JavaScript syntax, case-sensitive), at most {MAX_REDACTION_PATTERNS}. Matches are replaced with [redacted] in stored messages, run events, model
              call bodies and gateway errors, from the next minute on. The agent reads messages as stored, so it gets them redacted too; what it sees in its sandbox isn&apos;t
              changed, and neither is data stored earlier.
            </span>
          </label>
          {!readOnly && (
            <div className="row end">
              <SubmitButton pendingLabel="Saving…">Save</SubmitButton>
            </div>
          )}
        </ActionForm>
      </section>

      <section className="section" aria-labelledby="holds-title">
        <div className="section-head">
          <h2 id="holds-title" className="section-title">
            Legal holds
          </h2>
          <PlaceHoldDialog workspaces={workspaceRows} people={peopleRows} unavailable={readOnly} />
        </div>
        <p className="section-desc">
          Held data is skipped by the nightly purge, and deleting it, its session or its workspace, or erasing the person, is refused{!readOnly && " with the reason below"} until the hold is released. Each
          purge records how much it kept.
        </p>
        {readOnly ? (
          <p className="muted">Only people who can place a legal hold see what is on hold.</p>
        ) : holds.length === 0 ? (
          <p className="muted">Nothing is on legal hold.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">On</th>
                  <th scope="col">Reason</th>
                  <th scope="col">Placed</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {holds.map((h) => (
                  <tr key={h.id}>
                    <td style={{ whiteSpace: "normal" }}>
                      <span className="faint">{HOLD_KIND_LABEL[h.kind]}</span> <span className="strong">{h.targetName}</span>
                    </td>
                    <td style={{ whiteSpace: "normal" }}>{h.reason}</td>
                    <td>
                      <Time date={h.createdAt} />
                      {h.placedByName && <span className="faint"> by {h.placedByName}</span>}
                    </td>
                    <td className="row-actions">
                      <ConfirmDialog
                        trigger="Release"
                        triggerClassName="btn btn-sm"
                        title={`Release the hold on ${h.targetName}?`}
                        consequences={
                          <p>
                            From the next nightly purge on, its data follows retention again and can be deleted. The audit log keeps that it was held, by whom and why.
                          </p>
                        }
                        confirmLabel="Release hold"
                        pendingLabel="Releasing…"
                        successMessage="Legal hold released"
                        action={releaseLegalHold.bind(null, h.id)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="section" aria-labelledby="erasure-title">
        <div className="section-head">
          <h2 id="erasure-title" className="section-title">
            Personal data requests
          </h2>
        </div>
        <p className="section-desc">
          Export or erase one person&apos;s data from their page under{" "}
          <Link href="/admin/people" className="link">
            People
          </Link>
          . Erasing needs them removed first. It replaces their name, email and IP address with a pseudonym everywhere, the audit log included, and keeps what they did.
        </p>
        {erased.length === 0 ? (
          <p className="muted">Nobody&apos;s personal data has been erased.</p>
        ) : (
          <ul className="plain-list">
            {erased.map((u) => (
              <li key={u.id}>
                {u.name}, erased <Time date={u.erasedAt!} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="section" aria-labelledby="purges-title">
        <div className="section-head">
          <h2 id="purges-title" className="section-title">
            Recent deletions
          </h2>
        </div>
        {purges.length === 0 ? (
          <p className="muted">Nothing has been deleted for retention yet.</p>
        ) : (
          <ul className="plain-list">
            {purges.map((p) => (
              <li key={p.id}>
                <Link href={`/admin/audit/${p.id}`} className="link">
                  <Time date={p.createdAt} />
                </Link>
                : {p.summary.replace(/^Deleted data past its retention: /, "")}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
