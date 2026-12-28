import { checkBlueprint, REPO_BLUEPRINTS_DIR, usesAgent, type Blueprint, type CodeHostTerms } from "@gustwork/core";
import { workspaceBlueprints, type workspaces } from "@gustwork/db";
import { asc, eq } from "drizzle-orm";
import { CircleX, RefreshCw, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { refreshBlueprints, runRepoBlueprint } from "@/app/actions";
import { BlueprintSteps } from "@/components/BlueprintSteps";
import { ActionForm, SubmitButton } from "@/components/forms";
import { ModelSelect } from "@/components/ModelSelect";
import { Badge } from "@/components/StatusPill";
import { Time } from "@/components/Time";
import { Unavailable } from "@/components/Unavailable";
import { currentUser, denial } from "@/lib/auth";
import { hostTerms, notConnected } from "@/lib/code-host";
import { db } from "@/lib/db";
import type { ModelOption } from "@/lib/models";
import { environmentOptions } from "@/lib/policy";

const useLabels = (t: CodeHostTerms): Record<Blueprint["use"], string> => ({ research: "Research", plan: "Plan", implement: "Implements", review: `Reviews ${t.abbrs}` });

/** The blueprints a team keeps in the workspace's repository, as of the last sync. `reviewModels` are for the ones that only review. */
export async function BlueprintsTab({ ws, models, reviewModels }: { ws: typeof workspaces.$inferSelect; models: ModelOption[]; reviewModels: ModelOption[] }) {
  const t = await hostTerms(ws);
  const USE_LABEL = useLabels(t);
  const [rows, envs, noSessions, noPlan, noReview, noHandoff, unconnected] = await Promise.all([
    db.select().from(workspaceBlueprints).where(eq(workspaceBlueprints.workspaceId, ws.id)).orderBy(asc(workspaceBlueprints.path)),
    // Only the environments this workspace's team may use, like every other run picker.
    currentUser().then((me) => environmentOptions(me, ws)),
    denial("start_sessions"),
    denial("write_plans"),
    denial("review_pull_requests"),
    denial("hand_off"),
    notConnected(ws),
  ]);
  const deniedFor: Record<Blueprint["use"], string | null> = { research: noSessions, plan: noPlan, review: noReview, implement: noHandoff };
  const defaultEnv = envs.find((e) => e.isDefault) ?? envs[0];

  return (
    <div className="stack" style={{ gap: 28 }}>
      <div className="row between">
        <p className="muted" style={{ margin: 0 }}>
          Your team&apos;s own workflows, from <span className="code">{REPO_BLUEPRINTS_DIR}/</span> on <span className="code">{ws.baseBranch}</span>.{" "}
          {ws.blueprintsSyncedAt ? (
            <>
              Read <Time date={ws.blueprintsSyncedAt} />.
            </>
          ) : (
            "Not read yet."
          )}{" "}
          The built-in ones are on the{" "}
          <Link href="/admin/blueprints" className="link">
            Blueprints page
          </Link>
          .
        </p>
        {noSessions ? (
          <Unavailable reason={noSessions} className="btn btn-md">
            <RefreshCw size={14} /> Refresh
          </Unavailable>
        ) : (
          <ActionForm action={refreshBlueprints.bind(null, ws.id)} success="Reading the repository's blueprints. This takes a moment.">
            <SubmitButton className="btn btn-md" pendingLabel="Refreshing…">
              <RefreshCw size={14} /> Refresh
            </SubmitButton>
          </ActionForm>
        )}
      </div>

      {ws.blueprintsSyncError && (
        <div className="banner" data-tone="warn" role="alert" style={{ marginBottom: 0 }}>
          <TriangleAlert size={18} />
          <div>
            <strong>Couldn&apos;t read the repository&apos;s blueprints</strong>
            <pre>{ws.blueprintsSyncError}</pre>
          </div>
        </div>
      )}

      {rows.length === 0 ? (
        <div className="empty">
          <strong>No blueprints in this repository</strong>
          <p>
            Add YAML files to <span className="code">{REPO_BLUEPRINTS_DIR}/</span> and refresh. See docs/blueprints.md for the format and examples.
          </p>
        </div>
      ) : (
        rows.map((row) => {
          // Re-check on display: the stored copy may predate a stricter Gustwork.
          const res = row.problems.length ? null : checkBlueprint(row.source, { origin: "repo" });
          const bp = res?.ok ? res.blueprint : null;
          const problems = res && !res.ok ? res.problems : row.problems;
          const denied = bp ? (deniedFor[bp.use] ?? unconnected) : null;
          const options = bp && !usesAgent(bp) ? reviewModels : models;
          return (
            <section key={row.id}>
              <div className="row between" style={{ marginBottom: 2 }}>
                <h2 className="section-title">
                  {row.name ?? row.path.split("/").pop()}{" "}
                  {bp && <Badge tone="neutral">{USE_LABEL[bp.use]}</Badge>} {bp?.owner && <Badge tone="info">Owned by {bp.owner}</Badge>}
                  {!bp && <Badge tone="bad">Invalid</Badge>}
                </h2>
                <span className="faint code">{row.path}</span>
              </div>
              {bp ? (
                <>
                  {bp.description && <p className="muted">{bp.description}</p>}
                  <BlueprintSteps steps={bp.steps} />
                  <details style={{ marginTop: 12 }}>
                    <summary className="link">Run {bp.name}</summary>
                    <ActionForm action={runRepoBlueprint.bind(null, row.id)} inlineError className="stack" style={{ gap: 10, marginTop: 10, maxWidth: 560 }}>
                      <label className="field">
                        Instructions
                        <span className="hint">Available to the blueprint as {"{{instructions}}"}.</span>
                        <textarea name="instructions" required className="textarea" placeholder="e.g. react@19" />
                      </label>
                      {bp.use === "review" && (
                        <label className="field">
                          {t.Change} number
                          <input name="prNumber" type="number" min={1} placeholder="482" required className="input" style={{ maxWidth: 200 }} />
                        </label>
                      )}
                      <div className="row">
                        <ModelSelect options={options} />
                        {bp.use === "implement" && (
                          <select name="environment" defaultValue={defaultEnv?.id ?? ""} className="select" aria-label="Environment">
                            {envs.length === 0 && <option value="">Default sandbox</option>}
                            {envs.map((e) => (
                              <option key={e.id} value={e.id}>
                                {e.name}
                              </option>
                            ))}
                          </select>
                        )}
                        {denied ? (
                          <Unavailable reason={denied} inline>
                            Start run
                          </Unavailable>
                        ) : (
                          <SubmitButton className="btn btn-primary" pendingLabel="Starting…" disabled={options.length === 0}>
                            Start run
                          </SubmitButton>
                        )}
                      </div>
                    </ActionForm>
                  </details>
                </>
              ) : (
                <div className="banner" data-tone="bad" style={{ marginBottom: 0 }}>
                  <CircleX size={18} />
                  <div>
                    <strong>{problems.length === 1 ? "1 problem" : `${problems.length} problems`}. Fix the file, then refresh.</strong>
                    <pre>{problems.map((p) => `${row.path}:${p.line}:${p.column}: ${p.message}`).join("\n")}</pre>
                  </div>
                </div>
              )}
            </section>
          );
        })
      )}
    </div>
  );
}
