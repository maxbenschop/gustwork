import { DEPLOY_STATUS_LABEL, isBadDeploy, latestPerEnvironment, type CodeHostKind, type DeployStatus } from "@gustwork/core";
import { CircleAlert, ExternalLink, GitMerge, GitPullRequest, Rocket } from "lucide-react";
import { investigateDeploy } from "@/app/actions";
import { hostTerms } from "@/lib/code-host";
import { ActionForm, SubmitButton } from "@/components/forms";
import { ModelSelect } from "@/components/ModelSelect";
import { DeployPill } from "@/components/StatusPill";
import { Time } from "@/components/Time";
import { Unavailable } from "@/components/Unavailable";
import type { ModelOption } from "@/lib/models";

export interface ShippedPr {
  id: string;
  number: number;
  url: string;
  mergedAt: Date | null;
}

export interface ShippedDeploy {
  id: string;
  pullRequestId: string | null;
  environment: string;
  status: DeployStatus;
  url: string | null;
  logUrl: string | null;
  description: string | null;
  history: { status: DeployStatus; at: string; description: string | null }[];
  updatedAt: Date;
}

/**
 * The "Shipped" step after review on the run page (docs/deploys.md): for each pull request the
 * run opened, whether it merged and the latest deploy per environment, as the team's deploy
 * system reported it. Text from deploy systems is shown as plain text.
 */
export async function Shipped({ prs, deploys, host }: { prs: ShippedPr[]; deploys: ShippedDeploy[]; host?: CodeHostKind }) {
  if (prs.length === 0) return null;
  const t = await hostTerms(host);
  return (
    <section aria-label="Shipped" className="section">
      <h2 className="section-sub" style={{ marginBottom: 4 }}>
        Shipped
      </h2>
      <div className="activity">
        {prs.map((pr) => {
          const latest = latestPerEnvironment(deploys.filter((d) => d.pullRequestId === pr.id));
          return (
            <div key={pr.id} className="event">
              <span className="event-icon" data-tone={latest.some((d) => isBadDeploy(d.status)) ? "bad" : latest.some((d) => d.status === "success") ? "ok" : undefined}>
                {latest.length ? <Rocket size={13} strokeWidth={2.25} /> : pr.mergedAt ? <GitMerge size={13} strokeWidth={2.25} /> : <GitPullRequest size={13} strokeWidth={2.25} />}
              </span>
              <div style={{ display: "grid", gap: 8 }}>
                <div className="event-title">
                  <a href={pr.url} target="_blank" rel="noreferrer" className="link">
                    {t.Change} {t.sigil}
                    {pr.number}
                  </a>{" "}
                  <span className="muted" style={{ fontWeight: 400 }}>
                    {pr.mergedAt ? (
                      <>
                        merged <Time date={pr.mergedAt} />
                      </>
                    ) : (
                      "not merged yet"
                    )}
                  </span>
                </div>
                {latest.length === 0 && (
                  <p className="muted">{pr.mergedAt ? "No deploy reported yet. Deploys show here when your deploy system reports them." : "Gustwork follows it to production once it's merged."}</p>
                )}
                {latest.map((d) => (
                  <div key={d.id} style={{ display: "grid", gap: 4 }}>
                    <div className="row" style={{ flexWrap: "wrap" }}>
                      <DeployPill status={d.status} environment={d.environment} />
                      <Time date={d.updatedAt} mode="datetime" className="faint" />
                      {d.url && (
                        <a href={d.url} target="_blank" rel="noreferrer" className="link row" style={{ gap: 4 }}>
                          View deploy <ExternalLink size={12} />
                        </a>
                      )}
                      {d.logUrl && d.logUrl !== d.url && (
                        <a href={d.logUrl} target="_blank" rel="noreferrer" className="link row" style={{ gap: 4 }}>
                          Logs <ExternalLink size={12} />
                        </a>
                      )}
                    </div>
                    {d.history.length > 1 && (
                      <p className="faint" style={{ fontSize: 12.5 }}>
                        {d.history.map((h, i) => (
                          <span key={i}>
                            {i > 0 && ", then "}
                            {DEPLOY_STATUS_LABEL[h.status]} <Time date={h.at} mode="clock" />
                            {h.description ? ` (${h.description})` : ""}
                          </span>
                        ))}
                      </p>
                    )}
                    {d.history.length <= 1 && d.description && <p className="faint" style={{ fontSize: 12.5 }}>{d.description}</p>}
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** The banner for a failed or rolled-back deploy, with "Investigate with an agent". */
export async function DeployProblem({
  deploy,
  prNumber,
  models,
  noPlans,
  investigated,
  host,
}: {
  /** The workspace's code host (gustwork#212). */
  host?: CodeHostKind;
  deploy: ShippedDeploy;
  prNumber: number;
  models: { options: ModelOption[]; restricted: boolean };
  noPlans: string | null;
  investigated: { at: Date; by: string | null } | null;
}) {
  const rolledBack = deploy.status === "rolled_back";
  const t = await hostTerms(host);
  return (
    <div className="banner" data-tone="bad" role="alert">
      <CircleAlert size={18} />
      <div className="grow" style={{ display: "grid", gap: 8 }}>
        <strong>
          {rolledBack ? "Rolled back" : "Deploy failed"} in {deploy.environment} <Time date={deploy.updatedAt} />
        </strong>
        <span>
          {t.Change} {t.sigil}
          {prNumber} {rolledBack ? "was rolled back" : "failed to deploy"}. An agent can read the change, the deploy and the plan, and propose a fix plan. It won't redeploy anything.
        </span>
        {investigated && (
          <span className="muted">
            {investigated.by ?? "Someone"} asked an agent to investigate <Time date={investigated.at} />; its fix plan is in the session.
          </span>
        )}
        {noPlans ? (
          <span>
            <Unavailable reason={noPlans} className="btn btn-md">
              Investigate with an agent
            </Unavailable>
          </span>
        ) : models.options.length === 0 ? (
          <span>
            <ModelSelect options={models.options} restricted={models.restricted} />
          </span>
        ) : (
          <ActionForm action={investigateDeploy.bind(null, deploy.id)} className="row" style={{ flexWrap: "wrap" }}>
            <ModelSelect options={models.options} restricted={models.restricted} />
            <SubmitButton className="btn btn-md" pendingLabel="Starting…">
              {investigated ? "Investigate again" : "Investigate with an agent"}
            </SubmitButton>
          </ActionForm>
        )}
      </div>
    </div>
  );
}
