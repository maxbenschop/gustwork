/**
 * Repo readiness: how much a repository's own gates (local checks, types and
 * lint, CI speed and reliability, coverage, rules files) can be trusted to
 * catch an agent's mistakes. Pure functions only: the worker collects the
 * signals (GitHub history, Gustwork's run data) and stores the report; the web
 * app renders it. Why each gate matters: docs/readiness.md.
 */

import { CONFIG_FILE, configFileIn, LEGACY_LINT_SCRIPT, parseChecksConfig } from "./checks";
import { NO_AFFECTED_TESTS } from "./test-select";

/** One check run on one commit. A re-run of a check is another entry with the same name. */
export interface CheckRunRecord {
  name: string;
  /** null while the check is still running. */
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface CommitChecks {
  sha: string;
  checks: CheckRunRecord[];
}

/** What Gustwork knows about one of its own agent runs in this workspace. */
export interface AgentRunRecord {
  status: "queued" | "running" | "succeeded" | "failed" | "needs_human" | "cancelled" | "taken_over";
  createdAt: string;
  /** CI rounds the run needed (from its `CI round N` logs); null if it never reached CI. */
  ciRounds: number | null;
  /** Seconds the repo's local checks took (the `checks` step, or a legacy `lint` step); null if they didn't run. */
  localCheckSeconds: number | null;
  /** Pushes whose tests ran (`tests.finished`, first attempts), and how many of those used test selection. */
  tests?: { selected: number; total: number };
}

export interface ReadinessSignals {
  /** Every path on the base branch, or null when the tree could not be read. */
  files: string[] | null;
  /** The text of `.gustwork/config.yml` on the base branch, or null when there is none or it couldn't be read. */
  checksConfig?: string | null;
  /** The text of the repo's CI config (e.g. `.github/workflows/*.yml`, joined), or null when there is none or it couldn't be read. */
  ciConfig?: string | null;
  /** Recent commits on the base branch with all their check runs (newest first), or null when unavailable. */
  commits: CommitChecks[] | null;
  /** Gustwork's implementation runs in this workspace over the window, any order. */
  runs: AgentRunRecord[];
  /** ISO time the signals were collected; the "previous vs recent" split for agent outcomes is relative to it. */
  now: string;
}

export const GATE_IDS = ["local_checks", "types_lint", "test_selection", "ci_speed", "ci_reliability", "coverage", "rules", "agent_outcomes"] as const;
export type GateId = (typeof GATE_IDS)[number];

/** `unknown` means there is no data yet to judge by; it never counts against a repo. */
export type GateStatus = "good" | "needs_work" | "missing" | "unknown";

/** Gates an agent run can fix from the Readiness tab. */
export const READINESS_FIXES = ["local_checks", "flaky_tests"] as const;
export type ReadinessFix = (typeof READINESS_FIXES)[number];

export type GateAction = { kind: "agent"; fix: ReadinessFix; label: string } | { kind: "link"; href: string; label: string };

export interface Gate {
  id: GateId;
  label: string;
  status: GateStatus;
  /** The number, in words: "p50 6 min, p90 14 min". */
  value: string;
  /** One line on why this gate matters for agents. */
  why: string;
  /** What to do next; present for every gate that is not good. */
  action?: GateAction;
}

export type ReadinessLevel = "not_ready" | "supervised" | "ready";

export interface FlakyCheck {
  name: string;
  /** Commits on which this check failed and then passed on a re-run. */
  flakes: number;
  runs: number;
}

export interface ReadinessReport {
  level: ReadinessLevel;
  gates: Gate[];
  /** Worst flaky checks first; what the "Fix flaky tests" run works on. */
  flaky: FlakyCheck[];
  computedAt: string;
}

export const READINESS_LEVEL_LABEL: Record<ReadinessLevel, string> = {
  not_ready: "Not ready",
  supervised: "Supervised",
  ready: "Ready",
};

export const READINESS_LEVEL_HINT: Record<ReadinessLevel, string> = {
  not_ready: "The repo can't catch an agent's mistakes on its own yet. Fix the missing gates before handing off real work.",
  supervised: "Agents can work here, but review their pull requests closely: some gates are weak or unmeasured.",
  ready: "The repo's own gates catch most agent mistakes before a human looks.",
};

/** Thresholds from the proposal (issue #76). */
export const READINESS_THRESHOLDS = {
  localCheckSeconds: 60,
  ciP50Minutes: 10,
  flakyRate: 0.02,
  /** At or above this flaky rate CI can't be trusted at all. */
  flakyRateNotReady: 0.1,
  testSelectionShare: 0.8,
  needsHumanRate: 0.25,
  /** Fewer agent runs than this and outcomes are "unknown". */
  minRuns: 3,
} as const;

const DOCS = "https://github.com/maxbenschop/gustwork/blob/main/docs/readiness.md";

const WHY: Record<GateId, string> = {
  local_checks: "Agents fix what they can run. A fast local check catches mistakes in the sandbox, before CI and before a reviewer.",
  types_lint: "A type checker and linter answer in seconds and never guess; they catch the plausible-looking mistakes models make most.",
  test_selection: "Running only the tests a change touches keeps CI fast enough for an agent to iterate within its round limit.",
  ci_speed: "Every CI round an agent waits on is wall-clock time; slow CI means fewer fix attempts and more hand-backs to humans.",
  ci_reliability: "A flaky check teaches agents to ignore red CI, or burns their fix attempts on failures they didn't cause.",
  coverage: "Untested code passes CI whatever the agent changes, so green CI only means something where tests exist.",
  rules: "Short, scoped rules files tell agents the repo's conventions instead of leaving them to guess.",
  agent_outcomes: "How agents actually do here: CI rounds per run and how often they hand work back to a human.",
};

const LABEL: Record<GateId, string> = {
  local_checks: "Local checks",
  types_lint: "Types and lint",
  test_selection: "Test selection",
  ci_speed: "CI speed",
  ci_reliability: "CI reliability",
  coverage: "Coverage",
  rules: "Rules files",
  agent_outcomes: "Agent outcomes",
};

const PASSING = new Set(["success", "neutral", "skipped"]);
const FAILING = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);

const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const median = (xs: number[]) => quantile(xs, 0.5);
export function quantile(xs: number[], q: number): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return s[lo]! + (s[hi]! - s[lo]!) * (i - lo);
}
const pct = (x: number) => `${(x * 100).toFixed(x < 0.1 && x > 0 ? 1 : 0)}%`;
const minutes = (s: number) => (s < 90 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`);

// ── Local checks ───────────────────────────────────────────────────────────

/** What the `checks` step runs before every push: `.gustwork/config.yml`, or the legacy `.gustwork/lint.sh` without one. */
export const LOCAL_CHECK_FILES = [CONFIG_FILE, LEGACY_LINT_SCRIPT];

/** The parsed `.gustwork/config.yml`, or an error message when it doesn't parse; null without one. */
function checksConfigOf(s: ReadinessSignals) {
  if (!s.checksConfig) return null;
  try {
    return parseChecksConfig(s.checksConfig);
  } catch (err) {
    return { error: err instanceof Error ? err.message.split("\n")[0]! : String(err) };
  }
}

function localChecks(s: ReadinessSignals): Gate {
  const g = { id: "local_checks", label: LABEL.local_checks, why: WHY.local_checks } as const;
  const fix: GateAction = { kind: "agent", fix: "local_checks", label: "Add local checks" };
  if (!s.files) return { ...g, status: "unknown", value: "Couldn't read the repository", action: fix };
  const found = LOCAL_CHECK_FILES.filter((f) => s.files!.includes(f));
  if (found.length === 0) return { ...g, status: "missing", value: `No ${CONFIG_FILE}`, action: fix };
  const configFile = configFileIn(found);
  if (configFile) {
    const cfg = checksConfigOf(s);
    if (cfg && "error" in cfg) return { ...g, status: "needs_work", value: `${configFile} doesn't parse: ${cfg.error}`, action: fix };
    if (cfg && cfg.checks.length === 0 && !cfg.tests) return { ...g, status: "needs_work", value: `${configFile} lists no checks`, action: fix };
  }
  const times = s.runs.map((r) => r.localCheckSeconds).filter((x): x is number => x !== null);
  if (times.length === 0) return { ...g, status: "good", value: `${found.join(", ")} present; no timed runs yet` };
  const m = median(times);
  return m < READINESS_THRESHOLDS.localCheckSeconds
    ? { ...g, status: "good", value: `Median ${minutes(m)} over ${times.length} runs` }
    : { ...g, status: "needs_work", value: `Median ${minutes(m)} over ${times.length} runs (aim for under ${READINESS_THRESHOLDS.localCheckSeconds} s)`, action: fix };
}

// ── Types and lint ─────────────────────────────────────────────────────────

/** Toolchains detected from config files at any depth. */
const TOOLCHAINS: { name: string; match: (path: string) => boolean }[] = [
  { name: "TypeScript", match: (p) => /^tsconfig(\..+)?\.json$/.test(base(p)) },
  { name: "ESLint", match: (p) => /^(\.eslintrc(\..+)?|eslint\.config\.(js|mjs|cjs|ts))$/.test(base(p)) },
  { name: "Biome", match: (p) => /^biome\.jsonc?$/.test(base(p)) },
  { name: "mypy", match: (p) => base(p) === "mypy.ini" || base(p) === ".mypy.ini" },
  { name: "Pyright", match: (p) => base(p) === "pyrightconfig.json" },
  { name: "Ruff", match: (p) => base(p) === "ruff.toml" || base(p) === ".ruff.toml" },
  { name: "Sorbet", match: (p) => p === "sorbet/config" || p.endsWith("/sorbet/config") },
  { name: "RuboCop", match: (p) => base(p) === ".rubocop.yml" },
  { name: "golangci-lint", match: (p) => /^\.golangci\.(ya?ml|toml|json)$/.test(base(p)) },
  { name: "Clippy", match: (p) => base(p) === "clippy.toml" || base(p) === ".clippy.toml" },
  { name: "Go", match: (p) => p === "go.mod" },
  { name: "Rust", match: (p) => p === "Cargo.toml" },
];

/** Check names that look like a type check or lint job. */
const TYPES_LINT_CHECK = /\b(lint|type-?check|types|tsc|mypy|pyright|ruff|eslint|biome|sorbet|srb|rubocop|golangci|clippy|vet|static)\b/i;
/** Commands in CI config that run a type check or linter, for repos with one catch-all job ("check", "ci", "build"). */
const TYPES_LINT_COMMAND = /\b(lint|type-?check|tsc|mypy|pyright|ruff|eslint|biome|srb tc|rubocop|golangci-lint|clippy|go vet)\b/i;

/** CI config files the worker reads for `ciConfig`. */
export const CI_CONFIG_FILE = (p: string) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p) || p === ".gitlab-ci.yml" || p === ".circleci/config.yml" || p === ".buildkite/pipeline.yml";

export function detectToolchains(files: string[]): string[] {
  return TOOLCHAINS.filter((t) => files.some((f) => !f.includes("node_modules/") && t.match(f))).map((t) => t.name);
}

/** The latest attempt of each check on one commit. */
function latestAttempts(c: CommitChecks): CheckRunRecord[] {
  const byName = new Map<string, CheckRunRecord>();
  for (const r of c.checks) {
    const prev = byName.get(r.name);
    if (!prev || (r.startedAt ?? "") >= (prev.startedAt ?? "")) byName.set(r.name, r);
  }
  return [...byName.values()];
}

function typesLint(s: ReadinessSignals): Gate {
  const g = { id: "types_lint", label: LABEL.types_lint, why: WHY.types_lint } as const;
  if (!s.files) return { ...g, status: "unknown", value: "Couldn't read the repository" };
  const tools = detectToolchains(s.files);
  const docs: GateAction = { kind: "link", href: `${DOCS}#types-and-lint`, label: "Add a type checker or linter" };
  if (tools.length === 0) return { ...g, status: "missing", value: "No type checker or linter config found", action: docs };
  const latest = s.commits?.find((c) => c.checks.some((r) => r.conclusion !== null));
  const checks = latest ? latestAttempts(latest) : [];
  let wired = checks.filter((r) => TYPES_LINT_CHECK.test(r.name));
  // A catch-all job that runs the type check: judge it by every check on the commit.
  if (wired.length === 0 && s.ciConfig && TYPES_LINT_COMMAND.test(s.ciConfig)) wired = checks;
  if (wired.length === 0) {
    return { ...g, status: "needs_work", value: `${tools.join(", ")} found, but no lint or type check runs in CI`, action: { kind: "link", href: `${DOCS}#types-and-lint`, label: "Run it in CI" } };
  }
  const failing = wired.filter((r) => r.conclusion !== null && !PASSING.has(r.conclusion));
  if (failing.length > 0) {
    return { ...g, status: "needs_work", value: `${failing.map((r) => r.name).join(", ")} failing on the base branch`, action: { kind: "link", href: `${DOCS}#types-and-lint`, label: "Get it green on the base branch" } };
  }
  return { ...g, status: "good", value: `${tools.join(", ")}; ${wired.map((r) => r.name).join(", ")} passing` };
}

// ── Test selection ─────────────────────────────────────────────────────────

function testSelection(s: ReadinessSignals): Gate {
  const g = { id: "test_selection", label: LABEL.test_selection, why: WHY.test_selection } as const;
  const link: GateAction = { kind: "link", href: `${DOCS}#test-selection`, label: "Set up test selection" };
  if (!s.files) return { ...g, status: "unknown", value: "Couldn't read the repository", action: link };
  const configFile = configFileIn(s.files);
  const cfg = configFile ? checksConfigOf(s) : null;
  const tests = cfg && !("error" in cfg) ? cfg.tests : undefined;
  if (!tests) return { ...g, status: "missing", value: `No tests section in ${configFile ?? CONFIG_FILE}`, action: link };
  if (tests.select === "off") return { ...g, status: "needs_work", value: "Configured with select: off; every push runs the full suite or none", action: link };
  let selected = 0;
  let total = 0;
  for (const r of s.runs) {
    selected += r.tests?.selected ?? 0;
    total += r.tests?.total ?? 0;
  }
  if (total === 0) return { ...g, status: "unknown", value: "Configured; no agent pushes have run tests yet", action: link };
  const share = selected / total;
  const value = `${pct(share)} of ${total} ${total === 1 ? "push" : "pushes"} used selection`;
  return share > READINESS_THRESHOLDS.testSelectionShare ? { ...g, status: "good", value } : { ...g, status: "needs_work", value, action: link };
}

// ── CI speed and reliability ───────────────────────────────────────────────

/** The first attempt of each check on a commit, i.e. the run CI did on its own before anyone re-ran anything. */
function firstAttempts(c: CommitChecks): CheckRunRecord[] {
  const byName = new Map<string, CheckRunRecord>();
  for (const r of c.checks) {
    const prev = byName.get(r.name);
    if (!prev || (r.startedAt ?? "") < (prev.startedAt ?? "")) byName.set(r.name, r);
  }
  return [...byName.values()];
}

/**
 * Wall-clock seconds from the first check starting to the last finishing, per
 * commit whose checks all finished. Only first attempts count: a re-run hours
 * later would otherwise stretch the window to the time until the re-run.
 */
export function ciDurations(commits: CommitChecks[]): number[] {
  const out: number[] = [];
  for (const c of commits) {
    const first = firstAttempts(c);
    if (first.length === 0 || first.some((r) => !r.startedAt || !r.completedAt)) continue;
    const start = Math.min(...first.map((r) => Date.parse(r.startedAt!)));
    const end = Math.max(...first.map((r) => Date.parse(r.completedAt!)));
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) out.push((end - start) / 1000);
  }
  return out;
}

function ciSpeed(s: ReadinessSignals): Gate {
  const g = { id: "ci_speed", label: LABEL.ci_speed, why: WHY.ci_speed } as const;
  const link: GateAction = { kind: "link", href: `${DOCS}#ci-speed`, label: "Speed up CI" };
  if (!s.commits) return { ...g, status: "unknown", value: "Couldn't read check history" };
  const d = ciDurations(s.commits);
  if (d.length === 0) return { ...g, status: "missing", value: "No CI checks on recent base-branch commits", action: { kind: "link", href: `${DOCS}#ci-speed`, label: "Add CI" } };
  const p50 = quantile(d, 0.5);
  const p90 = quantile(d, 0.9);
  const value = `p50 ${minutes(p50)}, p90 ${minutes(p90)} over ${d.length} commits`;
  return p50 < READINESS_THRESHOLDS.ciP50Minutes * 60 ? { ...g, status: "good", value } : { ...g, status: "needs_work", value, action: link };
}

/**
 * Flaky checks: a check that failed and then passed on the same commit. The
 * rate is flaky (commit, check) pairs over all finished pairs.
 */
export function flakiness(commits: CommitChecks[]): { rate: number; pairs: number; checks: FlakyCheck[] } {
  const stats = new Map<string, FlakyCheck>();
  let pairs = 0;
  let flaky = 0;
  for (const c of commits) {
    const byName = new Map<string, CheckRunRecord[]>();
    for (const r of c.checks) if (r.conclusion) byName.set(r.name, [...(byName.get(r.name) ?? []), r]);
    for (const [name, attempts] of byName) {
      pairs++;
      const st = stats.get(name) ?? { name, flakes: 0, runs: 0 };
      st.runs++;
      const ordered = [...attempts].sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
      const firstFail = ordered.findIndex((r) => FAILING.has(r.conclusion!));
      if (firstFail >= 0 && ordered.slice(firstFail + 1).some((r) => r.conclusion === "success")) {
        flaky++;
        st.flakes++;
      }
      stats.set(name, st);
    }
  }
  const checks = [...stats.values()].filter((x) => x.flakes > 0).sort((a, b) => b.flakes - a.flakes || a.name.localeCompare(b.name));
  return { rate: pairs ? flaky / pairs : 0, pairs, checks };
}

function ciReliability(s: ReadinessSignals, f: ReturnType<typeof flakiness> | null): Gate {
  const g = { id: "ci_reliability", label: LABEL.ci_reliability, why: WHY.ci_reliability } as const;
  if (!s.commits || !f) return { ...g, status: "unknown", value: "Couldn't read check history" };
  if (f.pairs === 0) return { ...g, status: "unknown", value: "No finished checks to measure" };
  const worst = f.checks.slice(0, 3).map((c) => c.name).join(", ");
  const value = `${pct(f.rate)} flaky over ${f.pairs} check runs${worst ? ` (worst: ${worst})` : ""}`;
  return f.rate < READINESS_THRESHOLDS.flakyRate
    ? { ...g, status: "good", value }
    : { ...g, status: "needs_work", value, action: { kind: "agent", fix: "flaky_tests", label: "Fix flaky tests" } };
}

// ── Coverage ───────────────────────────────────────────────────────────────

const COVERAGE_FILE = (p: string) => ["codecov.yml", ".codecov.yml", ".coveragerc", ".nycrc", ".nycrc.json", "coverage.config.js", ".simplecov"].includes(base(p));
const COVERAGE_CHECK = /\b(codecov|coverage|coveralls)\b/i;

function coverage(s: ReadinessSignals): Gate {
  const g = { id: "coverage", label: LABEL.coverage, why: WHY.coverage } as const;
  const link: GateAction = { kind: "link", href: `${DOCS}#coverage`, label: "Report coverage in CI" };
  const latest = s.commits?.[0] ? latestAttempts(s.commits[0]) : [];
  const check = latest.find((r) => COVERAGE_CHECK.test(r.name));
  if (check) return { ...g, status: "good", value: `Reported by "${check.name}"; trend not tracked yet` };
  if (!s.files) return { ...g, status: "unknown", value: "Couldn't read the repository", action: link };
  const cfg = s.files.find(COVERAGE_FILE);
  if (cfg) return { ...g, status: "good", value: `Configured (${cfg}); trend not tracked yet` };
  return { ...g, status: "needs_work", value: "No coverage reporting found", action: link };
}

// ── Rules ──────────────────────────────────────────────────────────────────

const RULES_FILE = (p: string) =>
  base(p) === "AGENTS.md" || base(p) === "CLAUDE.md" || p.startsWith(".cursor/rules/") || p === ".cursorrules" || p === ".github/copilot-instructions.md";

function rules(s: ReadinessSignals): Gate {
  const g = { id: "rules", label: LABEL.rules, why: WHY.rules } as const;
  const link: GateAction = { kind: "link", href: `${DOCS}#rules-files`, label: "Add an AGENTS.md" };
  if (!s.files) return { ...g, status: "unknown", value: "Couldn't read the repository", action: link };
  const found = s.files.filter((f) => !f.includes("node_modules/") && RULES_FILE(f));
  if (found.length === 0) return { ...g, status: "missing", value: "No AGENTS.md, CLAUDE.md or .cursor/rules", action: link };
  const scoped = found.filter((f) => f.includes("/") && !f.startsWith(".cursor/") && !f.startsWith(".github/")).length;
  const cursor = found.filter((f) => f.startsWith(".cursor/rules/")).length;
  const parts = [`${found.length} ${found.length === 1 ? "file" : "files"}`];
  if (scoped) parts.push(`${scoped} scoped to a directory`);
  if (cursor) parts.push(`${cursor} Cursor ${cursor === 1 ? "rule" : "rules"}`);
  return { ...g, status: "good", value: parts.join(", ") };
}

// ── Agent outcomes ─────────────────────────────────────────────────────────

/** Window the worker collects runs over, and the split for "improving". */
export const OUTCOME_WINDOW_DAYS = 28;

function outcomeStats(runs: AgentRunRecord[]) {
  // A run a person took over needed a human as much as one that handed back.
  const done = runs.filter((r) => r.status === "succeeded" || r.status === "failed" || r.status === "needs_human" || r.status === "taken_over");
  const rounds = done.map((r) => r.ciRounds).filter((x): x is number => x !== null);
  const handedBack = done.filter((r) => r.status !== "succeeded").length;
  return { n: done.length, needsHuman: done.length ? handedBack / done.length : 0, rounds: rounds.length ? rounds.reduce((a, b) => a + b, 0) / rounds.length : null };
}

function agentOutcomes(s: ReadinessSignals): Gate {
  const g = { id: "agent_outcomes", label: LABEL.agent_outcomes, why: WHY.agent_outcomes } as const;
  const all = outcomeStats(s.runs);
  if (all.n < READINESS_THRESHOLDS.minRuns) return { ...g, status: "unknown", value: all.n === 0 ? "No finished agent runs yet" : `Only ${all.n} finished agent ${all.n === 1 ? "run" : "runs"} so far` };
  const split = Date.parse(s.now) - (OUTCOME_WINDOW_DAYS / 2) * 86_400_000;
  const recent = outcomeStats(s.runs.filter((r) => Date.parse(r.createdAt) >= split));
  const before = outcomeStats(s.runs.filter((r) => Date.parse(r.createdAt) < split));
  const trend =
    recent.n >= READINESS_THRESHOLDS.minRuns && before.n >= READINESS_THRESHOLDS.minRuns
      ? recent.needsHuman < before.needsHuman
        ? "improving"
        : recent.needsHuman > before.needsHuman
          ? "getting worse"
          : "steady"
      : null;
  const parts = [`${pct(all.needsHuman)} handed back to a human`];
  if (all.rounds !== null) parts.push(`${all.rounds.toFixed(1)} CI rounds per run`);
  parts.push(`${all.n} runs`);
  if (trend) parts.push(trend);
  const value = parts.join(", ");
  // "Good looks like: improving" (#76). Without a trend, a low hand-back rate is good enough.
  const bad = trend === "getting worse" || (trend !== "improving" && all.needsHuman >= READINESS_THRESHOLDS.needsHumanRate);
  return bad ? { ...g, status: "needs_work", value, action: { kind: "link", href: `${DOCS}#agent-outcomes`, label: "See what agents get stuck on" } } : { ...g, status: "good", value };
}

/** Blueprints whose runs count towards agent outcomes. */
export const OUTCOME_BLUEPRINTS = ["implement-plan", "implement-stack", "readiness-fix"];

/** Builds a run's record from its status and its stored events (`run_events.event` with the row's time). */
export function agentRunRecord(
  run: { status: AgentRunRecord["status"]; createdAt: string },
  events: { event: Record<string, unknown>; createdAt: string }[],
): AgentRunRecord {
  let ciRounds: number | null = null;
  let lintStart: number | null = null;
  let localCheckSeconds: number | null = null;
  const tests = { selected: 0, total: 0 };
  for (const { event: e, createdAt } of events) {
    if (e.type === "log" && typeof e.message === "string") {
      const m = /^CI round (\d+):/.exec(e.message);
      if (m) ciRounds = Math.max(ciRounds ?? 0, Number(m[1]));
    }
    // One per push; a retry after a fix attempt is the same push.
    if (e.type === "tests.finished" && (e.attempt === undefined || e.attempt === 1)) {
      const used = e.ran === "selected" || (e.ran === "none" && e.reason === NO_AFFECTED_TESTS);
      if (e.ran !== "none" || used) {
        tests.total++;
        if (used) tests.selected++;
      }
    }
    if (e.step !== "checks" && e.step !== "lint") continue;
    if (e.type === "step.started") lintStart = Date.parse(createdAt);
    if (e.type === "step.finished" && e.ok === true && lintStart !== null) localCheckSeconds = (Date.parse(createdAt) - lintStart) / 1000;
  }
  return { status: run.status, createdAt: run.createdAt, ciRounds, localCheckSeconds, ...(tests.total ? { tests } : {}) };
}

// ── Report ─────────────────────────────────────────────────────────────────

/** Gates whose absence means a repo can't catch an agent's mistakes on its own. */
const CORE_GATES: GateId[] = ["types_lint", "ci_speed", "ci_reliability"];

/**
 * - Not ready: no type checker or linter, no CI, or CI so flaky its result means nothing.
 * - Ready: local checks, types/lint, CI speed and reliability and rules are all good.
 * - Supervised: everything in between. Unknown gates never count against a repo.
 */
export function readinessLevel(gates: Gate[], flakyRate: number | null): ReadinessLevel {
  const by = new Map(gates.map((g) => [g.id, g]));
  if (CORE_GATES.some((id) => by.get(id)?.status === "missing")) return "not_ready";
  if (flakyRate !== null && flakyRate >= READINESS_THRESHOLDS.flakyRateNotReady) return "not_ready";
  const needed: GateId[] = ["local_checks", ...CORE_GATES, "rules"];
  return needed.every((id) => by.get(id)?.status === "good") ? "ready" : "supervised";
}

export function assessReadiness(s: ReadinessSignals): ReadinessReport {
  const f = s.commits ? flakiness(s.commits) : null;
  const gates = [localChecks(s), typesLint(s), testSelection(s), ciSpeed(s), ciReliability(s, f), coverage(s), rules(s), agentOutcomes(s)];
  return { level: readinessLevel(gates, f && f.pairs ? f.rate : null), gates, flaky: f?.checks ?? [], computedAt: s.now };
}

// ── Fixes ──────────────────────────────────────────────────────────────────

export const READINESS_FIX_TITLE: Record<ReadinessFix, string> = {
  local_checks: "Add fast local checks for agents",
  flaky_tests: "Fix the flakiest CI checks",
};

/**
 * Instructions for the agent run behind a fix button. Built from the stored
 * report on the server, never from form input. Check names come from GitHub
 * and are untrusted; the engine wraps `instructions` in an untrusted block.
 */
/** Gustwork's GitHub App can't push workflow files, and agents shouldn't change CI config anyway. */
const NO_WORKFLOWS =
  "- Don't change anything under `.github/workflows/`; Gustwork can't push those files. If CI itself needs a change, describe it in the PR description instead.";

export function readinessFixInstructions(fix: ReadinessFix, report: ReadinessReport): string {
  if (fix === "local_checks") {
    const tools = report.gates.find((g) => g.id === "types_lint")?.value ?? "";
    return [
      "Add fast local checks to this repository so coding agents can verify their own work before pushing.",
      "",
      "Write `.gustwork/config.yml` at the repo root with the repo's fastest deterministic checks, scoped to what already",
      "exists in the repo: type checking, linting and formatting checks under `checks:`, and safe formatters under `autofix:`.",
      "Gustwork runs autofix, then the checks, in the sandbox before every agent push (see docs/blueprints.md#local-checks). Example:",
      "",
      "```yaml",
      "autofix:",
      "  - pnpm prettier --write .",
      "checks:",
      "  - { name: lint, run: pnpm eslint . }",
      "  - { name: typecheck, run: pnpm tsc --noEmit, timeoutSeconds: 120 }",
      "```",
      "",
      "- All checks together must finish in under 60 seconds on a typical change. Leave slow test suites to CI.",
      "- Use the tools and versions the repo already uses (see its package manifests and CI config); don't add new linters.",
      "- Every check must pass on the current base branch. If an existing check fails there, leave it out and say so in the PR description.",
      "- If the file already exists, keep its other sections (such as `tests:`) and fix or extend its checks.",
      "- Add a short section to the repo's AGENTS.md (create it if missing) saying `.gustwork/config.yml` holds the local checks.",
      NO_WORKFLOWS,
      tools ? `\nWhat Gustwork detected: ${tools}` : "",
    ].join("\n");
  }
  const worst = report.flaky.slice(0, 5);
  return [
    "Fix the flakiest CI checks in this repository. Each check below failed and then passed on a re-run of the same commit on the base branch.",
    "",
    ...(worst.length ? worst.map((c) => `- "${c.name}": flaky on ${c.flakes} of ${c.runs} recent commits`) : ["- (no flaky checks recorded; look for tests that depend on time, ordering, network or shared state)"]),
    "",
    "For each check, find the tests or steps that fail intermittently and fix the cause: races, timing assumptions,",
    "test ordering, shared state, unpinned dependencies or network calls. Don't skip, retry or delete tests to hide flakiness;",
    "if a test can't be fixed safely, leave it and explain why in the PR description.",
    NO_WORKFLOWS,
  ].join("\n");
}
