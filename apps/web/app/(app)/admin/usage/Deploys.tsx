import { deployRates, isProduction, percent, type DeployRates } from "@gustwork/core";
import { deployments, workspaces } from "@gustwork/db";
import { and, gte, inArray, lt, sql } from "drizzle-orm";
import Link from "next/link";
import { inVisibleWorkspaces } from "@/lib/access";
import { db } from "@/lib/db";
import { hostTerms } from "@/lib/code-host";

/**
 * The Deploys tab of Usage (docs/deploys.md): how changes from agents hold up once they ship,
 * next to changes people wrote themselves, per repository, for the month being shown.
 */
export async function DeployRatesTab({ from, to, monthName, allEnvs, envHref }: { from: Date; to: Date; monthName: string; allEnvs: boolean; envHref: (all: boolean) => string }) {
  const ht = await hostTerms();
  const repos = (await db.select({ repo: workspaces.repo }).from(workspaces).where(await inVisibleWorkspaces(workspaces.id))).map((w) => w.repo.toLowerCase());
  const rows = repos.length
    ? await db
        .select({ repo: deployments.repo, environment: deployments.environment, status: deployments.status, agent: sql<boolean>`${deployments.runId} is not null` })
        .from(deployments)
        .where(and(inArray(deployments.repo, [...new Set(repos)]), gte(deployments.updatedAt, from), lt(deployments.updatedAt, to)))
    : [];
  const rates = deployRates(rows.filter((r) => allEnvs || isProduction(r.environment)));

  return (
    <>
      <nav className="chips" aria-label="Environments">
        <Link href={envHref(false)} className="chip" aria-current={!allEnvs ? "page" : undefined}>
          Production
        </Link>
        <Link href={envHref(true)} className="chip" aria-current={allEnvs ? "page" : undefined}>
          All environments
        </Link>
      </nav>
      {rates.length === 0 ? (
        <div className="empty">
          <strong>No deploys reported in {monthName}</strong>
          <p>
            {ht.name === "GitLab"
              ? "Deploys arrive from GitLab deployments through each project's webhook, or from"
              : ht.name === "Bitbucket"
                ? "Bitbucket deployments aren't tracked yet. Deploys arrive from"
                : ht.name === "Azure DevOps"
                  ? "Azure DevOps doesn't tell Gustwork about deployments: deploys arrive from"
                  : "Deploys arrive from GitHub deployments through the GitHub App's webhook, or from"} your deploy system through <span className="code">POST /api/v1/deployments</span>{" "}
            (docs/deploys.md).
          </p>
        </div>
      ) : (
        <>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Repository</th>
                  <th className="num">Agent deploys</th>
                  <th className="num">Agent success</th>
                  <th className="num">Agent rolled back</th>
                  <th className="num">Human deploys</th>
                  <th className="num">Human success</th>
                  <th className="num">Human rolled back</th>
                </tr>
              </thead>
              <tbody>
                {rates.map((r) => (
                  <tr key={r.repo}>
                    <td className="code">{r.repo}</td>
                    <Side side={r.agent} />
                    <Side side={r.human} />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="table-foot">
            Finished deploys {allEnvs ? "to any environment" : "to production"} in {monthName}. Agent deploys ship a {ht.change} Gustwork opened, matched by merge commit; every other deploy
            counts as human. Deploys that are still queued or running are left out.
          </p>
        </>
      )}
    </>
  );
}

function Side({ side }: { side: DeployRates["agent"] }) {
  return (
    <>
      <td className="num">{side.deploys}</td>
      <td className="num">{percent(side.succeeded, side.deploys) ?? <span className="dim">None</span>}</td>
      <td className="num">{percent(side.rolledBack, side.deploys) ?? <span className="dim">None</span>}</td>
    </>
  );
}
