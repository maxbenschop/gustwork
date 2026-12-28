import { DELETION_GRACE_DAYS, grantsOf, heldOrganizationSentence, holdsOf, isHosted } from "@gustwork/db";
import { Download } from "lucide-react";
import { notFound } from "next/navigation";
import { ConfirmDialog } from "@/components/Dialog";
import { ActionForm, SubmitButton } from "@/components/forms";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { Time } from "@/components/Time";
import { denial, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { deleteOrganization, endSupportAccess } from "./actions";

export const metadata = { title: "Organization" };

/**
 * Hosted only (HALL-54, docs/hosted.md section 6): when Gustwork support looked at the organization's
 * data, and leaving: export everything, then delete the organization. A self-hosted install owns
 * its database and has neither.
 */
export default async function OrganizationPage() {
  if (!isHosted()) notFound();
  const [org, readOnly] = await Promise.all([organization(), denial("manage_organization")]);
  const [grants, holds] = await Promise.all([grantsOf(db, org.id), holdsOf(db, org.id)]);
  const now = Date.now();
  const confirmText = org.slug ?? org.name;

  return (
    <div className="page page-narrow">
      <PageHeader title="Organization" description={`${org.name}${org.region ? `, data kept in ${org.region.toUpperCase()}` : ""}.`} />
      {readOnly && <p className="form-note" style={{ marginBottom: 16 }}>{readOnly}</p>}

      <section className="section" aria-labelledby="support-title">
        <div className="section-head">
          <h2 id="support-title" className="section-title">
            Support access
          </h2>
        </div>
        <p className="muted">
          Gustwork support can only look at your data for a support case, for a limited time, and read-only unless the case needs more. Each time they open access or look at
          something, it is in the audit log. You can end access early.
        </p>
        {grants.length === 0 ? (
          <p className="muted">Gustwork support has never had access to this organization.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Case</th>
                  <th>Who</th>
                  <th>Access</th>
                  <th>Until</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {grants.map((g) => {
                  const open = !g.endedAt && g.expiresAt.getTime() > now;
                  return (
                    <tr key={g.id}>
                      <td>
                        <strong>{g.caseRef}</strong>
                        <div className="faint">{g.reason}</div>
                      </td>
                      <td>{g.operatorEmail}</td>
                      <td>{g.access === "write" ? "Read and write" : "Read-only"}</td>
                      <td>
                        {open ? <Badge tone="warn">Open</Badge> : <Badge tone="neutral">{g.endedAt ? `Ended by ${g.endedBy ?? "support"}` : "Expired"}</Badge>}{" "}
                        <Time date={g.endedAt ?? g.expiresAt} />
                      </td>
                      <td>
                        {open && !readOnly && (
                          <ActionForm action={endSupportAccess.bind(null, g.id)} success="Support access ended">
                            <SubmitButton className="btn btn-sm" pendingLabel="Ending…">
                              End access
                            </SubmitButton>
                          </ActionForm>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="section" aria-labelledby="export-title">
        <div className="section-head">
          <h2 id="export-title" className="section-title">
            Export
          </h2>
        </div>
        <p className="muted">One JSON file with every plan and its versions, comments and reviews, every session and its messages, and the audit log.</p>
        {!readOnly && (
          <div>
            <a className="btn btn-md" href="/admin/organization/export" download>
              <Download size={14} strokeWidth={2.25} /> Export organization
            </a>
          </div>
        )}
      </section>

      <section className="section" aria-labelledby="delete-title">
        <div className="section-head">
          <h2 id="delete-title" className="section-title">
            Delete organization
          </h2>
        </div>
        <p className="muted">
          Everyone loses access at once. {DELETION_GRACE_DAYS} days later Gustwork deletes everything: plans, sessions, runs, code and docs indexes, repository snapshots and the audit
          log. Backups age out on the schedule in the data processing agreement.
        </p>
        <ConfirmDialog
          trigger="Delete organization"
          triggerClassName="btn btn-md btn-danger"
          unavailable={readOnly || (holds.length ? heldOrganizationSentence(holds.length) : null)}
          title={`Delete ${org.name}`}
          consequences={
            <>
              <p>Everyone loses access now and no new runs start. In {DELETION_GRACE_DAYS} days Gustwork deletes all of the organization&apos;s data. Until then, Gustwork support can undo this.</p>
              <p>Export first if you want to keep anything.</p>
            </>
          }
          confirmLabel="Delete organization"
          pendingLabel="Deleting…"
          typeToConfirm={confirmText}
          fields={{ confirm: confirmText }}
          action={deleteOrganization}
        />
      </section>
    </div>
  );
}
