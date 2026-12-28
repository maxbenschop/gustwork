import { BUILTIN_VERSION, can, check } from "@gustwork/core";
import { evalCases, evalSets } from "@gustwork/db";
import { asc, eq } from "drizzle-orm";
import { Play, Plus } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ConfirmDialog, FormDialog } from "@/components/Dialog";
import { ModelSelect } from "@/components/ModelSelect";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { visibleWorkspaceIds } from "@/lib/access";
import { currentUser, denialIn, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { modelOptions } from "@/lib/policy";
import { isRunnable, reviewerOwner, reviewerRuns, reviewerVersionList, trustOf } from "@/lib/reviewer-evals";
import { ownership } from "@/lib/units";
import { EVAL_STATUS } from "../../evals/labels";
import { createReviewerVersion, deleteReviewer, promoteReviewer, startEval } from "../actions";
import { Time } from "@/components/Time";
import { hostTerms } from "@/lib/code-host";

const TABS = ["overview", "versions", "evals"] as const;
type Tab = (typeof TABS)[number];
const TAB_LABEL: Record<Tab, string> = { overview: "Overview", versions: "Versions", evals: "Evals" };

export async function generateMetadata({ params }: { params: Promise<{ name: string }> }) {
  return { title: `${(await params).name} reviewer` };
}

export default async function ReviewerPage({ params, searchParams }: { params: Promise<{ name: string }>; searchParams: Promise<{ tab?: string }> }) {
  const ht = await hostTerms();
  const [{ name }, query, me] = await Promise.all([params, searchParams, currentUser()]);
  if (!can(me, "view_workspaces")) return <NoAccess reason={check(me, "view_workspaces").reason} />;
  const [versions, owner, own] = await Promise.all([reviewerVersionList(name), reviewerOwner(name), ownership("manage_reviewers", me)]);
  // Another business unit's reviewer doesn't exist for people outside it.
  if (!versions || !own.sees(owner.unitId)) notFound();
  const tab: Tab = TABS.find((t) => t === query.tab) ?? "overview";
  const org = await organization();
  const [runs, sets, cases, models, readOnly, visible] = await Promise.all([
    reviewerRuns(name),
    db.select().from(evalSets).where(eq(evalSets.organizationId, org.id)).orderBy(asc(evalSets.name)),
    db.select({ evalSetId: evalCases.evalSetId, workspaceId: evalCases.workspaceId, status: evalCases.status, type: evalCases.type, culprit: evalCases.culprit }).from(evalCases),
    // An eval has no workspace, so the person's own teams decide which models they may pick.
    modelOptions(me, null, "review").then((m) => m.options),
    denialIn("manage_reviewers", owner),
    visibleWorkspaceIds(),
  ]);
  // Evals use the organization's eval sets and budget, so they stay with the role, whoever owns the reviewer.
  const evalDenied = owner.unitId ? await denialIn("manage_reviewers", {}) : readOnly;
  const live = versions.find((v) => v.live)!;
  // Saved in Gustwork, not a preset file: it has no Built-in version and can be deleted.
  const saved = !versions.some((v) => v.key === BUILTIN_VERSION);
  const trust = trustOf(live.key, runs);
  const runnable = (setId: string) => cases.filter((c) => c.evalSetId === setId && isRunnable(c)).length;
  // An eval sends every diff in the set to a model, so whoever starts it can open all their workspaces (startEval).
  const mayRun = (setId: string) => visible === null || cases.every((c) => c.evalSetId !== setId || visible.includes(c.workspaceId));
  const usable = sets.filter((s) => runnable(s.id) > 0 && mayRun(s.id));
  const setName = (id: string) => sets.find((s) => s.id === id)?.name ?? "Deleted set";

  const runDialog =
    usable.length === 0 || models.length === 0 ? (
      <Link href={models.length === 0 ? "/admin/models" : "/admin/evals"} className="btn btn-md btn-primary">
        {models.length === 0 ? "Add a model to run evals" : "Build an eval set"}
      </Link>
    ) : (
      <FormDialog
        trigger={
          <>
            <Play size={14} strokeWidth={2.5} /> Run eval
          </>
        }
        unavailable={evalDenied && `${evalDenied.replace(/\.$/, "")}. Admins run evals and promote reviewers.`}
        title={`Run an eval of ${name}`}
        description={`Each ${ht.change} is replayed as it was at its own head commit, once per version. Nothing is posted to ${ht.name}.`}
        submitLabel="Run eval"
        pendingLabel="Starting…"
        action={startEval.bind(null, name)}
      >
        <label className="field">
          Eval set
          <select name="evalSetId" className="select" style={{ width: "100%" }} required>
            {usable.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({runnable(s.id)} {runnable(s.id) === 1 ? ht.abbr : ht.abbrs})
              </option>
            ))}
          </select>
        </label>
        <fieldset className="choice">
          <legend>Versions to compare (up to 3)</legend>
          {versions.map((v) => (
            <label key={v.key} className="perm-row">
              <input type="checkbox" name="versions" value={v.key} defaultChecked={v.live || v === versions.at(-1)} />
              <span>
                <strong>
                  {v.label}
                  {v.live ? " (live, the baseline)" : ""}
                </strong>
                {v.note && <span className="hint">{v.note}</span>}
              </span>
            </label>
          ))}
        </fieldset>
        <label className="field">
          Model
          <ModelSelect options={models} />
          <span className="hint">
            Reviews run three at a time and take about 20 seconds each, so 48 {ht.abbrs} and 2 versions take about 11 minutes. The model calls show in Usage
            and count towards the organization&rsquo;s budget.
          </span>
        </label>
      </FormDialog>
    );

  const newVersion = (
    <FormDialog
      trigger={
        <>
          <Plus size={14} strokeWidth={2.5} /> New version
        </>
      }
      triggerClassName="btn btn-md"
      unavailable={readOnly}
      title={`New version of ${name}`}
      description="Starts from the live prompt. Saving doesn't change real reviews until you promote it."
      submitLabel="Save version"
      pendingLabel="Saving…"
      successMessage="Version saved"
      action={createReviewerVersion.bind(null, name)}
    >
      <label className="field">
        Prompt
        <textarea name="prompt" className="textarea code" rows={14} defaultValue={live.prompt} required />
      </label>
      <label className="field">
        What changed
        <input name="note" className="input" placeholder="Asks for currency handling explicitly" />
      </label>
    </FormDialog>
  );

  return (
    <div className="page">
      <PageHeader
        kicker={<Link href="/admin/reviewers">Reviewers</Link>}
        title={
          <span className="row" style={{ gap: 12 }}>
            <span className="code" style={{ fontSize: "inherit" }}>
              {name}
            </span>
            <Badge tone={trust.tone}>{trust.label}</Badge>
          </span>
        }
        actions={
          <>
            {tab === "versions" && newVersion}
            {runDialog}
          </>
        }
      />
      <nav className="tabs" aria-label="Reviewer">
        {TABS.map((t) => (
          <Link key={t} href={`/admin/reviewers/${name}?tab=${t}`} className="tab" aria-current={t === tab ? "page" : undefined}>
            {TAB_LABEL[t]}
          </Link>
        ))}
      </nav>

      {tab === "overview" && (
        <div className="two-col">
          <section className="stack">
            <h2 className="section-sub">Live prompt</h2>
            <pre className="prompt">{live.prompt}</pre>
          </section>
          <div className="stack">
            <dl className="details card">
              <div>
                <dt>Owner</dt>
                <dd>{owner.unitId ? `${own.ownerName(owner.unitId)}: offered only in its workspaces` : "Organization"}</dd>
              </div>
              <div>
                <dt>Current version</dt>
                <dd>{live.label}</dd>
              </div>
              <div>
                <dt>Trust</dt>
                <dd>{trust.label}</dd>
              </div>
              <div>
                <dt>Versions</dt>
                <dd>{versions.length}</dd>
              </div>
              <div>
                <dt>Evals run</dt>
                <dd>{runs.length}</dd>
              </div>
            </dl>
            {saved && (
              <div>
                <ConfirmDialog
                  trigger="Delete reviewer"
                  triggerClassName="btn btn-ghost btn-danger-quiet"
                  unavailable={readOnly}
                  title={`Delete ${name}?`}
                  consequences={
                    <>
                      <p>
                        {name} and its {versions.length} {versions.length === 1 ? "version" : "versions"} are deleted. Workspaces and team defaults that list it stop running
                        it from the next review.
                      </p>
                      <p>Past reviews and eval results are kept. This can&rsquo;t be undone.</p>
                    </>
                  }
                  confirmLabel="Delete reviewer"
                  pendingLabel="Deleting…"
                  successMessage={`${name} deleted`}
                  action={deleteReviewer.bind(null, name)}
                />
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "versions" && (
        <>
          <p className="muted" style={{ marginBottom: 12 }}>
            Real reviews use the live version. Run an eval of a new version against it before you promote.
          </p>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Version</th>
                  <th>What changed</th>
                  <th>Created</th>
                  <th>Prompt</th>
                  <th hidden={!!readOnly}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {versions.map((v) => (
                  <tr key={v.key}>
                    <td>
                      <span className="row">
                        <span className="strong">{v.label}</span>
                        {v.live && <Badge tone="ok">Live</Badge>}
                      </span>
                    </td>
                    <td className="muted">{v.note || <span className="dim">No note</span>}</td>
                    <td className="muted">{v.createdAt ? <Time date={v.createdAt} /> : <span className="dim">Shipped with Gustwork</span>}</td>
                    <td className="wrap">
                      <details>
                        <summary className="link">Show prompt</summary>
                        <pre className="prompt">{v.prompt}</pre>
                      </details>
                    </td>
                    <td className="row-actions" hidden={!!readOnly}>
                      {!v.live && (
                        <FormDialog
                          trigger={`Promote ${v.label}`}
                          triggerClassName="btn btn-ghost"
                          title={`Promote ${v.label} of ${name}?`}
                          description={`Real reviews use ${v.label} instead of ${live.label} from the next run. Run an eval first to see what it catches and how much noise it adds. You can promote ${live.label} again at any time.`}
                          submitLabel={`Promote ${v.label}`}
                          pendingLabel="Promoting…"
                          successMessage={`${v.label} is now live`}
                          action={promoteReviewer.bind(null, name, v.key)}
                        >
                          {null}
                        </FormDialog>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {readOnly && <p className="table-foot">Ask a workspace admin to promote reviewers.</p>}
        </>
      )}

      {tab === "evals" &&
        (runs.length === 0 ? (
          <div className="empty">
            <strong>No evals of this reviewer yet</strong>
            <p>Run one to see what each version catches on your past incidents, and how much noise it adds on clean {ht.changes}.</p>
            {runDialog}
          </div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Started</th>
                  <th>Eval set</th>
                  <th>Versions</th>
                  <th>Model</th>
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
                    <td>{setName(r.evalSetId)}</td>
                    <td>{r.versions.map((v) => v.label).join(" vs ")}</td>
                    <td className="code muted">{r.model}</td>
                    <td>
                      <Badge tone={EVAL_STATUS[r.status].tone}>{r.status === "running" ? `Replaying ${r.done} of ${r.total}` : EVAL_STATUS[r.status].label}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
    </div>
  );
}
