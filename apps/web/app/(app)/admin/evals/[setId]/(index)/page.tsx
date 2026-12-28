import { can, check, smallSetWarning } from "@gustwork/core";
import { evalRuns, evalSets, workspaces } from "@gustwork/db";
import { asc, desc, eq } from "drizzle-orm";
import { Plus } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AutoRefresh } from "@/components/AutoRefresh";
import { ConfirmDialog, FormDialog } from "@/components/Dialog";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { inVisibleWorkspaces } from "@/lib/access";
import { currentUser, denial } from "@/lib/auth";
import { db } from "@/lib/db";
import { evalCasesFor, IMPORT_STUCK_MS } from "@/lib/reviewer-evals";
import { addEvalCases, deleteEvalSet, reimportEvalCase, removeEvalCase } from "../../../reviewers/actions";
import { CASE_TYPE, EVAL_STATUS, plural } from "../../labels";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Time } from "@/components/Time";
import { hostTerms } from "@/lib/code-host";

export const metadata = { title: "Eval set" };

const UUID = /^[0-9a-f-]{36}$/i;

export default async function EvalSetPage({ params }: { params: Promise<{ setId: string }> }) {
  const ht = await hostTerms();
  const [{ setId }, me] = await Promise.all([params, currentUser()]);
  if (!can(me, "view_workspaces")) return <NoAccess reason={check(me, "view_workspaces").reason} />;
  if (!UUID.test(setId)) notFound();
  const [set] = await db.select().from(evalSets).where(eq(evalSets.id, setId));
  if (!set) notFound();
  const [{ cases, hidden }, repos, runs, readOnly] = await Promise.all([
    evalCasesFor(setId),
    db.select({ id: workspaces.id, name: workspaces.name, repo: workspaces.repo }).from(workspaces).where(await inVisibleWorkspaces(workspaces.id)).orderBy(asc(workspaces.name)),
    db.select().from(evalRuns).where(eq(evalRuns.evalSetId, setId)).orderBy(desc(evalRuns.createdAt)).limit(10),
    denial("manage_reviewers"),
  ]);
  const now = Date.now();
  const repoOf = (id: string) => repos.find((r) => r.id === id)?.repo ?? "";
  // The whole set, also what comes from workspaces this person can't open: an eval replays all of it.
  const total = cases.length + hidden.length;
  const incidents = [...cases, ...hidden].filter((c) => c.type === "incident").length;
  const clean = total - incidents;
  const unmarked = cases.filter((c) => c.type === "incident" && c.status === "ready" && !c.culprit).length;
  const notes = [
    smallSetWarning(incidents),
    incidents > 0 && clean < incidents * 2 ? `Aim for twice as many clean as incident ${ht.abbrs} to measure noise: ${incidents * 2 - clean} more clean ${incidents * 2 - clean === 1 ? ht.abbr : ht.abbrs}.` : null,
    unmarked > 0 ? `${plural(unmarked, `incident ${ht.abbr} needs`, `incident ${ht.abbrs} need`)} a culprit before an eval can score ${unmarked === 1 ? "it" : "them"}.` : null,
  ].filter(Boolean);

  const dialog =
    repos.length === 0 ? (
      <Link href="/" className="btn btn-md btn-primary">
        Create a workspace first
      </Link>
    ) : (
      <FormDialog
        trigger={
          <>
            <Plus size={14} strokeWidth={2.5} /> Add {ht.abbrs}
          </>
        }
        unavailable={readOnly}
        title={`Add ${ht.changes}`}
        description={`Gustwork fetches each ${ht.change} as it was at its head commit. For incident ${ht.abbrs} you then mark the lines that caused the problem.`}
        submitLabel={`Add ${ht.abbrs}`}
        pendingLabel="Adding…"
        successMessage={`${ht.Changes} added. Gustwork is importing them.`}
        action={addEvalCases.bind(null, set.id)}
      >
        <label className="field">
          Repository
          <select name="workspaceId" className="select" style={{ width: "100%" }} required>
            {repos.map((r) => (
              <option key={r.id} value={r.id}>
                {r.repo}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          {ht.Changes}
          <textarea name="prs" className="textarea code" rows={4} placeholder={`4821\n4907\n${ht.name === "GitLab" ? "https://gitlab.com/acme/api/-/merge_requests/5012" : ht.name === "Bitbucket" ? "https://bitbucket.org/acme/api/pull-requests/5012" : ht.name === "Azure DevOps" ? "https://dev.azure.com/acme/Payments/_git/api/pullrequest/5012" : "https://github.com/acme/api/pull/5012"}`} required />
          <span className="hint">Numbers or URLs, one per line or separated by commas.</span>
        </label>
        <fieldset className="choice">
          <legend>These {ht.changes}</legend>
          <label className="choice-row">
            <input type="radio" name="type" value="incident" defaultChecked />
            <span>
              <strong>Caused an incident</strong>
              <span className="muted">A good review should have flagged them. Reverted {ht.changes} are a good place to start.</span>
            </span>
          </label>
          <label className="choice-row">
            <input type="radio" name="type" value="clean" />
            <span>
              <strong>Are clean</strong>
              <span className="muted">Nothing went wrong. Comments on these show how much noise a reviewer adds.</span>
            </span>
          </label>
        </fieldset>
        <label className="field">
          Incident link (optional)
          <input name="incidentUrl" type="url" className="input" placeholder="https://incidents.acme.com/1042" />
        </label>
      </FormDialog>
    );

  return (
    <div className="page">
      <AutoRefresh active={cases.some((c) => c.status === "importing") || runs.some((r) => r.status === "queued" || r.status === "running")} />
      <PageHeader
        kicker={<Link href="/admin/evals">Eval sets</Link>}
        title={set.name}
        description={`${plural(incidents, `incident ${ht.abbr}`)} and ${plural(clean, `clean ${ht.abbr}`)}. Run an eval from a reviewer's page.`}
        actions={
          <>
            {!readOnly && (
              <ConfirmDialog
                trigger="Delete set"
                triggerClassName="btn btn-md"
                title={`Delete ${set.name}?`}
                consequences={
                  <>
                    <p>
                      Its {plural(total, `${ht.change}`)}, the culprits marked on them, and the results of every eval run on this set are deleted.
                    </p>
                    <p>This can&rsquo;t be undone. The {ht.changes} on {ht.name} are not touched.</p>
                  </>
                }
                typeToConfirm={set.name}
                confirmLabel="Delete eval set"
                pendingLabel="Deleting…"
                action={deleteEvalSet.bind(null, set.id)}
              />
            )}
            {dialog}
          </>
        }
      />
      {total === 0 ? (
        <div className="empty">
          <strong>No {ht.changes} in this set yet</strong>
          <p>Add {ht.abbrs} that caused incidents, and some clean ones, to see what each reviewer catches.</p>
          {dialog}
        </div>
      ) : (
        <>
          {notes.length > 0 && (
            <ul className="notes">
              {notes.map((n) => (
                <li key={n as string}>{n}</li>
              ))}
            </ul>
          )}
          <div className="table-wrap" hidden={cases.length === 0}>
            <table className="table">
              <thead>
                <tr>
                  <th>{ht.Change}</th>
                  <th>Type</th>
                  <th>Incident</th>
                  <th>Repo</th>
                  <th>Culprit</th>
                  <th hidden={!!readOnly}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {cases.map((c) => (
                  <tr key={c.id}>
                    <td className="wrap">
                      {c.status === "ready" ? (
                        <Link href={`/admin/evals/${set.id}/cases/${c.id}`} className="cell">
                          {ht.sigil}{c.prNumber} {c.title}
                        </Link>
                      ) : (
                        <span className="strong">{ht.sigil}{c.prNumber}</span>
                      )}
                      {c.status === "importing" && <span className="muted"> Importing…</span>}
                      {c.status === "failed" && <div className="warn-note">{c.error}</div>}
                    </td>
                    <td>
                      <Badge tone={CASE_TYPE[c.type].tone}>{CASE_TYPE[c.type].label}</Badge>
                    </td>
                    <td>
                      {c.incidentUrl ? (
                        <a href={c.incidentUrl} className="link" target="_blank" rel="noreferrer">
                          Incident
                        </a>
                      ) : (
                        <span className="dim">None</span>
                      )}
                    </td>
                    <td className="code muted">{repoOf(c.workspaceId)}</td>
                    <td className="wrap">
                      {c.culprit ? (
                        <span title={`${c.culprit.path}:${c.culprit.startLine}`}>{c.culprit.note}</span>
                      ) : c.type === "clean" ? (
                        <span className="dim">Not needed</span>
                      ) : c.status === "ready" ? (
                        <Link href={`/admin/evals/${set.id}/cases/${c.id}`} className="link">
                          Mark the culprit
                        </Link>
                      ) : (
                        <span className="dim">Not marked</span>
                      )}
                    </td>
                    <td className="row-actions" hidden={!!readOnly}>
                      <div className="row end">
                        {(c.status !== "importing" || now - c.createdAt.getTime() > IMPORT_STUCK_MS) && (
                          <ActionForm action={reimportEvalCase.bind(null, c.id)} success={`Importing ${ht.sigil}${c.prNumber} again`}>
                            <SubmitButton className="btn btn-ghost">Re-import</SubmitButton>
                          </ActionForm>
                        )}
                        <ConfirmDialog
                          trigger="Remove"
                          triggerClassName="btn btn-ghost btn-danger-quiet"
                          title={`Remove ${ht.sigil}${c.prNumber} from ${set.name}?`}
                          consequences={
                            <p>
                              The {ht.change}{c.culprit ? ", its marked culprit" : ""} and its results in past evals of this set are deleted, so those evals&rsquo; figures change. You can add the {ht.change} again, but
                              {c.type === "incident" ? " its culprit has to be marked again and" : ""} past results don&rsquo;t come back.
                            </p>
                          }
                          confirmLabel={`Remove ${ht.change}`}
                          pendingLabel="Removing…"
                          successMessage={`${ht.sigil}${c.prNumber} removed`}
                          action={removeEvalCase.bind(null, c.id)}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {hidden.length > 0 && (
            <p className={cases.length ? "table-foot" : "muted"}>
              {plural(hidden.length, `${cases.length ? "more " : ""}${ht.abbr} is`, `${cases.length ? "more " : ""}${ht.abbrs} are`)} from workspaces you can&rsquo;t open.
            </p>
          )}
        </>
      )}

      {runs.length > 0 && (
        <section className="section">
          <div className="section-head">
            <h2 className="section-title">Recent evals</h2>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Started</th>
                  <th>Reviewer</th>
                  <th>Versions</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link href={`/admin/evals/runs/${r.id}`} className="cell">
                        <Time date={r.createdAt} />
                      </Link>
                    </td>
                    <td className="code">{r.reviewer}</td>
                    <td>{r.versions.map((v) => v.label).join(" vs ")}</td>
                    <td>
                      <Badge tone={EVAL_STATUS[r.status].tone}>{r.status === "running" ? `Replaying ${r.done} of ${r.total}` : EVAL_STATUS[r.status].label}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
