/**
 * The suite's report: what each scenario did step by step, how long it took, what the model
 * cost and how many CI rounds each run needed, plus the trend across nightly runs.
 * Pure functions, so the report is tested without a run (unit/report.test.ts).
 */

export interface StepResult {
  name: string;
  status: "passed" | "failed" | "skipped";
  ms: number;
  error?: string;
  /** The run this step was waiting on, when it had one: its timeline is where to look. */
  runId?: string;
}

export interface RunSummary {
  id: string;
  blueprint: string;
  status: string;
  wallMs: number | null;
  /** Null when the model has no price. */
  costUsd: number | null;
  inputTokens: number;
  outputTokens: number;
  modelCalls: number;
  /** Times the run waited for CI and got a result. */
  ciRounds: number;
  /** Of those, the rounds that came back failing. */
  ciFailures: number;
  pullRequests: string[];
  error?: string;
  /** Paths inside the results directory. */
  timeline: string;
  events: string;
}

export interface ScenarioResult {
  id: string;
  title: string;
  status: "passed" | "failed" | "skipped" | "not_run";
  startedAt: string;
  wallMs: number;
  steps: StepResult[];
  runs: RunSummary[];
  /** Paths inside the results directory; set when the scenario failed. */
  logs?: { web?: string; worker?: string };
  trace?: string;
  notes?: Record<string, string>;
}

export interface Report {
  startedAt: string;
  finishedAt: string;
  commit: string;
  ref: string;
  /** "build", or the published version under test. */
  images: string;
  model: string;
  /** Link to the CI run that produced this report, when there is one. */
  url?: string;
  ok: boolean;
  totals: { scenarios: number; passed: number; failed: number; skipped: number; wallMs: number; costUsd: number | null; ciRounds: number; ciFailures: number; runs: number };
  scenarios: ScenarioResult[];
}

export interface RunEventLike {
  at: Date | string;
  event: { type: string; [key: string]: unknown };
}

const CI_ROUND = /^CI round (\d+): (\w+)/;

/** Counts CI rounds from the engine's "CI round 2: success" log lines. A stack counts every pull request's rounds. */
export function ciRounds(events: RunEventLike[]): { rounds: number; failures: number } {
  let rounds = 0;
  let failures = 0;
  for (const { event } of events) {
    const m = event.type === "log" && typeof event.message === "string" ? CI_ROUND.exec(event.message) : null;
    if (!m) continue;
    rounds++;
    if (m[2] === "failure") failures++;
  }
  return { rounds, failures };
}

export const pullRequestsOf = (events: RunEventLike[]) => [...new Set(events.filter((e) => e.event.type === "pr.opened" && typeof e.event.url === "string").map((e) => e.event.url as string))];

const sumCost = (costs: (number | null)[]) => (costs.some((c) => c === null) ? null : costs.reduce<number>((a, c) => a + (c ?? 0), 0));

export function buildReport(scenarios: ScenarioResult[], meta: Pick<Report, "startedAt" | "finishedAt" | "commit" | "ref" | "images" | "model" | "url">): Report {
  const runs = scenarios.flatMap((s) => s.runs);
  const count = (status: ScenarioResult["status"]) => scenarios.filter((s) => s.status === status).length;
  const failed = count("failed") + count("not_run");
  return {
    ...meta,
    // A run that ran nothing proves nothing: it is not green.
    ok: failed === 0 && count("passed") > 0,
    totals: {
      scenarios: scenarios.length,
      passed: count("passed"),
      failed,
      skipped: count("skipped"),
      wallMs: new Date(meta.finishedAt).getTime() - new Date(meta.startedAt).getTime(),
      costUsd: sumCost(runs.map((r) => r.costUsd)),
      ciRounds: runs.reduce((a, r) => a + r.ciRounds, 0),
      ciFailures: runs.reduce((a, r) => a + r.ciFailures, 0),
      runs: runs.length,
    },
    scenarios,
  };
}

export function formatMs(ms: number | null): string {
  if (ms === null) return "n/a";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export const formatUsd = (usd: number | null) => (usd === null ? "no price" : `$${usd.toFixed(usd < 1 ? 3 : 2)}`);

const WORD = { passed: "Passed", failed: "Failed", skipped: "Skipped", not_run: "Did not run" } as const;
const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
const scenarioCost = (s: ScenarioResult) => sumCost(s.runs.map((r) => r.costUsd));

/**
 * The report as Markdown, for the CI job summary and the results directory. Links are paths
 * inside the results directory; `artifactUrl` says where to download it when it is read on GitHub.
 */
export function renderReport(report: Report, opts: { artifactUrl?: string; excerpts?: Record<string, string>; links?: boolean } = {}): string {
  // Files are linked where the report sits next to them (results/report.md). In the CI job summary
  // a relative link leads nowhere, so there they are paths to look up in the artifact.
  const file = (label: string, path: string) => (opts.links === false ? `${label} \`${path}\`` : `[${label}](${path})`);
  const t = report.totals;
  const out: string[] = [
    `# Gustwork end-to-end suite: ${report.ok ? "passed" : "failed"}`,
    "",
    `${t.passed} of ${t.scenarios} scenarios passed${t.failed ? `, ${t.failed} failed` : ""}${t.skipped ? `, ${t.skipped} skipped` : ""}. ` +
      `Wall time ${formatMs(t.wallMs)}, model cost ${formatUsd(t.costUsd)}, ${t.runs} runs, ${t.ciRounds} CI rounds (${t.ciFailures} failing).`,
    "",
    `Commit \`${report.commit.slice(0, 12)}\` on \`${report.ref}\`, images: ${report.images}, model: ${report.model}.${report.url ? ` [CI run](${report.url}).` : ""}`,
    ...(opts.artifactUrl ? ["", `Timelines, logs and traces are in the [report artifact](${opts.artifactUrl}); the paths below are inside it.`] : []),
    "",
    "| Scenario | Result | Wall time | Model cost | CI rounds | Pull requests |",
    "| --- | --- | --- | --- | --- | --- |",
    ...report.scenarios.map((s) => {
      const rounds = s.runs.reduce((a, r) => a + r.ciRounds, 0);
      const prs = [...new Set(s.runs.flatMap((r) => r.pullRequests))].map((url) => `[#${/(\d+)\/?$/.exec(url)?.[1] ?? "?"}](${url})`).join(" ");
      return `| ${cell(s.title)} | ${WORD[s.status]} | ${formatMs(s.wallMs)} | ${formatUsd(scenarioCost(s))} | ${rounds} | ${prs} |`;
    }),
  ];

  for (const s of report.scenarios) {
    out.push("", `## ${s.title}: ${WORD[s.status].toLowerCase()}`, "");
    if (s.steps.length) {
      out.push("| Step | Result | Time |", "| --- | --- | --- |", ...s.steps.map((step) => `| ${cell(step.name)} | ${WORD[step.status]} | ${formatMs(step.ms)} |`));
    }
    for (const step of s.steps.filter((x) => x.status === "failed")) {
      const run = s.runs.find((r) => r.id === step.runId) ?? s.runs.at(-1);
      out.push("", `**Failed step: ${step.name}**`, "", "```", (step.error ?? "no error message").slice(0, 3000), "```", "");
      const links = [
        run && `${file("run timeline", run.timeline)} (${file("events", run.events)})`,
        s.logs?.worker && file("worker log", s.logs.worker),
        s.logs?.web && file("web log", s.logs.web),
        s.trace && file("browser trace", s.trace),
        ...(run?.pullRequests ?? []).map((url) => `[pull request](${url})`),
      ].filter(Boolean);
      if (links.length) out.push(`Look at: ${links.join(", ")}.`);
      const excerpt = run && opts.excerpts?.[run.id];
      if (excerpt) out.push("", `<details><summary>Run ${run.id.slice(0, 8)} (${run.blueprint}, ${run.status}): last events</summary>`, "", "```", excerpt, "```", "", "</details>");
    }
    if (s.runs.length) {
      out.push("", "| Run | Blueprint | Status | Wall time | Model cost | Tokens in / out | CI rounds |", "| --- | --- | --- | --- | --- | --- | --- |");
      for (const r of s.runs) {
        out.push(`| ${opts.links === false ? r.id.slice(0, 8) : `[${r.id.slice(0, 8)}](${r.timeline})`} | ${r.blueprint} | ${r.status} | ${formatMs(r.wallMs)} | ${formatUsd(r.costUsd)} | ${r.inputTokens} / ${r.outputTokens} | ${r.ciRounds}${r.ciFailures ? ` (${r.ciFailures} failing)` : ""} |`);
      }
    }
  }
  return `${out.join("\n")}\n`;
}

/** One line per event, with the time since the run was created. What a failing step links to. */
export function renderTimeline(run: { id: string; blueprint: string; status: string; error?: string | null; createdAt: Date | string }, events: RunEventLike[]): string {
  const t0 = new Date(run.createdAt).getTime();
  const lines = events.map((e) => `${formatMs(new Date(e.at).getTime() - t0).padStart(8)}  ${describeEvent(e.event)}`);
  return [`# Run ${run.id}`, "", `${run.blueprint}, ${run.status}.`, ...(run.error ? ["", "```", run.error, "```"] : []), "", "```", ...lines, "```", ""].join("\n");
}

const short = (v: unknown, n = 300) => {
  const s = typeof v === "string" ? v : JSON.stringify(v ?? "");
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
};

export function describeEvent(e: RunEventLike["event"]): string {
  switch (e.type) {
    case "step.started":
      return `step ${e.step} started (${e.kind})`;
    case "step.finished":
      return `step ${e.step} ${e.ok ? "finished" : "FAILED"}${e.detail ? `: ${short(e.detail, 1200)}` : ""}`;
    case "log":
      return `[${e.step}] ${short(e.message, 600)}`;
    case "agent.activity": {
      const a = (e.activity ?? {}) as { kind?: string; text?: string; tool?: string; target?: string };
      return a.kind === "tool" ? `agent: ${a.tool}${a.target ? ` ${short(a.target, 160)}` : ""}` : `agent: ${short(a.text, 240)}`;
    }
    case "check.finished":
      return `${e.phase} "${e.name}" ${e.ok ? "passed" : e.timedOut ? "timed out" : "FAILED"} (attempt ${e.attempt})${e.output ? `: ${short(e.output, 600)}` : ""}`;
    case "tests.finished":
      return `tests: ran ${e.ran} (${e.count} of ${e.total} files${e.by ? `, by ${e.by}` : ""})${e.ok === false ? " FAILED" : ""}${e.reason ? `, ${e.reason}` : ""}`;
    case "pr.opened":
      return `pull request #${e.number} opened: ${e.url}`;
    case "review.posted":
      return `AI review posted on #${e.number}: ${e.incomplete ? "INCOMPLETE, " : ""}${e.findings} findings, ${e.blocking} blocking`;
    case "question":
      return `question: ${short(e.text, 600)}`;
    case "needs_human":
      return `NEEDS A HUMAN: ${short(e.reason, 1200)}`;
    case "output":
      return `output (${e.kind}): ${short(e.content, 200)}`;
    case "takeover.started":
      return `taken over by ${e.by}`;
    case "takeover.ended":
      return `handed back by ${e.by} (${e.filesChanged} files changed)`;
    case "egress.blocked":
      return `blocked outbound request to ${e.host}:${e.port}`;
    default:
      return `${e.type} ${short(Object.fromEntries(Object.entries(e).filter(([k]) => k !== "type")), 300)}`;
  }
}

// ── Trend ──────────────────────────────────────────────────────────────────

export interface TrendEntry {
  at: string;
  commit: string;
  ref: string;
  images: string;
  model: string;
  url?: string;
  ok: boolean;
  wallMs: number;
  costUsd: number | null;
  ciRounds: number;
  ciFailures: number;
  scenarios: Record<string, { status: ScenarioResult["status"]; wallMs: number; costUsd: number | null; ciRounds: number }>;
}

export const trendEntry = (r: Report): TrendEntry => ({
  at: r.startedAt,
  commit: r.commit,
  ref: r.ref,
  images: r.images,
  model: r.model,
  url: r.url,
  ok: r.ok,
  wallMs: r.totals.wallMs,
  costUsd: r.totals.costUsd,
  ciRounds: r.totals.ciRounds,
  ciFailures: r.totals.ciFailures,
  scenarios: Object.fromEntries(r.scenarios.map((s) => [s.id, { status: s.status, wallMs: s.wallMs, costUsd: scenarioCost(s), ciRounds: s.runs.reduce((a, x) => a + x.ciRounds, 0) }])),
});

/** Adds a run to the trend, oldest first, keeping the newest `keep` runs. A re-run of the same start time replaces its entry. */
export function appendTrend(trend: TrendEntry[], entry: TrendEntry, keep = 180): TrendEntry[] {
  return [...trend.filter((e) => e.at !== entry.at), entry].sort((a, b) => a.at.localeCompare(b.at)).slice(-keep);
}

export function renderTrend(trend: TrendEntry[], show = 30): string {
  const rows = trend.slice(-show).reverse();
  const green = rows.filter((r) => r.ok).length;
  return [
    "# Gustwork end-to-end suite: trend",
    "",
    `${green} of the last ${rows.length} runs passed. Newest first.`,
    "",
    "| Run | Commit | Images | Result | Wall time | Model cost | CI rounds | Failed scenarios |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map((r) => {
      const failed = Object.entries(r.scenarios).filter(([, s]) => s.status === "failed" || s.status === "not_run").map(([id]) => id);
      const when = r.at.slice(0, 16).replace("T", " ");
      return `| ${r.url ? `[${when}](${r.url})` : when} | \`${r.commit.slice(0, 8)}\` | ${r.images} | ${r.ok ? "Passed" : "Failed"} | ${formatMs(r.wallMs)} | ${formatUsd(r.costUsd)} | ${r.ciRounds} (${r.ciFailures} failing) | ${failed.join(", ")} |`;
    }),
    "",
  ].join("\n");
}
