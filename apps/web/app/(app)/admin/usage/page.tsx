import { describeRunCaps, exhausted, FORECAST_AFTER_DAYS, forecastUsd, formatUsd, monthStart, nextMonthStart, percentUsed, uncountedCalls, type BudgetWithSpend } from "@gustwork/core";
import { businessUnits, codeRepos, isHosted, monthState, periodStart as planPeriodStart, planOf, providers, runs, sandboxSecondsSince, spendSince, teams, usageTotals, users, type MonthState, type SpendRow } from "@gustwork/db";
import { priceFor, unpricedModels } from "@gustwork/gateway/pricing";
import { asc, count, eq, inArray } from "drizzle-orm";
import Link from "next/link";
import { closeChargebackMonth, deleteBudget, reopenChargebackMonth } from "@/app/actions";
import { ConfirmDialog } from "@/components/Dialog";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { currentUser, denial, denialAnywhere, organization } from "@/lib/auth";
import { ownership } from "@/lib/units";
import { db } from "@/lib/db";
import { budgetState } from "@/lib/policy";
import { installCaps, orgRunCaps } from "@/lib/run-cap";
import { tokens, usd } from "@/lib/usage";
import { costPerPr, formatHours, GROUPS, recentMonths, type GroupKey, type UsageGroup } from "@/lib/usage-report";
import { budgetsFor, chargebackScope, loadBreakdown, loadDailySpend, usageScope } from "./data";
import { DeployRatesTab } from "./Deploys";
import { NewBudgetDialog, type ScopeOption } from "./NewBudgetDialog";
import { RunCapForm } from "./RunCapForm";
import { hostTerms } from "@/lib/code-host";

export const metadata = { title: "Usage" };

const TABS = [{ key: "budgets", label: "Budgets" }, ...GROUPS.map((g) => ({ key: g.key, label: `By ${g.label.toLowerCase()}` })), { key: "deploys", label: "Deploys" }] as const;
type Tab = "budgets" | GroupKey | "deploys";

const sum = (rows: readonly SpendRow[]) => rows.reduce((n, r) => n + r.costUsd, 0);
const monthLabel = (d: Date) => d.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

export default async function UsagePage({ searchParams }: { searchParams: Promise<{ tab?: string; month?: string; env?: string }> }) {
  const ht = await hostTerms();
  // A business unit's admin sees their unit's usage whatever their role.
  const blocked = await denialAnywhere("view_usage");
  if (blocked) return <NoAccess reason={blocked} />;
  const { tab: rawTab, month: rawMonth, env } = await searchParams;
  const picked: Tab = TABS.some((t) => t.key === rawTab) ? (rawTab as Tab) : "budgets";

  const now = new Date();
  const start = monthStart(now);
  const lastStart = monthStart(new Date(start.getTime() - 1));
  const [me, org, readOnly, own, budgets, thisMonth, lastMonth, teamRows, providerRows, unitRows, peopleRows] = await Promise.all([
    currentUser(),
    organization(),
    denial("manage_budgets"),
    ownership("manage_budgets"),
    budgetState(),
    spendSince(db, start),
    spendSince(db, lastStart, start),
    db.select({ id: teams.id, name: teams.name }).from(teams).orderBy(asc(teams.name)),
    db.select().from(providers).orderBy(asc(providers.createdAt)),
    db.select({ id: businessUnits.id, name: businessUnits.name }).from(businessUnits).orderBy(asc(businessUnits.name)),
    db.select({ id: users.id, name: users.name }).from(users).where(eq(users.status, "active")).orderBy(asc(users.name)),
  ]);
  // A unit's admin whose role lacks View usage sees their units' usage and nothing of the organization's:
  // every figure, the chart, the budgets and the breakdown come from the units' runs only.
  const scope = usageScope(me) ?? "units";
  const unitsOnly = scope === "units";
  const tab: Tab = unitsOnly && picked === "deploys" ? "budgets" : picked;
  // Without "Manage budgets", people see the org's totals, and the breakdown of their own teams and runs.
  const breakdown = await loadBreakdown({ month: rawMonth, group: tab === "budgets" || tab === "deploys" ? "teams" : tab, me, everyone: !readOnly, scope, now });
  const { from: periodStart, total } = breakdown;
  const days = await loadDailySpend({ from: periodStart, to: breakdown.to, runIds: breakdown.runIds });
  const current = periodStart.getTime() === start.getTime();
  const month = periodStart.toISOString().slice(0, 7);
  // An ended month is closed (frozen) or open (gustwork#224); this month is always open.
  const closing = current || unitsOnly ? null : await monthState(db, month);
  // What a business unit's admin manages here: the budgets of the unit's teams and of the providers it owns.
  const adminTeams = me.adminTeams ?? [];
  const providerUnit = new Map(providerRows.map((p) => [p.id, p.unitId]));
  const manages = (b: { scope: string; scopeId: string | null }) =>
    !readOnly || (b.scope === "team" && adminTeams.includes(b.scopeId ?? "")) || (b.scope === "provider" && own.denied(providerUnit.get(b.scopeId ?? "") ?? null) === null);
  const visibleBudgets = budgetsFor(budgets, { me, scope, everyone: !readOnly, providerUnit, seesUnit: own.sees });
  const canChargeBack = chargebackScope(me);

  const spent = total.modelUsd;
  const forecast = current ? forecastUsd(spent, now) : null;
  const orgBudget = unitsOnly ? undefined : budgets.find((b) => b.scope === "org");
  const budgeted = orgBudget?.amountUsd ?? (unitsOnly ? visibleBudgets : budgets).filter((b) => b.scope === "team").reduce((n, b) => n + b.amountUsd, 0);
  const monthName = monthLabel(periodStart);
  const perPr = costPerPr(total);
  const monthParam = current ? "" : `month=${periodStart.toISOString().slice(0, 7)}`;
  const tabHref = (key: Tab) => {
    const q = [key === "budgets" ? "" : `tab=${key}`, monthParam].filter(Boolean).join("&");
    return q ? `/admin/usage?${q}` : "/admin/usage";
  };

  // Models a new budget or the cap per run could not count (gustwork#398).
  const unpriced = [...new Set(providerRows.filter((p) => p.enabled).flatMap(unpricedModels))];
  const scopeOption = (value: string, label: string, group: ScopeOption["group"], pick: (r: SpendRow) => boolean, without = unpriced): ScopeOption => {
    const spentUsd = sum(thisMonth.filter(pick));
    return { value, label, group, spentUsd, lastMonthUsd: sum(lastMonth.filter(pick)), forecastUsd: forecastUsd(spentUsd, now), unpriced: without };
  };
  const scopes: ScopeOption[] = [
    scopeOption("org", org.name, "Organization", () => true),
    ...unitRows.map((u) => scopeOption(`unit:${u.id}`, u.name, "Business units", (r) => r.unitId === u.id)),
    ...teamRows.map((t) => scopeOption(`team:${t.id}`, t.name, "Teams", (r) => r.teamId === t.id)),
    ...peopleRows.map((u) => scopeOption(`person:${u.id}`, u.name, "People", (r) => r.userId === u.id)),
    ...providerRows.map((p) => scopeOption(`provider:${p.id}`, p.name, "Model providers", (r) => r.providerId === p.id, unpricedModels(p))),
  ].filter((s) => {
    const [scope, scopeId = null] = s.value.split(":");
    return manages({ scope: scope!, scopeId });
  });
  const dialog = (primary: boolean) => <NewBudgetDialog scopes={scopes} unavailable={scopes.length ? null : readOnly} primary={primary} />;
  const tabs = TABS.filter((t) => (t.key !== "units" || own.units.length > 0) && (t.key !== "deploys" || !unitsOnly));

  return (
    <div className="page">
      <PageHeader
        title="Usage"
        description={unitsOnly ? `What agents spent in ${monthName} in the business units you administer, against the budgets that limit it.` : `What agents spent in ${monthName}, against the budgets that limit it.`}
        actions={
          <>
            <form method="get" action="/admin/usage" className="row" aria-label="Period">
              {tab !== "budgets" && <input type="hidden" name="tab" value={tab} />}
              <label className="row">
                <span className="sr-only">Month</span>
                <select name="month" className="select" defaultValue={periodStart.toISOString().slice(0, 7)}>
                  {recentMonths(now).map((m) => (
                    <option key={m} value={m}>
                      {monthLabel(new Date(`${m}-01T00:00:00Z`))}
                    </option>
                  ))}
                </select>
              </label>
              <button className="btn btn-md">Show month</button>
            </form>
            {canChargeBack && (
              <a className="btn btn-md" href={`/admin/usage/chargeback${monthParam ? `?${monthParam}` : ""}`} title="Spend per cost centre, business unit and team for this month, with a total">
                Chargeback CSV
              </a>
            )}
            {dialog(true)}
          </>
        }
      />

      <dl className="figures">
        <Figure label={current ? "Model spend this month" : "Model spend"} value={formatUsd(spent)} />
        <Figure
          label="Forecast"
          value={!current ? "–" : forecast === null ? "Too early" : formatUsd(forecast)}
          hint={!current ? "Only for this month" : forecast === null ? `From day ${FORECAST_AFTER_DAYS + 1}` : undefined}
        />
        <Figure label="Budgeted" value={budgeted ? formatUsd(budgeted) : "No limit"} />
        <Figure label="Runs" value={total.runs.toLocaleString("en-US")} />
      </dl>
      <dl className="figures">
        <Figure
          label="Sandbox time"
          value={formatHours(total.sandboxMs)}
          hint={total.sandboxMs === 0 ? undefined : total.sandboxUnpricedMs === total.sandboxMs ? "No hourly rate set" : `${usd(total.sandboxUsd)}${total.sandboxUnpricedMs ? " + time without a rate" : ""}`}
        />
        <Figure label="Total cost" value={formatUsd(total.totalUsd)} hint="Model spend and sandbox time" />
        <Figure label={`Cost per ${ht.abbr}`} value={perPr === null ? `No ${ht.abbrs}` : usd(perPr)} hint={`${total.prs.toLocaleString("en-US")} ${ht.abbrs} opened`} />
        <Figure
          label="Spent on failed runs"
          value={formatUsd(total.failedUsd)}
          hint={total.totalUsd > 0 ? `${Math.round((total.failedUsd / total.totalUsd) * 100)}% of the total` : undefined}
        />
      </dl>

      {!current && !unitsOnly && <MonthStatus month={month} monthName={monthName} state={closing} canChange={!readOnly} />}

      {isHosted() && !unitsOnly && <PlanUsage from={periodStart} to={breakdown.to} current={current} now={now} />}

      <DailyChart days={days} month={periodStart} now={now} />

      <nav className="tabs" aria-label="Usage" style={{ marginTop: 32 }}>
        {tabs.map((t) => (
          <Link key={t.key} href={tabHref(t.key)} className="tab" aria-current={t.key === tab ? "page" : undefined}>
            {t.label}
          </Link>
        ))}
      </nav>

      {tab === "budgets" &&
        (visibleBudgets.length === 0 ? (
          <div className="empty">
            <strong>No budgets yet</strong>
            <p>Agents spend without limit until you add a budget.</p>
          </div>
        ) : (
          <BudgetsTable
            budgets={visibleBudgets}
            // Budget floors (gustwork#190): one the organization set stays unless the organization removes it.
            removable={new Set(visibleBudgets.filter((b) => manages(b) && (!readOnly || !b.row.setByOrganization)).map((b) => b.id))}
            floors={new Set(visibleBudgets.filter((b) => b.row.setByOrganization && b.scope !== "org").map((b) => b.id))}
            now={now}
          />
        ))}

      {tab === "budgets" && !unitsOnly && (
        <section className="section" aria-labelledby="run-cap-title" style={{ marginTop: 32 }}>
          <div className="section-head">
            <h2 id="run-cap-title" className="section-title">
              Cap per run
            </h2>
          </div>
          <p className="muted">
            {describeRunCaps(orgRunCaps(org)) ?? "Nothing caps a single run."} The model gateway stops a run that goes over, whatever the monthly budgets say. The token cap is set for the whole install
            (<code>GUSTWORK_RUN_TOKEN_BUDGET</code>).
          </p>
          {!readOnly && <RunCapForm usd={org.runBudgetUsd} ceilingUsd={installCaps().usd ?? null} unpriced={unpriced} />}
        </section>
      )}

      {tab === "deploys" && (
        <DeployRatesTab
          from={periodStart}
          to={breakdown.to}
          monthName={monthName}
          allEnvs={env === "all"}
          envHref={(all) => `${tabHref("deploys")}${all ? "&env=all" : ""}`}
        />
      )}

      {tab !== "budgets" && tab !== "deploys" && (
        <BreakdownTable
          group={tab}
          rows={breakdown.rows}
          budgets={tab === "teams" ? new Map(budgets.flatMap((b) => (b.scope === "team" && b.scopeId && current ? [[b.scopeId, b] as const] : []))) : undefined}
          price={
            tab === "models"
              ? (model) => {
                  const p = providerRows.find((p) => p.models.includes(model));
                  const price = priceFor(model, p?.prices, p);
                  return price ? `$${price.input} in, $${price.output} out` : "No price set";
                }
              : undefined
          }
          exportHref={`/admin/usage/export?group=${tab}${monthParam ? `&${monthParam}` : ""}`}
          partial={unitsOnly ? "units" : readOnly ? "own" : null}
        />
      )}
    </div>
  );
}

async function BreakdownTable({
  group,
  rows,
  budgets,
  price,
  exportHref,
  partial,
}: {
  group: GroupKey;
  rows: UsageGroup[];
  budgets?: Map<string, BudgetWithSpend>;
  price?: (model: string) => string;
  exportHref: string;
  partial: "units" | "own" | null;
}) {
  const ht = await hostTerms();
  const label = GROUPS.find((g) => g.key === group)!.label;
  if (rows.length === 0) {
    return (
      <div className="empty">
        <strong>No usage yet</strong>
        <p>Costs appear here after your first run.</p>
      </div>
    );
  }
  return (
    <>
      <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>{label}</th>
            {price && <th>Price per million tokens</th>}
            <th className="num">Runs</th>
            <th className="num">{ht.abbrs}</th>
            <th className="num">Tokens</th>
            <th className="num">Model spend</th>
            <th className="num">Sandbox</th>
            <th className="num">Total</th>
            <th className="num">Per {ht.abbr}</th>
            <th className="num">On failed runs</th>
            {budgets && <th>Budget</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((g) => {
            const perPr = costPerPr(g);
            const b = budgets?.get(g.key);
            const pct = b ? percentUsed(b) : 0;
            return (
              <tr key={g.key}>
                <td className="strong">
                  <span className={group === "models" || group === "blueprints" ? "code" : undefined}>{g.name}</span>
                  {g.unpriced > 0 && (
                    <span className="faint" style={{ display: "block", fontSize: 12, fontWeight: 400 }}>
                      {g.unpriced.toLocaleString("en-US")} calls without a price
                    </span>
                  )}
                </td>
                {price && <td className="muted">{price(g.key)}</td>}
                <td className="num">{g.runs.toLocaleString("en-US")}</td>
                <td className="num">{g.prs.toLocaleString("en-US")}</td>
                <td className="num">{tokens(g.tokens)}</td>
                <td className="num">{usd(g.modelUsd)}</td>
                <td className="num" title={formatHours(g.sandboxMs)}>
                  {g.sandboxMs === 0 ? "–" : g.sandboxUnpricedMs === g.sandboxMs ? formatHours(g.sandboxMs) : usd(g.sandboxUsd)}
                </td>
                <td className="num strong">{usd(g.totalUsd)}</td>
                <td className="num">{perPr === null ? "–" : usd(perPr)}</td>
                <td className="num">{g.failedUsd ? usd(g.failedUsd) : "–"}</td>
                {budgets && (
                  <td>
                    {b ? (
                      <span className="meter" data-tone={pct >= 100 ? "bad" : pct >= 80 ? "warn" : undefined}>
                        <span className="meter-bar" aria-hidden="true">
                          <span style={{ width: `${Math.min(pct, 100)}%` }} />
                        </span>
                        <span>{pct}%</span>
                      </span>
                    ) : (
                      <span className="faint">None</span>
                    )}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>
      <p className="table-foot">
        {partial === "units"
          ? "Showing the business units you administer. "
          : partial === "own"
            ? group === "people"
              ? "Showing only your own runs. People who manage budgets see everyone's. "
              : "Showing your teams' workspaces, the business units you administer and your own runs. "
            : ""}
        Model spend counts in the month of each call; runs, {ht.abbrs} and sandbox time in the month the run started. Sandbox cost uses the hourly rate each run started
        with (Settings &gt; Environments). {ht.abbrs} are those agents opened. <a className="link" href={exportHref}>Export CSV</a>
      </p>
    </>
  );
}

const GB = 1e9;
const ofLimit = (limit: number | null, unit = "") => (limit === null ? "No limit" : `of ${limit.toLocaleString("en-US")}${unit}`);

/**
 * Hosted: the organization's plan and the usage that is billed, from the same rows sent to the billing
 * provider (usage_events, docs/hosted.md section 4). Sandbox time is counted as each run attempt ends.
 */
async function PlanUsage({ from, to, current, now }: { from: Date; to: Date; current: boolean; now: Date }) {
  const plan = await planOf(db);
  const { limits } = plan;
  const allowanceFrom = planPeriodStart(plan.period, now);
  const [billed, allowanceUsed, [running], [seats], [repos]] = await Promise.all([
    usageTotals(db, from, to),
    sandboxSecondsSince(db, allowanceFrom),
    db.select({ n: count() }).from(runs).where(inArray(runs.status, ["running", "taken_over"])),
    db.select({ n: count() }).from(users).where(eq(users.status, "active")),
    db.select({ n: count() }).from(codeRepos).where(eq(codeRepos.excluded, false)),
  ]);
  const hoursHint =
    limits.sandboxHours === null
      ? "No limit"
      : plan.period === "trial"
        ? `${formatHours(allowanceUsed * 1000)} of the trial's ${limits.sandboxHours} h used`
        : current
          ? `of ${limits.sandboxHours} h this month`
          : `${limits.sandboxHours} h a month`;
  return (
    <section className="section" aria-labelledby="plan-title">
      <div className="section-head">
        <h2 id="plan-title" className="section-title">
          {plan.name} plan
        </h2>
        <span className="faint">Billed: sandbox hours, storage and seats. Model spend above is shown, not billed: models use your own keys.</span>
      </div>
      <dl className="figures">
        <Figure label={current ? "Sandbox hours this month" : "Sandbox hours"} value={formatHours(billed.sandboxSeconds * 1000)} hint={hoursHint} />
        <Figure label="Running now" value={(running?.n ?? 0).toLocaleString("en-US")} hint={limits.concurrentRuns === null ? "No limit" : `of ${limits.concurrentRuns} at a time; more wait as "Queued: plan limit reached"`} />
        <Figure label="Seats" value={(seats?.n ?? 0).toLocaleString("en-US")} hint={ofLimit(limits.seats)} />
        <Figure
          label="Storage"
          value={billed.storageBytes === null ? "Not measured yet" : `${(billed.storageBytes / GB).toFixed(2)} GB`}
          hint={`${ofLimit(limits.storageGb, " GB")} · code search ${(repos?.n ?? 0).toLocaleString("en-US")} ${limits.codeSearchRepos === null ? "repositories" : `of ${limits.codeSearchRepos} repositories`}`}
        />
      </dl>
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

/** Daily model spend in a month as bars, with the same numbers as a table for screen readers and copying. */
function DailyChart({ days, month, now }: { days: { day: string; costUsd: number }[]; month: Date; now: Date }) {
  const start = monthStart(month);
  const total = Math.round((nextMonthStart(month).getTime() - start.getTime()) / 86_400_000);
  const byDay = new Map(days.map((d) => [d.day, d.costUsd]));
  const all = Array.from({ length: total }, (_, i) => {
    const d = new Date(start.getTime() + i * 86_400_000);
    const key = d.toISOString().slice(0, 10);
    return { key, label: d.toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }), cost: byDay.get(key) ?? 0, future: d > now };
  });
  const max = Math.max(...all.map((d) => d.cost), 0.01);
  return (
    <section className="section" aria-labelledby="daily-title">
      <div className="section-head">
        <h2 id="daily-title" className="section-title">
          Daily spend
        </h2>
      </div>
      {all.every((d) => d.cost === 0) ? (
        <p className="section-desc">No model spend recorded for this month.</p>
      ) : (
        <>
          <div className="spend-chart" aria-hidden="true">
            {all.map((d) => (
              <span key={d.key} title={`${d.label}: ${formatUsd(d.cost)}`} data-empty={d.cost === 0 ? "" : undefined} style={{ height: `${(d.cost / max) * 100}%`, opacity: d.future ? 0.3 : undefined }} />
            ))}
          </div>
          <div className="chart-axis" aria-hidden="true">
            <span>{all[0]?.label}</span>
            <span>{all.at(-1)?.label}</span>
          </div>
          <details style={{ marginTop: 8 }}>
            <summary className="link">View as table</summary>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Day</th>
                    <th className="num">Spend</th>
                  </tr>
                </thead>
                <tbody>
                  {all
                    .filter((d) => !d.future)
                    .map((d) => (
                      <tr key={d.key}>
                        <td>{d.label}</td>
                        <td className="num">{formatUsd(d.cost)}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </section>
  );
}

const SCOPE_LABEL = { org: "Organization", team: "Team", provider: "Model provider", person: "Person", unit: "Business unit" } as const;

const shortDay = (d: Date) => d.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

/**
 * Whether an ended month's chargeback is frozen (gustwork#224): closed on the 1st, or by hand, and
 * reopened only by someone who manages budgets for the whole organization (audited).
 */
function MonthStatus({ month, monthName, state, canChange }: { month: string; monthName: string; state: MonthState | null; canChange: boolean }) {
  const closed = !!state?.closedAt;
  return (
    <section className="section" aria-labelledby="month-status">
      <div className="row" style={{ gap: 12, flexWrap: "wrap", alignItems: "center" }}>
        <span id="month-status">
          <Badge tone={closed ? "neutral" : "warn"}>{closed ? "Closed" : "Open"}</Badge>
        </span>
        <span className="muted" style={{ flex: "1 1 280px" }}>
          {closed
            ? `${monthName} was closed on ${shortDay(state!.closedAt!)}: who its runs are charged to is frozen, so moving a team or changing a cost centre leaves it as it is.`
            : `${monthName} is open: it follows teams and cost centres as they are set up now.`}
        </span>
        {canChange &&
          (closed ? (
            <ConfirmDialog
              trigger="Reopen month"
              triggerClassName="btn btn-md"
              title={`Reopen ${monthName}?`}
              consequences={
                <p>
                  Its Usage and chargeback follow teams, business units and cost centres as they are set up now, so they can change from what was sent to finance. Close it again to
                  freeze it as it is then. This is recorded in the audit log.
                </p>
              }
              confirmLabel="Reopen month"
              pendingLabel="Reopening…"
              successMessage={`${monthName} reopened`}
              action={reopenChargebackMonth.bind(null, month)}
            />
          ) : (
            <ConfirmDialog
              trigger="Close month"
              triggerClassName="btn btn-md"
              title={`Close ${monthName}?`}
              consequences={<p>Who each of its runs is charged to (team, business unit and cost centre) is frozen as it is now. Later moves and cost centre changes won&apos;t change it.</p>}
              confirmLabel="Close month"
              pendingLabel="Closing…"
              successMessage={`${monthName} closed`}
              action={closeChargebackMonth.bind(null, month)}
            />
          ))}
      </div>
    </section>
  );
}

function status(b: BudgetWithSpend): { tone: "ok" | "warn" | "bad"; label: string } {
  if (exhausted(b)) return b.blocks ? { tone: "bad", label: b.scope === "provider" ? "Using fallbacks" : "Blocking new work" } : { tone: "warn", label: "Over budget" };
  if (b.alertAt.length && percentUsed(b) >= Math.min(...b.alertAt)) return { tone: "warn", label: `Past ${Math.min(...b.alertAt)}%` };
  if (b.uncounted?.length) return { tone: "warn", label: "Not all counted" };
  return { tone: "ok", label: "On track" };
}

function BudgetsTable({ budgets, removable, floors, now }: { budgets: BudgetWithSpend[]; removable: ReadonlySet<string>; floors: ReadonlySet<string>; now: Date }) {
  const readOnly = removable.size === 0;
  return (
    <>
      <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Budget for</th>
            <th>Scope</th>
            <th className="num">Spent</th>
            <th className="num">Budget</th>
            <th>Used</th>
            <th>When reached</th>
            <th>Status</th>
            <th hidden={readOnly}>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {budgets.map((b) => {
            const pct = percentUsed(b);
            const s = status(b);
            const uncounted = uncountedCalls(b);
            return (
              <tr key={b.id}>
                <td className="strong">
                  {b.name}
                  {b.includesSandbox && (
                    <span className="faint" style={{ display: "block", fontSize: 12, fontWeight: 400 }}>
                      Model spend and sandbox time
                    </span>
                  )}
                  {uncounted && (
                    <span className="warn-note" style={{ display: "block", fontSize: 12, fontWeight: 400 }}>
                      Doesn&apos;t count {uncounted}
                    </span>
                  )}
                  {floors.has(b.id) && (
                    <>
                      {" "}
                      <span title="Set by the organization. A business unit's admins can't remove it.">
                        <Badge tone="neutral">Organization</Badge>
                      </span>
                    </>
                  )}
                </td>
                <td className="muted">{SCOPE_LABEL[b.scope]}</td>
                <td className="num" title={b.includesSandbox ? `${formatUsd(b.spentUsd - (b.sandboxUsd ?? 0))} on models, ${formatUsd(b.sandboxUsd ?? 0)} on sandbox time` : undefined}>
                  {formatUsd(b.spentUsd)}
                </td>
                <td className="num">{formatUsd(b.amountUsd)}</td>
                <td>
                  <span className="meter" data-tone={s.tone === "ok" ? undefined : s.tone}>
                    <span className="meter-bar" aria-hidden="true">
                      <span style={{ width: `${Math.min(pct, 100)}%` }} />
                    </span>
                    <span>{pct}%</span>
                  </span>
                </td>
                <td>{!b.blocks ? <Badge tone="neutral">Alerts only</Badge> : b.scope === "provider" ? <Badge tone="warn">Uses fallbacks</Badge> : <Badge tone="bad">Blocks new work</Badge>}</td>
                <td>
                  <Badge tone={s.tone}>{s.label}</Badge>
                </td>
                <td className="row-actions" hidden={readOnly}>
                  {removable.has(b.id) && (
                  <ConfirmDialog
                    trigger={
                      <>
                        Remove<span className="sr-only"> the {b.name} budget</span>
                      </>
                    }
                    triggerClassName="btn btn-ghost btn-danger-quiet"
                    title={`Remove the ${b.name} budget?`}
                    consequences={
                      <p>
                        Spend by {b.name} is no longer limited by this budget, and its alerts stop{b.blocks && exhausted(b) ? ". Work it is blocking right now can start again" : ""}. Other budgets that cover the same runs still
                        apply. What was spent stays in Usage.
                      </p>
                    }
                    confirmLabel="Remove budget"
                    pendingLabel="Removing…"
                    successMessage={`${b.name} budget removed`}
                    action={deleteBudget.bind(null, b.id)}
                  />
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>
      <p className="table-foot">
        Budgets reset on {nextMonthStart(now).toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}. When several apply to a run, the strictest wins.
      </p>
    </>
  );
}
