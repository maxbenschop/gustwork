import { unitRunLimit, unitWeight } from "@gustwork/core";
import { isHosted, runStats, sandboxWorkers, systemReports, unitRunStats, type SystemCheck, type SystemCheckStatus } from "@gustwork/db";
import { desc, gt } from "drizzle-orm";
import { RefreshCw } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AutoRefresh } from "@/components/AutoRefresh";
import { ActionForm, SubmitButton } from "@/components/forms";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { LastDelivery, WebhookFeatures, deliverySummary } from "@/components/setup/WebhookFeatures";
import { Badge } from "@/components/StatusPill";
import { Time } from "@/components/Time";
import { denial, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { githubDeliveryMode } from "@/lib/github-poll";
import { version } from "@/lib/telemetry";
import { runSystemChecks } from "./actions";

export const metadata = { title: "System" };

const TONE = { ok: "ok", warn: "warn", fail: "bad", skip: "neutral" } as const satisfies Record<SystemCheckStatus, string>;
const LABEL: Record<SystemCheckStatus, string> = { ok: "Working", warn: "Warning", fail: "Failing", skip: "Not set up" };
/** A worker reports itself every 30 seconds; two minutes of silence means it stopped (as in the doctor's check). */
const WORKER_QUIET_MS = 120_000;

function waitText(seconds: number) {
  if (seconds < 90) return `${Math.round(seconds)} s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  return `${Math.round(seconds / 3600)} h`;
}

/** How long to wait for a worker after "Run checks again" before saying none answered. */
const WAIT_MS = 45_000;

/** Check text is plain text with `commands` in backticks; nothing in it is rendered as HTML. */
function Text({ children }: { children: string }) {
  return children.split("`").map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part));
}

export default async function SystemPage({ searchParams }: { searchParams: Promise<{ asked?: string }> }) {
  // Hosted: the install's health is the operator console's (apps/console), not an organization's (HALL-54).
  if (isHosted()) notFound();
  const blocked = await denial("view_system");
  if (blocked) return <NoAccess reason={blocked} />;

  const asked = Number((await searchParams).asked) || 0;
  const [[report], stats, workers, units, org, github] = await Promise.all([
    db.select().from(systemReports).orderBy(desc(systemReports.createdAt)).limit(1),
    runStats(db),
    db.select().from(sandboxWorkers).where(gt(sandboxWorkers.seenAt, new Date(Date.now() - WORKER_QUIET_MS))),
    unitRunStats(db),
    organization(),
    githubDeliveryMode(),
  ]);
  // Business units only: the buckets the fair queue takes turns between (gustwork#216).
  const unitRows = units.some((u) => u.unitId) ? units : [];
  const running = stats.byStatus.filter((r) => r.status === "running").reduce((n, r) => n + r.count, 0);
  const slots = workers.reduce((n, w) => n + w.concurrency, 0);
  const answered = asked === 0 || (report?.createdAt.getTime() ?? 0) >= asked;
  const pending = !answered && Date.now() - asked < WAIT_MS;
  const checks: SystemCheck[] = report?.checks ?? [];
  const failed = checks.filter((c) => c.status === "fail").length;
  const warnings = checks.filter((c) => c.status === "warn").length;

  return (
    <div className="page">
      <AutoRefresh active={pending} everyMs={2000} />
      <PageHeader
        title="System"
        description={
          <>
            Everything this install depends on, checked by the worker every hour. The same report as <code>gustwork doctor</code> on the server.
          </>
        }
        actions={
          <ActionForm action={runSystemChecks}>
            <SubmitButton className="btn btn-md" pendingLabel="Asking the worker…" disabled={pending}>
              <RefreshCw size={14} strokeWidth={2.25} /> {pending ? "Running checks…" : "Run checks again"}
            </SubmitButton>
          </ActionForm>
        }
      />
      <div className="stat-grid" style={{ marginBottom: 16 }}>
        <div className="card">
          <p>Version</p>
          <div className="card-title">Gustwork {version}</div>
        </div>
        <div className="card">
          <p>Workers</p>
          <div className="card-title">{workers.length ? `${workers.length} running, ${slots} run${slots === 1 ? "" : "s"} at once` : "None running"}</div>
        </div>
        <div className="card">
          <p>Runs</p>
          <div className="card-title">
            {running} running, {stats.queued} queued{stats.queued ? `, oldest waiting ${waitText(stats.oldestQueuedSeconds)}` : ""}
          </div>
        </div>
      </div>
      {github && (
        <section className="section" aria-labelledby="system-webhooks" style={{ marginBottom: 16 }}>
          <div className="section-head">
            <h2 id="system-webhooks" className="section-title">
              GitHub webhooks
            </h2>
          </div>
          <p className="section-desc">
            {deliverySummary(github, (org.baseUrl || process.env.GUSTWORK_URL || "").replace(/\/+$/, ""))}
            {github.mode !== "webhooks" && (
              <>
                {" "}
                <Link href="/admin/setup#github" className="link">
                  Add a webhook in Setup
                </Link>
                .
              </>
            )}
          </p>
          <WebhookFeatures delivery={github} labelledBy="system-webhooks" />
          <LastDelivery delivery={github} />
        </section>
      )}
      {unitRows.length > 0 && (
        <section className="section" aria-labelledby="system-units" style={{ marginBottom: 16 }}>
          <div className="section-head">
            <h2 id="system-units" className="section-title">
              Runs by business unit
            </h2>
          </div>
          <p className="section-desc">The queue takes turns between these, by their queue share, then between each one&rsquo;s teams. Caps and shares are set on Policies.</p>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Business unit</th>
                  <th className="num">Running</th>
                  <th className="num">Queued</th>
                  <th className="num">Runs at once</th>
                  <th className="num">Queue share</th>
                </tr>
              </thead>
              <tbody>
                {unitRows.map((u) => {
                  const cap = unitRunLimit(org.policy, u.unitId);
                  return (
                    <tr key={u.unitId ?? "organization"}>
                      <td className="strong" title={u.name ?? "Teams outside a unit"}>
                        {u.name ?? "Teams outside a unit"}
                      </td>
                      <td className="num">{u.running}</td>
                      <td className="num">{u.queued}</td>
                      <td className="num">{cap ?? "No cap"}</td>
                      <td className="num">{unitWeight(org.policy, u.unitId)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {!answered && !pending && (
        <div className="banner" data-tone="bad" role="alert">
          <div>
            <strong>No worker answered</strong>
            Checks run in the worker, and none picked this one up. On the server, run <code>gustwork doctor</code>; it shows the worker&rsquo;s last log lines when the
            worker is down.
          </div>
        </div>
      )}
      {!report ? (
        <div className="empty" role="status">
          <strong>No report yet</strong>
          <p>The worker runs the checks a few seconds after it starts. If this stays empty, no worker is running.</p>
        </div>
      ) : (
        <>
          <p className="muted" role="status" style={{ marginBottom: 16 }}>
            {failed ? `${failed} check${failed === 1 ? " is" : "s are"} failing` : warnings ? `Working, with ${warnings} warning${warnings === 1 ? "" : "s"}` : "Everything Gustwork needs is working"}
            . Checked <Time date={report.createdAt} />.
          </p>
          <div className="table-wrap">
            <table className="table checks">
              <thead>
                <tr>
                  <th>Check</th>
                  <th>Status</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {checks.map((c) => (
                  <tr key={c.id}>
                    <td className="strong">{c.title}</td>
                    <td>
                      <Badge tone={TONE[c.status]}>{LABEL[c.status]}</Badge>
                    </td>
                    <td>
                      <Text>{c.detail}</Text>
                      {c.fix && c.status !== "ok" && (
                        <div className="check-fix">
                          <Text>{c.fix}</Text>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
