import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { test as base, type Page } from "@playwright/test";
import { closeDb, eventsOf, runById, runsOfSession, usageOf, type RunRow } from "./db";
import { paths, people } from "./env";
import { ciRounds, pullRequestsOf, renderTimeline, type RunSummary, type ScenarioResult, type StepResult } from "./report";
import { logs } from "./stack";

/**
 * What every scenario gets: `scenario.step()` to name the steps the report shows, and a second
 * browser signed in as the teammate who reviews plans. When the test ends, however it ends, the
 * fixture writes the scenario's result, and for each of its runs the timeline and events, so a
 * failing step can point at them.
 */
export interface Scenario {
  /** One row in the report. Throwing fails the step and the scenario. */
  step<T>(name: string, fn: () => Promise<T>): Promise<T>;
  /** Every run of this session belongs to the scenario's report. */
  follow(sessionId: string): void;
  /** The run the current step is waiting on: its timeline is what a failure links to. */
  watch(runId: string): void;
  note(key: string, value: string): void;
}

const tail = (text: string, lines: number) => text.split("\n").slice(-lines).join("\n");

export async function summarizeRun(run: RunRow, dir: string): Promise<RunSummary> {
  const [events, usage] = await Promise.all([eventsOf(run.id), usageOf(run.id)]);
  mkdirSync(join(dir, "runs"), { recursive: true });
  const timeline = `runs/${run.id}.md`;
  const raw = `runs/${run.id}.json`;
  writeFileSync(join(dir, timeline), renderTimeline(run, events));
  writeFileSync(join(dir, raw), JSON.stringify({ run, usage, events }, null, 2));
  const ci = ciRounds(events);
  return {
    id: run.id,
    blueprint: run.blueprint,
    status: run.status,
    wallMs: run.startedAt && run.finishedAt ? run.finishedAt.getTime() - run.startedAt.getTime() : null,
    costUsd: usage.costUsd,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    modelCalls: usage.calls,
    ciRounds: ci.rounds,
    ciFailures: ci.failures,
    pullRequests: [...new Set([...pullRequestsOf(events), ...(run.prUrl ? [run.prUrl] : [])])],
    error: run.error ?? undefined,
    timeline,
    events: raw,
  };
}

export const test = base.extend<{ scenario: Scenario; reviewerPage: Page }>({
  scenario: [
    async ({}, use, testInfo) => {
      const id = basename(testInfo.file).replace(/\.spec\.ts$/, "");
      const startedAt = new Date();
      const steps: StepResult[] = [];
      const sessions = new Set<string>();
      const runs = new Set<string>();
      const notes: Record<string, string> = {};
      let watching: string | undefined;
      let open: { name: string; since: number } | undefined;

      await use({
        async step(name, fn) {
          open = { name, since: Date.now() };
          const before = watching;
          try {
            const value = await base.step(name, fn);
            steps.push({ name, status: "passed", ms: Date.now() - open.since, runId: watching !== before ? watching : undefined });
            return value;
          } catch (err) {
            steps.push({ name, status: "failed", ms: Date.now() - open.since, error: err instanceof Error ? err.message : String(err), runId: watching });
            throw err;
          } finally {
            open = undefined;
          }
        },
        follow: (sessionId) => void sessions.add(sessionId),
        watch: (runId) => {
          watching = runId;
          runs.add(runId);
        },
        note: (key, value) => void (notes[key] = value),
      });

      // The test timed out inside a step: the step never got to report itself.
      if (open) steps.push({ name: open.name, status: "failed", ms: Date.now() - open.since, error: `Timed out: ${testInfo.error?.message ?? "the scenario ran out of time"}`, runId: watching });
      const failed = testInfo.status !== "passed" && testInfo.status !== "skipped";
      const result: ScenarioResult = {
        id,
        title: testInfo.title,
        status: testInfo.status === "skipped" ? "skipped" : failed ? "failed" : "passed",
        startedAt: startedAt.toISOString(),
        wallMs: Date.now() - startedAt.getTime(),
        steps,
        runs: [],
        notes,
      };
      // A failure that isn't inside any step (a hook, a fixture) still has to show up as a reason.
      if (failed && !steps.some((s) => s.status === "failed")) steps.push({ name: "outside a step", status: "failed", ms: 0, error: testInfo.error?.message ?? String(testInfo.status), runId: watching });
      try {
        const rows = new Map<string, RunRow>();
        for (const s of sessions) for (const r of await runsOfSession(s)) rows.set(r.id, r);
        for (const r of runs) if (!rows.has(r)) await runById(r).then((row) => row && rows.set(row.id, row));
        const ordered = [...rows.values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
        for (const run of ordered) result.runs.push(await summarizeRun(run, paths.results));
        if (failed) {
          mkdirSync(join(paths.results, "logs"), { recursive: true });
          result.logs = {};
          for (const service of ["worker", "web"] as const) {
            const file = `logs/${id}.${service}.log`;
            writeFileSync(join(paths.results, file), tail(logs(service), 800));
            result.logs[service] = file;
          }
          if (testInfo.project.use.trace !== "off") result.trace = relative(paths.results, testInfo.outputPath("trace.zip"));
        }
      } catch (err) {
        notes.reportError = `Couldn't collect the runs for the report: ${err instanceof Error ? err.message : err}`;
      } finally {
        mkdirSync(join(paths.results, "scenarios"), { recursive: true });
        writeFileSync(join(paths.results, "scenarios", `${id}.json`), JSON.stringify(result, null, 2));
        await closeDb();
      }
    },
    { auto: true, timeout: 120_000 },
  ],

  reviewerPage: async ({ browser }, use) => {
    const context = await browser.newContext({ storageState: people.reviewer.state });
    await use(await context.newPage());
    await context.close();
  },
});

export { expect } from "@playwright/test";
