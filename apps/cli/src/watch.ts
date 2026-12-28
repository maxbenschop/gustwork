import type { RunEvent } from "@gustwork/core";
import type { Api, RunDetail, RunJson } from "./api";
import { fit, paint, type Out, type Style } from "./output";

/** `gustwork watch` exit codes: 0 succeeded, 1 failed or cancelled, 3 needs you. */
export const EXIT = { ok: 0, failed: 1, usage: 2, needsYou: 3 } as const;

export const isFinal = (s: RunJson["status"]) => s === "succeeded" || s === "failed" || s === "cancelled" || s === "needs_human";

export function exitCodeFor(status: RunJson["status"]): number {
  if (status === "succeeded") return EXIT.ok;
  if (status === "needs_human") return EXIT.needsYou;
  return EXIT.failed;
}

const STATUS_STYLE: Record<RunJson["status"], Style> = { queued: "dim", running: "cyan", succeeded: "green", failed: "red", cancelled: "dim", needs_human: "yellow" };
export const statusText = (out: Out, run: Pick<RunJson, "status" | "statusLabel">) => paint(out, STATUS_STYLE[run.status], run.statusLabel);

/** One line per event. The status word comes first, so a glance (or a screen reader) gets it first. */
export function formatEvent(e: RunEvent): { text: string; style?: Style } | null {
  switch (e.type) {
    case "step.started":
      return { text: `Step ${e.step} started`, style: "bold" };
    case "step.finished":
      return e.ok ? { text: `Step ${e.step} done`, style: "dim" } : { text: `Step ${e.step} failed${e.detail ? `: ${e.detail}` : ""}`, style: "red" };
    case "log":
      return { text: `  ${e.message.trim().split("\n").at(-1) ?? ""}`, style: "dim" };
    case "agent.activity":
      return e.activity.kind === "text" ? { text: `  ${e.activity.text}` } : { text: `  ${e.activity.tool}${e.activity.target ? ` ${e.activity.target}` : ""}`, style: "dim" };
    case "output":
      return { text: e.kind === "plan" ? "Plan written" : "Answer written", style: "bold" };
    case "question":
      return { text: `Needs you  The agent has a question: ${e.text}`, style: "yellow" };
    case "pr.opened":
      return { text: `${e.reused ? "PR reused" : "PR opened"}  ${e.url}`, style: "green" };
    case "work.unfinished":
      return { text: `Unfinished work pushed to ${e.branch}`, style: "yellow" };
    case "egress.blocked":
      return { text: `Blocked  network access to ${e.host}:${e.port}`, style: "yellow" };
    case "needs_human":
      return { text: `Needs you  ${e.reason}`, style: "yellow" };
    default:
      return null;
  }
}

export function printEvent(out: Out, event: Record<string, unknown>): void {
  if (out.json) return out.write(JSON.stringify({ type: "event", event }));
  const f = formatEvent(event as RunEvent);
  if (!f) return;
  const line = fit(f.text, out.width);
  out.write(f.style ? paint(out, f.style, line) : line);
}

export function printSummary(out: Out, d: RunDetail): void {
  if (out.json) return out.write(JSON.stringify({ type: "run", run: d.run, question: d.question, continuedBy: d.continuedBy }));
  const lines = [`${statusText(out, d.run)}  ${d.run.session?.title ?? d.run.blueprintLabel}`];
  if (d.question && !d.question.answered) lines.push(`The agent has a question: ${d.question.text}`, `Answer with: gustwork answer ${d.run.id} "<answer>"`);
  else if (d.run.status !== "succeeded" && d.run.error) lines.push(d.run.error);
  if (d.run.prUrl) lines.push(`Pull request: ${d.run.prUrl}`);
  lines.push(d.run.url);
  for (const l of lines) out.write(fit(l, out.width));
}

export interface WatchDeps {
  api: Api;
  out: Out;
  sleep?: (ms: number) => Promise<void>;
  intervalMs?: number;
}

/** Streams a run's events until it finishes. Returns its final state. */
export async function follow(runId: string, deps: WatchDeps): Promise<RunDetail> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let after = 0;
  for (;;) {
    const d = await deps.api.get<RunDetail>(`/api/v1/runs/${encodeURIComponent(runId)}?after=${after}`);
    for (const e of d.events) {
      printEvent(deps.out, e.event);
      after = Math.max(after, e.id);
    }
    // A full page means more events are waiting; fetch them before deciding the run is done.
    if (isFinal(d.run.status) && d.events.length < 500) return d;
    if (d.events.length < 500) await sleep(deps.intervalMs ?? 2000);
  }
}
