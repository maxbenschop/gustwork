import { FLAKY_LABEL, PLAN_LABEL } from "@gustwork/core";
import { trackerProjects, workspaces } from "@gustwork/db";
import { jiraConfig, linearConfig } from "@gustwork/trackers";
import { asc, eq } from "drizzle-orm";
import { Plus } from "lucide-react";
import { mapTrackerProject, unmapTrackerProject } from "./actions";
import { FormDialog } from "@/components/Dialog";
import { inVisibleWorkspaces } from "@/lib/access";
import { db } from "@/lib/db";
import { hostTerms } from "@/lib/code-host";

const KINDS = {
  linear: {
    name: "Linear",
    unit: "team",
    placeholder: "ENG",
    hint: "The team's key: the letters before the number in its issue keys (ENG-123).",
    defaults: { in_progress: "In Progress", in_review: "In Review", done: "Done" },
  },
  jira: {
    name: "Jira",
    unit: "project",
    placeholder: "PAY",
    hint: "The project's key: the letters before the number in its issue keys (PAY-456).",
    defaults: { in_progress: "In Progress", in_review: "In Review", done: "Done" },
  },
} as const;

type Kind = keyof typeof KINDS;

/**
 * Settings → Integrations: Linear and Jira (docs/issue-trackers.md). Both are connected with
 * environment variables, like Slack; here admins map teams and projects to workspaces and say
 * which workflow states Gustwork moves issues to. Anyone else sees the mappings of the workspaces they can open.
 */
export async function IssueTrackers({ readOnly, base }: { readOnly: string | null; base: string }) {
  const ht = await hostTerms();
  const visible = await inVisibleWorkspaces(workspaces.id);
  const [mappings, allWorkspaces] = await Promise.all([
    db.select({ m: trackerProjects, ws: { name: workspaces.name } }).from(trackerProjects).innerJoin(workspaces, eq(trackerProjects.workspaceId, workspaces.id)).where(visible).orderBy(asc(trackerProjects.project)),
    db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(visible).orderBy(asc(workspaces.name)),
  ]);
  const connected: Record<Kind, boolean> = { linear: !!linearConfig(), jira: !!jiraConfig() };

  const mapDialog = (kind: Kind) => {
    const k = KINDS[kind];
    return (
      <FormDialog
        trigger={
          <>
            <Plus size={14} strokeWidth={2.5} /> Map {k.unit}
          </>
        }
        title={`Map a ${k.name} ${k.unit}`}
        description={`Work started from this ${k.unit}'s issues runs in the workspace you pick, on its repository.`}
        unavailable={readOnly ?? (allWorkspaces.length ? null : "Create a workspace first.")}
        submitLabel={`Map ${k.unit}`}
        action={mapTrackerProject}
      >
        <input type="hidden" name="tracker" value={kind} />
        <label className="field">
          {k.name} {k.unit} key
          <input name="project" className="input code" placeholder={k.placeholder} required />
          <span className="hint">{k.hint}</span>
        </label>
        <label className="field">
          Workspace
          <select name="workspaceId" className="select" required>
            {allWorkspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
        <fieldset className="field">
          <legend>Move issues to these states (leave empty to leave them alone)</legend>
          <label className="field">
            When a run starts
            <input name="in_progress" className="input" placeholder={k.defaults.in_progress} defaultValue={k.defaults.in_progress} />
          </label>
          <label className="field">
            When {ht.changes} open
            <input name="in_review" className="input" placeholder={k.defaults.in_review} defaultValue={k.defaults.in_review} />
          </label>
          <label className="field">
            When they all merge
            <input name="done" className="input" placeholder={k.defaults.done} defaultValue={k.defaults.done} />
          </label>
        </fieldset>
      </FormDialog>
    );
  };

  return (
    <>
      {(Object.keys(KINDS) as Kind[]).map((kind) => {
        const k = KINDS[kind];
        const rows = mappings.filter((r) => r.m.tracker === kind);
        return (
          <section className="section" key={kind}>
            <div className="section-head">
              <div className="grow">
                <h2 className="section-title">{k.name}</h2>
                <p className="section-desc">
                  {connected[kind] ? (
                    <>
                      Connected. Add the <span className="code">{PLAN_LABEL}</span> label to plan, <span className="code">{FLAKY_LABEL}</span> to fix a flaky test, or comment{" "}
                      <span className="code">/gustwork plan</span>, <span className="code">/gustwork implement</span>, <span className="code">/gustwork fix</span> (a small change, as one pull request) or{" "}
                      <span className="code">/gustwork fix-flaky</span>.
                    </>
                  ) : (
                    `${k.name} isn't connected. Connect it to start work from ${k.name} issues.`
                  )}
                </p>
              </div>
              {connected[kind] && mapDialog(kind)}
            </div>

            {!connected[kind] && (
              <div>
                {kind === "linear" ? (
                  <ol className="instructions">
                    <li>
                      In Linear, sign in as the member Gustwork should act as (a dedicated account named Gustwork reads best), and create a personal API key under Settings → Account → Security &amp; access.
                    </li>
                    <li>
                      Under Settings → API → Webhooks, add a webhook to <span className="code">{base}/api/webhooks/linear</span> for <strong>Issues</strong> and <strong>Comments</strong>, and copy its signing secret.
                    </li>
                    <li>
                      Set <span className="code">GUSTWORK_LINEAR_API_KEY</span> and <span className="code">GUSTWORK_LINEAR_WEBHOOK_SECRET</span> on the web app and the worker, and restart both.
                    </li>
                    <li>Come back here and map teams to workspaces.</li>
                  </ol>
                ) : (
                  <ol className="instructions">
                    <li>Create an Atlassian account for Gustwork with access to the projects, and an API token for it at id.atlassian.com → Security → API tokens.</li>
                    <li>
                      As a Jira admin, under Settings → System → WebHooks, create a webhook to <span className="code">{base}/api/webhooks/jira</span> with a secret, for <strong>Issue created</strong>,{" "}
                      <strong>Issue updated</strong> and <strong>Comment created</strong>.
                    </li>
                    <li>
                      Set <span className="code">GUSTWORK_JIRA_URL</span> (https://&lt;site&gt;.atlassian.net), <span className="code">GUSTWORK_JIRA_EMAIL</span>, <span className="code">GUSTWORK_JIRA_API_TOKEN</span> and{" "}
                      <span className="code">GUSTWORK_JIRA_WEBHOOK_SECRET</span> on the web app and the worker, and restart both.
                    </li>
                    <li>Come back here and map projects to workspaces.</li>
                  </ol>
                )}
              </div>
            )}

            {connected[kind] &&
              (rows.length === 0 ? (
                <div className="empty">
                  <strong>{visible ? `No ${k.unit}s are mapped to your workspaces.` : `No ${k.unit}s mapped yet.`}</strong>
                  <p>Issues in unmapped {k.unit}s get a comment saying an admin needs to map them here.</p>
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{k.unit === "team" ? "Team" : "Project"}</th>
                        <th>Workspace</th>
                        <th>Moves issues to</th>
                        <th hidden={!!readOnly} />
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map(({ m, ws }) => (
                        <tr key={m.project}>
                          <td className="code" style={{ fontWeight: 500 }}>
                            {m.project}
                          </td>
                          <td>{ws.name}</td>
                          <td className="muted">{[m.statuses.in_progress, m.statuses.in_review, m.statuses.done].filter(Boolean).join(" → ") || "Nothing"}</td>
                          <td className="num" hidden={!!readOnly}>
                            <form action={unmapTrackerProject.bind(null, kind, m.project)}>
                              <button className="btn btn-ghost" aria-label={`Unmap ${m.project}`}>
                                Unmap
                              </button>
                            </form>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
          </section>
        );
      })}
    </>
  );
}
