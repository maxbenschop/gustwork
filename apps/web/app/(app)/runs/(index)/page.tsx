import { runs, users, workspaces } from "@gustwork/db";
import { desc, eq } from "drizzle-orm";
import Link from "next/link";
import { AutoRefresh } from "@/components/AutoRefresh";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { DeployPill, StatusPill } from "@/components/StatusPill";
import { Time } from "@/components/Time";
import { inVisibleWorkspaces } from "@/lib/access";
import { denial } from "@/lib/auth";
import { db } from "@/lib/db";
import { hostTerms } from "@/lib/code-host";
import { blueprintLabel, isLive } from "@/lib/labels";
import { runStages } from "@/lib/run-progress";
import { duration } from "@/lib/time";
import { planLimitHeld } from "@/lib/policy";

export const metadata = { title: "Runs" };

type Run = typeof runs.$inferSelect;
const FILTERS: { key: string; label: string; match: (r: Run) => boolean }[] = [
  { key: "all", label: "All", match: () => true },
  { key: "running", label: "In progress", match: (r) => isLive(r.status) },
  { key: "needs_human", label: "Needs you", match: (r) => r.status === "needs_human" },
  { key: "succeeded", label: "Succeeded", match: (r) => r.status === "succeeded" },
  { key: "failed", label: "Failed", match: (r) => r.status === "failed" || r.status === "cancelled" },
  { key: "shipped", label: "Deployed", match: (r) => r.deployStatus === "success" },
  { key: "rolled_back", label: "Deploy failed", match: (r) => r.deployStatus === "failure" || r.deployStatus === "rolled_back" },
];

export default async function RunsPage({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const held = await planLimitHeld();
  const terms = await hostTerms();
  const blocked = await denial("view_workspaces");
  if (blocked) return <NoAccess reason={blocked} />;
  const { status = "all" } = await searchParams;
  const all = await db
    .select({ run: runs, ws: workspaces, by: users.name })
    .from(runs)
    .innerJoin(workspaces, eq(runs.workspaceId, workspaces.id))
    .leftJoin(users, eq(runs.createdBy, users.id))
    .where(await inVisibleWorkspaces(runs.workspaceId))
    .orderBy(desc(runs.createdAt))
    .limit(500);
  const filter = FILTERS.find((f) => f.key === status) ?? FILTERS[0]!;
  const rows = all.filter(({ run }) => filter.match(run));
  const live = all.some(({ run }) => isLive(run.status));
  const stages = await runStages(rows.map(({ run }) => run));

  return (
    <div className="page">
      <AutoRefresh active={live} />
      <PageHeader title="Runs" />
      <nav className="chips" aria-label="Filter runs">
        {FILTERS.map((f) => (
          <Link key={f.key} href={f.key === "all" ? "/runs" : `/runs?status=${f.key}`} className="chip" aria-current={f.key === filter.key ? "page" : undefined}>
            {f.label}
            <span className="count">{all.filter(({ run }) => f.match(run)).length}</span>
          </Link>
        ))}
      </nav>
      {rows.length === 0 ? (
        <div className="empty">
          <strong>{all.length === 0 ? "No runs yet" : "No runs match this filter"}</strong>
          <p>{all.length === 0 ? "Runs appear here when you ask a question, write a plan or hand one off." : "Try another filter."}</p>
          {all.length === 0 && (
            <Link href="/admin/setup#first_run" className="btn btn-primary btn-md">
              Hand off a first task
            </Link>
          )}
        </div>
      ) : (
        <>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Status</th>
                  <th>Workspace</th>
                  <th>Started by</th>
                  <th className="grow">Branch</th>
                  <th>Model</th>
                  <th className="num">Duration</th>
                  <th className="num">Started</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ run, ws, by }) => (
                  <tr key={run.id}>
                    <td>
                      <Link href={`/runs/${run.id}`} className="cell">
                        {blueprintLabel(run.blueprint, terms)}
                      </Link>
                    </td>
                    <td>
                      <span className="row" style={{ gap: 4 }}>
                        <StatusPill status={run.status} stage={stages.get(run.id)} held={held} reviewHeld={!!run.heldForReviewAt} />
                        {run.deployStatus && <DeployPill status={run.deployStatus} />}
                      </span>
                    </td>
                    <td>
                      <span className="cell-clip" style={{ "--clip": "200px" } as React.CSSProperties}>
                        {ws.name}
                      </span>
                    </td>
                    <td className="muted">{by ?? <span className="dim">Unknown</span>}</td>
                    <td className={run.branch ? "code dim grow" : "dim grow"}>
                      <span className="cell-clip" style={{ "--clip": "260px" } as React.CSSProperties} title={run.branch ?? undefined}>
                        {run.branch ?? "None"}
                      </span>
                    </td>
                    <td className="code">{run.model}</td>
                    <td className="num dim">{duration(run.startedAt, run.finishedAt)}</td>
                    <td className="num dim">
                      <Time date={run.createdAt} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="table-foot">{rows.length === 1 ? "1 result" : `${rows.length} results`}</p>
        </>
      )}
    </div>
  );
}
