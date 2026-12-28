import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env, paths } from "../src/env";
import { appendTrend, buildReport, renderReport, renderTrend, trendEntry, type ScenarioResult, type TrendEntry } from "../src/report";
import { SCENARIOS } from "../src/scenarios";

/**
 * Turns what the scenarios wrote (results/scenarios/*.json) into the report and adds the run
 * to the trend:
 *
 *   pnpm --filter @gustwork/e2e e2e:report [--trend <trend.json from the previous run>] [--artifact-url <url>]
 *
 * Writes report.json, report.md, trend.json and trend.md into the results directory, and the
 * job summary when CI asks for one. Exits 1 when the suite did not pass, which includes a
 * scenario that never ran.
 */

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const read = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
};

const dir = join(paths.results, "scenarios");
const found = new Map<string, ScenarioResult>();
for (const file of existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : []) {
  const result = read<ScenarioResult>(join(dir, file));
  if (result?.id) found.set(result.id, result);
}

const finishedAt = new Date().toISOString();
const startedAt = read<{ startedAt: string }>(join(paths.results, "started.json"))?.startedAt ?? [...found.values()].map((s) => s.startedAt).sort()[0] ?? finishedAt;
// In manifest order, and a scenario with no result is listed as one that did not run.
const scenarios: ScenarioResult[] = [
  ...SCENARIOS.map((s) => found.get(s.id) ?? { id: s.id, title: s.title, status: "not_run" as const, startedAt, wallMs: 0, steps: [], runs: [] }),
  ...[...found.values()].filter((s) => !SCENARIOS.some((m) => m.id === s.id)),
];

const git = (...args: string[]) => {
  try {
    return execFileSync("git", args, { cwd: paths.root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "unknown";
  }
};
const server = process.env.GITHUB_SERVER_URL;
const report = buildReport(scenarios, {
  startedAt,
  finishedAt,
  commit: process.env.GITHUB_SHA ?? git("rev-parse", "HEAD"),
  ref: process.env.GITHUB_REF_NAME ?? git("rev-parse", "--abbrev-ref", "HEAD"),
  images: env.stack === "external" ? `external (${env.baseUrl})` : env.images,
  model: env.model.name,
  url: server && process.env.GITHUB_RUN_ID ? `${server}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : undefined,
});

// The end of each failing step's run timeline goes into the summary itself, so the first look needs no download.
const excerpts: Record<string, string> = {};
for (const s of scenarios) {
  for (const step of s.steps.filter((x) => x.status === "failed")) {
    const run = s.runs.find((r) => r.id === step.runId) ?? s.runs.at(-1);
    if (!run || excerpts[run.id]) continue;
    try {
      excerpts[run.id] = readFileSync(join(paths.results, run.timeline), "utf8").trimEnd().split("\n").slice(-25).join("\n");
    } catch {
      // The timeline wasn't written: the report links what there is.
    }
  }
}

const trendFile = join(paths.results, "trend.json");
const previous = read<TrendEntry[]>(arg("trend") ?? trendFile);
const trend = appendTrend(Array.isArray(previous) ? previous : [], trendEntry(report));
const markdown = renderReport(report, { artifactUrl: arg("artifact-url"), excerpts });
const trendMarkdown = renderTrend(trend);

mkdirSync(paths.results, { recursive: true });
writeFileSync(join(paths.results, "report.json"), JSON.stringify(report, null, 2));
writeFileSync(join(paths.results, "report.md"), markdown);
writeFileSync(trendFile, JSON.stringify(trend, null, 2));
writeFileSync(join(paths.results, "trend.md"), trendMarkdown);
if (process.env.GITHUB_STEP_SUMMARY) {
  const summary = renderReport(report, { artifactUrl: arg("artifact-url"), excerpts, links: false });
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n${trendMarkdown.replace(/^# /, "## ")}`);
}

const t = report.totals;
console.log(`[e2e] ${report.ok ? "passed" : "FAILED"}: ${t.passed}/${t.scenarios} scenarios, ${t.runs} runs, ${t.ciRounds} CI rounds. Report: ${join(paths.results, "report.md")}`);
process.exit(report.ok ? 0 : 1);
