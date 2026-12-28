import { codeHostTerms, FOLLOW_UP_LABEL, formatSpan, type CodeHostTerms, type Duration, type InsightsReport, type TrendPoint } from "@gustwork/core";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { currentUser, denial } from "@/lib/auth";
import { loadInsights, type Insights } from "@/lib/insights";
import { usd } from "@/lib/usage";
import { listTerms } from "@/lib/code-host";

export const metadata = { title: "Insights" };

const n = (x: number) => x.toLocaleString("en-US");
const pct = (x: number | null) => (x === null ? "–" : `${Math.round(x * 100)}%`);
const span = (d: Duration | null) => (d ? formatSpan(d.medianMs) : "–");
const p75 = (d: Duration | null, ht: CodeHostTerms) => (d ? `p75 ${formatSpan(d.p75Ms)} · ${n(d.count)} ${ht.abbrs}` : `No ${ht.abbrs} yet`);
const weekLabel = (d: Date) => d.toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

export default async function InsightsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const ht = await listTerms();
  const blocked = await denial("view_usage");
  if (blocked) return <NoAccess reason={blocked} />;
  const sp = await searchParams;
  const me = await currentUser();
  const i = await loadInsights(me, { period: sp.period, team: sp.team, workspace: sp.workspace, blueprint: sp.blueprint, followUpDays: sp.followUpDays });
  const r = i.report;

  const params = new URLSearchParams();
  if (i.period.key !== "30d") params.set("period", i.period.key);
  if (i.filters.team) params.set("team", i.filters.team);
  if (i.filters.workspace) params.set("workspace", i.filters.workspace);
  if (i.filters.blueprint) params.set("blueprint", i.filters.blueprint);
  if (sp.followUpDays) params.set("followUpDays", String(i.filters.followUpDays));
  const exportHref = (what: "summary" | "prs" | "code-hosts") => `/admin/insights/export?${new URLSearchParams([...params.entries(), ["what", what]])}`;
  const nothing = r.runsStarted === 0 && r.prsOpened === 0 && r.prsMerged === 0 && r.activeUsers === 0;
  const noTeams = !i.everyone && i.options.teams.length === 0;

  return (
    <div className="page">
      <PageHeader title="Insights" description={`What agent work delivered: ${ht.changes} merged, how fast, how much rework, and who uses Gustwork. ${i.period.label}.`} />

      <form method="get" action="/admin/insights" className="filters" aria-label="Filters">
        <Select name="period" label="Period" value={i.period.key} options={i.periods.map((p) => ({ value: p.key, label: p.label }))} />
        <Select
          name="team"
          label="Team"
          value={i.filters.team ?? ""}
          options={[{ value: "", label: i.everyone ? "All teams" : "All my teams" }, ...i.options.teams.map((t) => ({ value: t.id, label: t.name })), ...(i.everyone ? [{ value: "none", label: "No team" }] : [])]}
        />
        <Select name="workspace" label="Workspace" value={i.filters.workspace ?? ""} options={[{ value: "", label: "All workspaces" }, ...i.options.workspaces.map((w) => ({ value: w.id, label: w.name }))]} />
        <Select name="blueprint" label="Blueprint" value={i.filters.blueprint ?? ""} options={[{ value: "", label: "All blueprints" }, ...i.options.blueprints.map((b) => ({ value: b, label: b }))]} />
        <button className="btn btn-md">Show</button>
      </form>

      {noTeams ? (
        <div className="empty">
          <strong>You're not in a team yet</strong>
          <p>Insights shows your teams' workspaces. People who manage budgets see every team.</p>
        </div>
      ) : nothing ? (
        <div className="empty">
          <strong>No agent work in this period</strong>
          <p>Figures appear here once runs are handed off and agents open {ht.changes}.</p>
        </div>
      ) : (
        <>
          <Section id="outcomes" title="Outcomes">
            <dl className="figures">
              <Figure label="Runs handed off" value={n(r.runsStarted)} />
              <Figure label={`${ht.abbrs} opened`} value={n(r.prsOpened)} />
              <Figure label={`${ht.abbrs} merged`} value={n(r.prsMerged)} hint={`${n(r.prsClosedUnmerged)} closed without merge`} />
              <Figure label="Merge rate" value={pct(r.mergeRate)} hint={`Of ${ht.abbrs} merged or closed in the period`} />
            </dl>
          </Section>

          <Section id="speed" title="Speed">
            <dl className="figures">
              <Figure label={`Hand-off to ${ht.abbr}`} value={span(r.handoffToPr)} hint={p75(r.handoffToPr, ht)} />
              <Figure label={`${ht.abbr} to first review`} value={span(r.prToFirstReview)} hint={p75(r.prToFirstReview, ht)} />
              <Figure label={`${ht.abbr} to merge`} value={span(r.prToMerge)} hint={p75(r.prToMerge, ht)} />
              <Figure label="Over review SLA" value={n(r.slaBreaches)} hint={`Waited more than ${i.slaHours} h for a first review`} />
            </dl>
          </Section>

          <Section id="help" title="Help and rework">
            <dl className="figures">
              <Figure label="Runs that needed a person" value={n(r.runsNeedingHuman)} hint={`${n(r.takeovers)} take-overs · ${n(r.questions)} questions`} />
              <Figure label="CI rounds per run" value={r.ciRoundsPerRun === null ? "–" : r.ciRoundsPerRun.toFixed(1)} hint={`${n(r.ciRounds)} rounds in all`} />
              <Figure label={`Merged ${ht.abbrs} needing follow-up`} value={n(r.followUps.length)} hint={`Reverted, fixed or rolled back within ${i.filters.followUpDays} days`} />
              <Figure label={`Cost per merged ${ht.abbr}`} value={r.costPerMergedPr === null ? "–" : usd(r.costPerMergedPr)} hint={`${usd(r.costUsd)} on runs handed off`} />
            </dl>
          </Section>

          <Section id="adoption" title="Adoption">
            <dl className="figures">
              <Figure label="Active people" value={n(r.activeUsers)} hint="Started a run, wrote in a session or reviewed a plan" />
              <Figure label="Plans written" value={n(r.plansWritten)} />
              <Figure label="Plans approved" value={n(r.plansApproved)} />
              <Figure label="Runs per active person" value={r.activeUsers ? (r.runsStarted / r.activeUsers).toFixed(1) : "–"} />
            </dl>
          </Section>

          <Trend points={i.trend} />

          {i.byTeam.length > 0 && <TeamTable rows={i.byTeam} />}

          {i.byCostCentre.length > 0 && <TeamTable rows={i.byCostCentre} by="cost centre" />}

          {i.byHost.length > 0 && <TeamTable rows={i.byHost} by="code host" />}

          <AdoptionTable insights={i} />

          <BacklogTable insights={i} terms={ht} />

          {r.followUps.length > 0 && <FollowUps report={r} insights={i} />}

          <p className="table-foot">
            {i.everyone ? "" : "Showing your teams' workspaces. People who manage budgets see every team. "}
            Runs, take-overs, questions, CI rounds and cost count in the period the run was handed off; {ht.abbrs} on the day they were opened, first reviewed by a person, merged or
            closed, as {i.hosts.length > 1 ? "each code host" : ht.name} shows them. Only {ht.abbrs} agents opened count, and only {ht.abbrs} Gustwork knows about are recognized as reverts or fixes.{" "}
            {i.filters.blueprint ? "Active people and plans are not narrowed by blueprint. " : ""}
            <a className="link" href={exportHref("summary")}>
              Export CSV
            </a>{" "}
            ·{" "}
            <a className="link" href={exportHref("prs")}>
              Export {ht.abbrs}
            </a>
            {i.byHost.length > 0 && (
              <>
                {" "}
                ·{" "}
                <a className="link" href={exportHref("code-hosts")}>
                  Export by code host
                </a>
              </>
            )}
          </p>
        </>
      )}
    </div>
  );
}

function Select({ name, label, value, options }: { name: string; label: string; value: string; options: { value: string; label: string }[] }) {
  return (
    <label className="row">
      <span className="sr-only">{label}</span>
      <select name={name} className="select" defaultValue={value} aria-label={label}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section className="section" aria-labelledby={`${id}-title`}>
      <div className="section-head">
        <h2 id={`${id}-title`} className="section-title">
          {title}
        </h2>
      </div>
      {children}
    </section>
  );
}

function Figure({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="figure">
      <dt>{label}</dt>
      <dd>
        {value}
        {hint && <span className="faint" style={{ display: "block", fontSize: 12, lineHeight: "18px", fontWeight: 400 }}>{hint}</span>}
      </dd>
    </div>
  );
}

/** PRs merged per week as bars, with every weekly figure as a table for screen readers and copying. */
async function Trend({ points }: { points: TrendPoint[] }) {
  const ht = await listTerms();
  const max = Math.max(...points.map((p) => p.prsMerged), 1);
  return (
    <Section id="trend" title={`${ht.abbrs} merged per week`}>
      <div className="spend-chart" aria-hidden="true">
        {points.map((p) => (
          <span key={p.week.toISOString()} title={`Week of ${weekLabel(p.week)}: ${n(p.prsMerged)} merged`} data-empty={p.prsMerged === 0 ? "" : undefined} style={{ height: `${(p.prsMerged / max) * 100}%` }} />
        ))}
      </div>
      <div className="chart-axis" aria-hidden="true">
        <span>{points[0] && weekLabel(points[0].week)}</span>
        <span>{points.at(-1) && weekLabel(points.at(-1)!.week)}</span>
      </div>
      <details style={{ marginTop: 8 }}>
        <summary className="link">View as table</summary>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Week of</th>
                <th className="num">Runs handed off</th>
                <th className="num">{ht.abbrs} opened</th>
                <th className="num">{ht.abbrs} merged</th>
                <th className="num">Active people</th>
              </tr>
            </thead>
            <tbody>
              {points.map((p) => (
                <tr key={p.week.toISOString()}>
                  <td>{weekLabel(p.week)}</td>
                  <td className="num">{n(p.runsStarted)}</td>
                  <td className="num">{n(p.prsOpened)}</td>
                  <td className="num">{n(p.prsMerged)}</td>
                  <td className="num">{n(p.activeUsers)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </Section>
  );
}

async function TeamTable({ rows, by = "team" }: { rows: Insights["byTeam"]; by?: "team" | "cost centre" | "code host" }) {
  const ht = await listTerms();
  return (
    <Section id={by === "team" ? "teams" : by === "code host" ? "code-hosts" : "cost-centres"} title={`By ${by}`}>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{by === "team" ? "Team" : by === "code host" ? "Code host" : "Cost centre"}</th>
              <th className="num">Runs</th>
              <th className="num">{ht.abbrs} opened</th>
              <th className="num">Merged</th>
              <th className="num">Merge rate</th>
              <th className="num">{ht.abbr} to merge</th>
              <th className="num">Needed a person</th>
              <th className="num">Follow-up</th>
              <th className="num">Active people</th>
              <th className="num">Per merged {ht.abbr}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ key, name, report: t }) => (
              <tr key={key}>
                <td className="strong">{name}</td>
                <td className="num">{n(t.runsStarted)}</td>
                <td className="num">{n(t.prsOpened)}</td>
                <td className="num">{n(t.prsMerged)}</td>
                <td className="num">{pct(t.mergeRate)}</td>
                <td className="num">{span(t.prToMerge)}</td>
                <td className="num">{n(t.runsNeedingHuman)}</td>
                <td className="num">{n(t.followUps.length)}</td>
                <td className="num">{n(t.activeUsers)}</td>
                <td className="num">{t.costPerMergedPr === null ? "–" : usd(t.costPerMergedPr)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Section>
  );
}

function AdoptionTable({ insights: i }: { insights: Insights }) {
  if (i.adoption.length === 0) return null;
  return (
    <Section id="active" title="Active people per week">
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Team</th>
              {i.trend.map((p) => (
                <th key={p.week.toISOString()} className="num">
                  {weekLabel(p.week)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {i.adoption.map((a) => (
              <tr key={a.key}>
                <td className="strong">{a.name}</td>
                {a.weeks.map((w, k) => (
                  <td key={k} className="num">
                    {w === 0 ? <span className="faint">0</span> : n(w)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Section>
  );
}

/** The review backlog per workspace (gustwork#214): what a workspace's cap on open agent PRs is about. */
function BacklogTable({ insights: i, terms: ht }: { insights: Insights; terms: CodeHostTerms }) {
  if (i.backlog.length === 0) return null;
  return (
    <Section id="backlog" title={`Open agent ${ht.abbrs} per week`}>
      <div className="table-wrap">
        <table className="table">
          <caption className="sr-only">Agent {ht.changes} open and not merged or closed at the end of each week, per workspace</caption>
          <thead>
            <tr>
              <th>Workspace</th>
              {i.trend.map((p) => (
                <th key={p.week.toISOString()} className="num">
                  {weekLabel(p.week)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {i.backlog.map((b) => (
              <tr key={b.key}>
                <td className="strong">{b.name}</td>
                {b.weeks.map((w, k) => (
                  <td key={k} className="num">
                    {w === 0 ? <span className="faint">0</span> : n(w)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="table-foot">
        At the end of each week (so far, for this week). Approved {ht.abbrs} count until they are merged; a workspace&apos;s review cap counts only those not approved, and a stack once.
      </p>
    </Section>
  );
}

async function FollowUps({ report, insights: i }: { report: InsightsReport; insights: Insights }) {
  const ht = await listTerms();
  // Each change in its own host's words, and named by host when there are several (gustwork#212).
  const several = i.hosts.length > 1;
  const ref = (c: { repo: string; number: number; workspaceId: string }) => {
    const t = codeHostTerms(i.hostOf(c.workspaceId));
    return `${c.repo}${t.sigil}${c.number}${several ? ` (${t.name})` : ""}`;
  };
  return (
    <Section id="follow-ups" title={`Merged ${ht.abbrs} needing follow-up`}>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{ht.Change}</th>
              <th>Why</th>
              <th>Follow-up</th>
            </tr>
          </thead>
          <tbody>
            {report.followUps.map((f) => (
              <tr key={f.pr.id}>
                <td>
                  <a className="link" href={f.pr.url}>
                    {ref(f.pr)}
                  </a>{" "}
                  <span className="muted">{f.pr.title}</span>
                </td>
                <td>
                  <Badge tone={f.reason === "rolled_back" || f.reason === "deploy_failed" ? "bad" : "warn"}>{FOLLOW_UP_LABEL[f.reason]}</Badge>
                </td>
                <td>
                  {f.by ? (
                    <a className="link" href={f.by.url}>
                      {ref(f.by)}
                    </a>
                  ) : f.reason === "rolled_back" || f.reason === "deploy_failed" ? (
                    <span className="faint">Deploy</span>
                  ) : (
                    // The revert or fix is in a workspace this person can't see.
                    <span className="faint">Another team's {ht.abbr}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Section>
  );
}
