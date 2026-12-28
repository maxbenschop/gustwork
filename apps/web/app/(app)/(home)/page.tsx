import { can, canIn, type ReadinessLevel } from "@gustwork/core";
import { isHosted, readinessReports, runs, sessions, teams, workspaces } from "@gustwork/db";
import { and, count, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { Circle, CircleAlert, CircleCheck, CircleMinus, SquarePen } from "lucide-react";
import { cookies } from "next/headers";
import Link from "next/link";
import { LiveUpdates } from "@/components/home/LiveUpdates";
import { TimeZoneCookie } from "@/components/home/TimeZoneCookie";
import { NewWorkspaceDialog } from "@/components/NewWorkspaceDialog";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { ReadinessBadge } from "@/components/Readiness";
import { StatusBadge, type StatusKind } from "@/components/StatusPill";
import { Time } from "@/components/Time";
import { Unavailable } from "@/components/Unavailable";
import { inVisibleWorkspaces } from "@/lib/access";
import { confirmSecretKeySaved } from "@/app/actions";
import { currentUser, denial, denialAnywhere, organization } from "@/lib/auth";
import { hostTerms } from "@/lib/code-host";
import { db } from "@/lib/db";
import { REVIEW_CAP_LABEL } from "@/lib/labels";
import { FLIGHT_FILTERS, signature, type FlightRow, type FlightRun, type FlightState, type MyWork, type Progress } from "@/lib/my-work";
import { loadMyWork, TZ_COOKIE } from "@/lib/my-work-data";
import { homeSetupSteps, ownSetup } from "@/lib/home-setup";
import { enabledProviders } from "@/lib/policy";
import { loadSetup, recordCompletions, STEP_PERMISSION } from "@/lib/setup";
import { elapsed } from "@/lib/time";

export const metadata = { title: "Home" };

const PAGE_SIZE = 50;

/** Icons from the run-status family. Sessions have no single current step, so running shows the compact ring. */
const STATE: Record<FlightState, { kind: StatusKind | null; label: string }> = {
  needs_you: { kind: "needs_you", label: "Needs you" },
  running: { kind: "running", label: "Running" },
  queued: { kind: "queued", label: "Queued" },
  waiting: { kind: "queued", label: REVIEW_CAP_LABEL },
  in_review: { kind: null, label: "In review" },
  done: { kind: "succeeded", label: "Done" },
  failed: { kind: "failed", label: "Failed" },
  cancelled: { kind: "cancelled", label: "Cancelled" },
};

function StateBadge({ state }: { state: FlightState }) {
  return <StatusBadge kind={STATE[state].kind}>{STATE[state].label}</StatusBadge>;
}

async function StackProgress({ progress }: { progress: Progress | null }) {
  if (!progress) return <span className="dim">None</span>;
  const label = `${progress.opened} of ${progress.total} ${(await hostTerms()).abbrs} opened`;
  return (
    <span className="row" style={{ gap: 8 }}>
      <span className="segments" role="img" aria-label={label}>
        {Array.from({ length: progress.total }, (_, i) => (
          <span key={i} data-done={i < progress.opened ? "" : undefined} />
        ))}
      </span>
      <span aria-hidden="true">{label}</span>
    </span>
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export default async function Home({ searchParams }: { searchParams: Promise<{ show?: string; page?: string; new?: string; t?: string }> }) {
  const blocked = await denial("view_workspaces");
  if (blocked) return <NoAccess reason={blocked} />;
  const [{ show = "all", page: pageParam, new: opening, t: openedAt }, me, jar] = await Promise.all([searchParams, currentUser(), cookies()]);

  let work: MyWork | null = null;
  try {
    work = await loadMyWork(me.id);
  } catch (err) {
    console.error("Home: couldn't load my work", err);
  }

  const [wsScope, runScope, sessionScope, noWorkspaces] = await Promise.all([inVisibleWorkspaces(workspaces.id), inVisibleWorkspaces(runs.workspaceId), inVisibleWorkspaces(sessions.workspaceId), denialAnywhere("manage_workspaces")]);
  const [noSessions, wsRows, models, [{ n: sessionCount } = { n: 0 }], [{ n: handedOff } = { n: 0 }], allTeams] = await Promise.all([
    denial("start_sessions"),
    db
      .select({ ws: workspaces, sessions: count(sessions.id) })
      .from(workspaces)
      .leftJoin(sessions, eq(sessions.workspaceId, workspaces.id))
      .where(wsScope)
      .groupBy(workspaces.id)
      .orderBy(desc(workspaces.createdAt)),
    enabledProviders(),
    db.select({ n: count() }).from(sessions).where(sessionScope),
    db.select({ n: count() }).from(runs).where(and(isNotNull(runs.prUrl), runScope)),
    noWorkspaces ? Promise.resolve([]) : db.select({ id: teams.id, name: teams.name }).from(teams).where(eq(teams.organizationId, me.organizationId)).orderBy(teams.name),
  ]);
  // Admins (people who manage workspaces) see each repository's readiness level next to it.
  const levels =
    noWorkspaces || wsRows.length === 0
      ? new Map<string, ReadinessLevel>()
      : new Map(
          (
            await db
              .selectDistinctOn([readinessReports.workspaceId], { workspaceId: readinessReports.workspaceId, report: readinessReports.report })
              .from(readinessReports)
              .where(inArray(readinessReports.workspaceId, wsRows.map((r) => r.ws.id)))
              .orderBy(readinessReports.workspaceId, desc(readinessReports.createdAt))
          ).map((r) => [r.workspaceId, (r.report as { level: ReadinessLevel }).level]),
        );
  // A business unit's admin adds workspaces to their unit's teams only (docs/business-units.md).
  const teamRows = allTeams.filter((t) => canIn(me, "manage_workspaces", { teamId: t.id }));
  const noTeam = can(me, "manage_workspaces");
  const defaultTeamId = teamRows.find((t) => me.teams.includes(t.id))?.id ?? null;
  // Admins see their part of the organization's setup checklist (Admin → Setup) until it's complete or hidden.
  // Home doesn't ask GitHub which repositories the App reaches; that step uses the last check from Admin → Setup.
  const org = (await denial("manage_members")) ? null : await loadSetup();
  if (org) await recordCompletions(org.org.id, org.checklist);
  const orgSetup = org && !org.checklist.complete && !org.org.setupHiddenAt ? ownSetup(org.checklist, STEP_PERMISSION, (p) => can(me, p)) : null;
  // GUSTWORK_SECRET_KEY lives only in the environment; without it a restore can't decrypt provider keys
  // (docs/backup-and-restore.md). Hosted installs keep it with the operator, so the reminder is self-hosted only.
  const secretKeyReminder = !isHosted() && !(await denial("manage_models")) && !(await organization()).secretKeySavedAt;
  const terms = await hostTerms();
  const newWorkspace = (primary = false) =>
    org?.facts.github === "none" ? (
      <Link href="/admin/setup#github" className={`btn btn-md${primary ? " btn-primary" : ""}`}>
        Connect {terms.name} first
      </Link>
    ) : (
      <NewWorkspaceDialog primary={primary} unavailable={noWorkspaces} teams={teamRows} noTeam={noTeam} defaultTeamId={defaultTeamId} />
    );
  // /?new=workspace (the command palette's "New workspace") opens the dialog; the palette's timestamp re-opens it on a second use.
  const openNew = opening === "workspace";
  const newSession = wsRows[0] ? `/w/${wsRows[0].ws.id}/new` : null;
  // Everyone else sees the steps they have the permission for, if any are left.
  const setup = org
    ? []
    : homeSetupSteps(
        { models: models.length, workspaces: wsRows.length, sessions: sessionCount, handedOff, newSession },
        { manageModels: can(me, "manage_models"), manageWorkspaces: !noWorkspaces, writePlans: can(me, "write_plans"), handOff: can(me, "hand_off") },
      );

  const filter = FLIGHT_FILTERS.find((f) => f.key === show) ?? FLIGHT_FILTERS[0]!;
  const shown = work ? work.inFlight.filter(filter.match) : [];
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, Number(pageParam) || 1));
  const pageRows = shown.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const filterHref = (key: string, p = 1) => {
    const q = new URLSearchParams();
    if (key !== "all") q.set("show", key);
    if (p > 1) q.set("page", String(p));
    const s = q.toString();
    return `/${s ? `?${s}` : ""}#in-flight`;
  };
  const busy = !!work?.inFlight.some((r) => r.state === "running" || r.state === "queued");
  const nothing = work && work.needsYou.length === 0 && work.inFlight.length === 0;
  const figure = (v: number | undefined) => (work ? String(v) : "–");

  return (
    <div className="page">
      <TimeZoneCookie current={jar.get(TZ_COOKIE)?.value ? decodeURIComponent(jar.get(TZ_COOKIE)!.value) : null} />
      {work && <LiveUpdates rows={signature(work)} busy={busy} />}
      <PageHeader
        title="Home"
        actions={
          <>
            <NewWorkspaceDialog key={openNew ? `open-${openedAt ?? ""}` : "closed"} unavailable={noWorkspaces} teams={teamRows} noTeam={noTeam} defaultTeamId={defaultTeamId} defaultOpen={openNew} />
            {newSession &&
              (noSessions ? (
                <Unavailable reason={noSessions} className="btn btn-primary btn-md">
                  <SquarePen size={14} strokeWidth={2.25} /> New session
                </Unavailable>
              ) : (
                <Link href={newSession} className="btn btn-primary btn-md">
                  <SquarePen size={14} strokeWidth={2.25} /> New session
                </Link>
              ))}
          </>
        }
      />

      <dl className="figures">
        <div className="figure">
          <dt>Running</dt>
          <dd>
            <Link href={filterHref("running")}>{figure(work?.figures.running)}</Link>
          </dd>
        </div>
        <div className="figure">
          <dt>Needs you</dt>
          <dd>
            <Link href="/#needs-you">{figure(work?.figures.needsYou)}</Link>
          </dd>
        </div>
        <div className="figure">
          <dt>Waiting on review</dt>
          <dd>
            <Link href={filterHref("in_review")}>{figure(work?.figures.waitingOnReview)}</Link>
          </dd>
        </div>
        <div className="figure">
          <dt>{terms.Changes} this week</dt>
          <dd>
            <Link href="/runs">{figure(work?.figures.prsThisWeek)}</Link>
          </dd>
        </div>
      </dl>

      {!work && (
        <div className="banner" data-tone="bad" role="alert">
          <CircleAlert size={18} />
          <div>
            <strong>Couldn&apos;t load your work</strong>
            Gustwork&apos;s database didn&apos;t respond. <Link href="/" className="link">Try again</Link> in a few seconds.
          </div>
        </div>
      )}

      <div className="two-col">
        <div>
          {nothing ? (
            <section id="in-flight" aria-labelledby="in-flight-title">
              <div className="section-head">
                <h2 className="section-title" id="in-flight-title">
                  In flight
                </h2>
              </div>
              <p className="muted">Nothing in flight. Sessions you start and runs you hand off show up here.</p>
            </section>
          ) : (
            work && (
              <>
                <section id="needs-you" aria-labelledby="needs-you-title">
                  <div className="section-head">
                    <h2 className="section-title" id="needs-you-title">
                      Needs you
                    </h2>
                  </div>
                  {work.needsYou.length === 0 ? (
                    <p className="muted" style={{ padding: "8px 0 4px" }}>
                      Nothing is waiting on you. Agent questions, runs handed back to you and comments on your plans show up here.
                    </p>
                  ) : (
                    <div className="table-wrap" data-live-hold="">
                      <table className="table">
                        <caption className="sr-only">Needs you, {plural(work.needsYou.length, "item", "items")}, oldest first</caption>
                        <thead>
                          <tr>
                            <th>Item</th>
                            <th>Workspace</th>
                            <th>Reason</th>
                            <th className="num">Waiting</th>
                            <th>
                              <span className="sr-only">Action</span>
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {work.needsYou.map((n) => (
                            <tr key={n.key}>
                              <td>
                                <Link href={n.href} className="cell" data-row-link="">
                                  <span className="cell-clip" style={{ "--clip": "260px" } as React.CSSProperties} title={n.title}>
                                    {n.title}
                                  </span>
                                </Link>
                              </td>
                              <td>{n.workspaceName}</td>
                              <td className="truncate" style={{ maxWidth: 340 }} title={n.detail ?? undefined}>
                                <span style={{ color: "var(--text)" }}>{n.reasonText}</span>
                                {n.detail && <span className="dim"> {n.detail}</span>}
                              </td>
                              <td className="num dim">{elapsed(n.since)}</td>
                              <td className="row-actions">
                                <Link href={n.action.href} className="btn">
                                  {n.action.label}
                                </Link>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>

                <section id="in-flight" className="section" aria-labelledby="in-flight-title">
                  <div className="section-head">
                    <h2 className="section-title" id="in-flight-title">
                      In flight
                    </h2>
                    <Link href="/runs" className="link">
                      All runs
                    </Link>
                  </div>
                  <nav className="chips" aria-label="Filter work in flight">
                    {FLIGHT_FILTERS.map((f) => (
                      <Link key={f.key} href={filterHref(f.key)} className="chip" aria-current={f.key === filter.key ? "page" : undefined}>
                        {f.label}
                        <span className="count">{work!.inFlight.filter(f.match).length}</span>
                      </Link>
                    ))}
                  </nav>
                  {shown.length === 0 ? (
                    <p className="muted" style={{ padding: "8px 0 4px" }}>
                      Nothing matches this filter.
                    </p>
                  ) : (
                    <>
                      <div className="table-wrap" data-live-hold="">
                        <table className="table">
                          <caption className="sr-only">In flight, {plural(shown.length, "item", "items")}</caption>
                          <thead>
                            <tr>
                              <th>Name</th>
                              <th>Workspace</th>
                              <th>Status</th>
                              <th>Progress</th>
                              <th>Waiting on</th>
                              <th className="num">Updated</th>
                            </tr>
                          </thead>
                          <tbody>{pageRows.flatMap((r) => [<FlightTr key={r.key} row={r} />, ...r.runs.map((c) => <ChildTr key={`${r.key}:${c.id}`} run={c} parent={r} />)])}</tbody>
                        </table>
                      </div>
                      <div className="row between table-foot">
                        <span>{plural(shown.length, "result", "results")}</span>
                        {pages > 1 && (
                          <span className="row">
                            {page > 1 && (
                              <Link href={filterHref(filter.key, page - 1)} className="btn">
                                Previous
                              </Link>
                            )}
                            <span>
                              Page {page} of {pages}
                            </span>
                            {page < pages && (
                              <Link href={filterHref(filter.key, page + 1)} className="btn">
                                Next
                              </Link>
                            )}
                          </span>
                        )}
                      </div>
                    </>
                  )}
                </section>
              </>
            )
          )}

          <section className="section">
            <div className="section-head">
              <h2 className="section-title">Workspaces</h2>
            </div>
            {wsRows.length === 0 ? (
              <div className="empty">
                <strong>{noWorkspaces ? "No workspaces for you yet" : "Connect your first repository"}</strong>
                <p>
                  {noWorkspaces
                    ? me.teams.length
                      ? "You see the workspaces your teams own. None of your teams has one yet."
                      : "You see the workspaces your teams own, and you're not in a team yet. Ask a lead or an admin to add you."
                    : "Each workspace is one repository a team plans and ships changes in."}
                </p>
                {newWorkspace(true)}
              </div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Repository</th>
                      <th>Base branch</th>
                      {!noWorkspaces && <th>Readiness</th>}
                      <th className="num">Sessions</th>
                      <th className="num">Created</th>
                    </tr>
                  </thead>
                  <tbody>
                    {wsRows.map(({ ws, sessions: n }) => (
                      <tr key={ws.id}>
                        <td>
                          <Link href={`/w/${ws.id}`} className="cell">
                            {ws.name}
                          </Link>
                        </td>
                        <td className="code">{ws.repo}</td>
                        <td className="code">{ws.baseBranch}</td>
                        {!noWorkspaces && (
                          <td>
                            {levels.has(ws.id) ? (
                              <Link href={`/w/${ws.id}?tab=readiness`}>
                                <ReadinessBadge level={levels.get(ws.id)!} />
                              </Link>
                            ) : (
                              <span className="dim">Not checked</span>
                            )}
                          </td>
                        )}
                        <td className="num">{n}</td>
                        <td className="num dim">
                          <Time date={ws.createdAt} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <p className="faint" style={{ marginTop: 24 }}>
            Everyone&apos;s runs are on <Link href="/runs" className="link">Runs</Link>.
          </p>
        </div>

        <aside className="stack">
          {secretKeyReminder && (
            <section className="card">
              <h2 className="card-title">Set up Gustwork</h2>
              <form action={confirmSecretKeySaved} className="checklist">
                <div className="check">
                  <Circle size={16} />
                  <div style={{ display: "grid", gap: 4 }}>
                    <span>Store GUSTWORK_SECRET_KEY somewhere safe</span>
                    <span className="muted">
                      It encrypts your model provider keys and is not in any backup. Without it, a restore can't bring them back. Put it in your password or secret manager.
                    </span>
                    <button type="submit" className="link" style={{ justifySelf: "start" }}>
                      I've stored it
                    </button>
                  </div>
                </div>
              </form>
            </section>
          )}
          {orgSetup && (
            <section className="card">
              <div className="row">
                <h2 className="card-title grow">Set up Gustwork</h2>
                <span className="faint">
                  {orgSetup.done} of {orgSetup.total}
                </span>
              </div>
              <div className="checklist">
                {orgSetup.steps.map((s) =>
                  s.state === "done" ? (
                    <div key={s.id} className="check done">
                      <CircleCheck size={16} color="var(--ok-fg)" />
                      <span>{s.title}</span>
                    </div>
                  ) : (
                    <Link key={s.id} href={`/admin/setup#${s.id}`} className="check link" style={s.id === orgSetup.next?.id ? { fontWeight: 600 } : undefined}>
                      {s.state === "skipped" ? <CircleMinus size={16} /> : <Circle size={16} />}
                      {s.title}
                      {s.state === "skipped" && <span className="faint"> (skipped)</span>}
                    </Link>
                  ),
                )}
              </div>
              <Link href="/admin/setup" className="link">
                Open setup
              </Link>
            </section>
          )}
          {setup.length > 0 && (
            <section className="card">
              <h2 className="card-title">Set up Gustwork</h2>
              <div className="checklist">
                {setup.map((s) =>
                  s.done ? (
                    <div key={s.id} className="check done">
                      <CircleCheck size={16} color="var(--ok-fg)" />
                      <span>{s.label}</span>
                    </div>
                  ) : s.id === "workspace" ? (
                    <NewWorkspaceDialog
                      key={s.id}
                      trigger={
                        <>
                          <Circle size={16} />
                          {s.label}
                        </>
                      }
                      triggerClassName="check link"
                      teams={teamRows}
                      noTeam={noTeam}
                      defaultTeamId={defaultTeamId}
                    />
                  ) : s.href ? (
                    <Link key={s.id} href={s.href} className="check link">
                      <Circle size={16} />
                      {s.label}
                    </Link>
                  ) : (
                    <div key={s.id} className="check">
                      <Circle size={16} />
                      <span>
                        {s.label} <span className="faint">(needs a workspace first)</span>
                      </span>
                    </div>
                  ),
                )}
              </div>
            </section>
          )}
          {!orgSetup && setup.length === 0 && (
            <section className="card">
              <h2 className="card-title">How Gustwork works</h2>
              <p>Ask a question or request a plan. Your team comments on the plan, then hands it to an agent that works in a sandbox, opens a draft {terms.change} and runs the reviewers. A person always approves the merge.</p>
              <Link href="/admin/blueprints" className="link">
                See the blueprints
              </Link>
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}

function FlightTr({ row }: { row: FlightRow }) {
  return (
    <tr>
      <td>
        <Link href={row.href} className="cell" data-row-link="">
          <span className="cell-clip" style={{ "--clip": "300px" } as React.CSSProperties} title={row.name}>
            {row.name}
          </span>
        </Link>
      </td>
      <td>{row.workspaceName}</td>
      <td>
        <StateBadge state={row.state} />
      </td>
      <td>
        <StackProgress progress={row.progress} />
      </td>
      <td className={row.waitingOn ? undefined : "dim"}>{row.waitingOn ?? "Nothing"}</td>
      <td className="num dim">
        <Time date={row.updatedAt} />
      </td>
    </tr>
  );
}

function ChildTr({ run, parent }: { run: FlightRun; parent: FlightRow }) {
  return (
    <tr className="child-row">
      <td className="truncate" style={{ maxWidth: 300 }}>
        <Link href={run.href} className="cell child-link" data-row-link="" aria-label={`${run.label} run in ${parent.name}`}>
          {run.label}
        </Link>
      </td>
      <td className="dim">{parent.workspaceName}</td>
      <td>
        <StateBadge state={run.state} />
      </td>
      <td>
        <StackProgress progress={run.progress} />
      </td>
      <td className={run.waitingOn ? undefined : "dim"}>{run.waitingOn ?? "Nothing"}</td>
      <td className="num dim">
        <Time date={run.updatedAt} />
      </td>
    </tr>
  );
}
