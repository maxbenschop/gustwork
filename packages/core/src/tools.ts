import { z } from "zod";

/**
 * Tool selection for agent steps. A blueprint step names the MCP servers (and
 * optionally the tools on them) its agent may use; everything else stays out
 * of the agent's reach. Agents do worse when they see too many tools, and a
 * tool the agent never sees cannot be misused.
 *
 * ```yaml
 * tools:
 *   - sourcegraph                       # every tool, except ones marked destructive
 *   - server: linear
 *     allow: [search_issues, get_issue] # only these (omit for all non-destructive tools)
 *     approve: [create_comment]         # pauses the run until a person approves the call
 *     block: [delete_issue]             # refused and logged
 * ```
 */

const toolName = z.string().min(1);
/** Server names end up in CLI config keys and URLs, so they stay simple. */
export const SERVER_NAME = /^[a-z0-9][a-z0-9_-]*$/;
const serverName = z.string().regex(SERVER_NAME, "tool server names use a-z, 0-9, - and _");

export const toolSelectionSchema = z.union([
  serverName.transform((server) => ({ server, approve: [] as string[], block: [] as string[] }) as ToolSelection),
  z.object({
    server: serverName,
    allow: z.array(toolName).optional(),
    approve: z.array(toolName).default([]),
    block: z.array(toolName).default([]),
  }),
]);

export interface ToolSelection {
  /** Name of a server registered on the Tools page. */
  server: string;
  /** Only these tools (plus `approve`). Omitted: every tool not marked destructive. */
  allow?: string[];
  approve: string[];
  block: string[];
}

export const toolsSchema = z.array(toolSelectionSchema).default([]);

/**
 * - allow: listed and callable
 * - approve: listed; calling it pauses the run until a person approves that exact call
 * - block: not listed; a call is refused and logged
 */
export type ToolDecision = "allow" | "approve" | "block";

/** MCP tool annotations (spec 2025-03-26+). Only hints, so they only ever tighten the policy. */
export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}

/** Why a tool is blocked, for logs and for the refusal the agent reads. */
export function decideTool(sel: ToolSelection | undefined, tool: string, annotations: ToolAnnotations = {}): { decision: ToolDecision; reason?: string } {
  if (!sel) return { decision: "block", reason: "its server is not in this blueprint step's tools" };
  if (sel.block.includes(tool)) return { decision: "block", reason: "the blueprint blocks it" };
  if (sel.approve.includes(tool)) return { decision: "approve" };
  if (sel.allow) return sel.allow.includes(tool) ? { decision: "allow" } : { decision: "block", reason: "it is not in this blueprint step's tools" };
  if (annotations.destructiveHint === true && annotations.readOnlyHint !== true) {
    return { decision: "block", reason: "the server marks it destructive; list it under allow or approve to use it" };
  }
  return { decision: "allow" };
}

/** A tool call that is waiting for a person to approve it. */
export type ToolCall = {
  server: string;
  tool: string;
  /** The arguments, as JSON. */
  args: string;
};

/** Stable key for one call: same server, tool and arguments (key order ignored). */
export function toolCallKey(c: { server: string; tool: string; args: unknown }): string {
  const args = typeof c.args === "string" ? safeParse(c.args) : c.args;
  return `${c.server}\u0000${c.tool}\u0000${canonical(args ?? {})}`;
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/**
 * Approvals for the next run in a chain: the earlier run's approvals minus the
 * ones it used, plus any just approved. An approval is good for one call in
 * total, but unused ones carry over so approving call B does not lose call A.
 */
export function carryApprovals(earlier: readonly string[], used: readonly string[], approvedNow: readonly string[] = []): string[] {
  const spent = new Set(used);
  return [...new Set([...earlier.filter((k) => !spent.has(k)), ...approvedNow])];
}

/** The question a run asks when calls need approval. Shows every argument: the approval covers all of them. */
export function describeApprovals(calls: ToolCall[]): string {
  const blocks = calls.map((c) => {
    const args = safeParse(c.args);
    const body = `${c.server} → ${c.tool}\n${typeof args === "string" ? args : JSON.stringify(args, null, 2)}`;
    // A fence longer than any backtick run in the content, so agent-written text stays plain text.
    const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((m) => m.length));
    const fence = "`".repeat(Math.max(3, longest + 1));
    return `${fence}text\n${body}\n${fence}`;
  });
  return `The agent wants to make ${calls.length === 1 ? "a tool call" : "tool calls"} that need your approval:\n\n${blocks.join("\n\n")}\n\nApprove to run the agent again with ${calls.length === 1 ? "this exact call" : "these exact calls"} allowed once.`;
}
