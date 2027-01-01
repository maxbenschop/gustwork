import { CODE_SEARCH_SERVER, CODE_TOOLS, type AgentActivity } from "@gustwork/core";

/** Tool name the trail gives `egress.blocked` and refused `tool.call` run events. */
export const BLOCKED_TOOL = "network:blocked";
/** Prefix of the tool names the trail gives `tool.result` events from Gustwork's code search. */
export const CODE_TOOL_PREFIX = `${CODE_SEARCH_SERVER}:`;

type Ev = {
  type: string;
  activity?: AgentActivity;
  host?: string;
  port?: number;
  server?: string;
  tool?: string;
  decision?: string;
  summary?: string;
  links?: { label: string; url: string }[];
};

/** How agent CLIs name a call to a code_search tool: Claude Code `mcp__code_search__read_file`, Codex `mcp:read_file`. */
const codeSearchCall = new RegExp(`^mcp(__|:)(${CODE_SEARCH_SERVER}(__|:|$)|(${CODE_TOOLS.join("|")})$)`);

/**
 * The activity trail of each run from its events: the agent's own narration and
 * tool calls, plus what the gateways stopped and what Gustwork's code search found.
 * When code search reported its results (with links), the agent CLI's own entry
 * for the same call is left out, so each search shows once.
 *
 * `answers`: what finished runs said in the session. The last text an agent writes is also its answer, which
 * shows as a message below the trail, so the trail leaves it out (gustwork#25). Both are stored with the same
 * redaction (apps/worker, execute.ts), so they compare as they are. Any other text stays.
 */
export function trailByRun(events: { runId: string; event: unknown }[], answers: readonly { runId: string | null; content: string }[] = []): Map<string, AgentActivity[]> {
  const reported = new Set(events.filter((e) => (e.event as Ev).type === "tool.result" && (e.event as Ev).server === CODE_SEARCH_SERVER).map((e) => e.runId));
  const out = new Map<string, AgentActivity[]>();
  for (const e of events) {
    const ev = e.event as Ev;
    let a: AgentActivity | undefined;
    if (ev.type === "egress.blocked") a = { kind: "tool", tool: BLOCKED_TOOL, target: ev.port === 443 || ev.port === 80 ? ev.host : `${ev.host}:${ev.port}` };
    // Allowed tool calls already show as the agent's own activity; the gateway adds the ones it stopped.
    else if (ev.type === "tool.call") a = ev.decision === "allowed" ? undefined : { kind: "tool", tool: BLOCKED_TOOL, target: `${ev.server}:${ev.tool}${ev.decision === "approval_required" ? " (needs approval)" : ""}` };
    else if (ev.type === "tool.result") a = { kind: "tool", tool: `${ev.server}:${ev.tool}`, target: ev.summary, links: ev.links ?? [] };
    else if (ev.type === "agent.activity" && ev.activity) {
      const act = ev.activity;
      a = act.kind === "tool" && reported.has(e.runId) && codeSearchCall.test(act.tool) ? undefined : act;
    }
    if (a) out.set(e.runId, [...(out.get(e.runId) ?? []), a]);
  }
  for (const { runId, content } of answers) {
    const acts = runId ? out.get(runId) : undefined;
    const last = acts?.findLastIndex((a) => a.kind === "text") ?? -1;
    const said = acts?.[last];
    if (said?.kind === "text" && said.text.trim() === content.trim()) out.set(runId!, acts!.toSpliced(last, 1));
  }
  return out;
}
