import type { AgentActivity } from "@gustwork/core";

/** A longer line is left out: no answer or step of an agent comes near it, and a line may never end. */
export const MAX_LINE_CHARS = 16 * 1024 * 1024;

/**
 * Turns an agent CLI's JSON-lines output into activity events and a final answer.
 * Feed it raw chunks; it buffers partial lines.
 */
export class JsonLines {
  private buf = "";
  private tooLong = false;
  constructor(private onLine: (obj: Record<string, unknown>) => void) {}
  push(chunk: string) {
    const [first, ...more] = chunk.split("\n");
    this.add(first!);
    for (const part of more) {
      this.endLine();
      this.add(part);
    }
  }
  private add(part: string) {
    this.tooLong ||= this.buf.length + part.length > MAX_LINE_CHARS;
    this.buf = this.tooLong ? "" : this.buf + part;
  }
  private endLine() {
    const line = this.buf.trim();
    this.buf = "";
    this.tooLong = false;
    if (!line.startsWith("{")) return;
    try {
      this.onLine(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // Not JSON: ignore (CLIs sometimes print banners).
    }
  }
}

const TARGET_KEYS = ["file_path", "path", "pattern", "command", "url", "query", "notebook_path"];

function targetOf(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const o = input as Record<string, unknown>;
  for (const k of TARGET_KEYS) if (typeof o[k] === "string") return (o[k] as string).slice(0, 200);
  return undefined;
}

/** Claude Code `--output-format stream-json --verbose`. */
export function claudeCodeParser(onActivity: (a: AgentActivity) => void) {
  let result = "";
  let isError = false;
  const lines = new JsonLines((o) => {
    if (o.type === "assistant") {
      const content = ((o.message as { content?: unknown[] } | undefined)?.content ?? []) as { type: string; text?: string; name?: string; input?: unknown }[];
      for (const c of content) {
        if (c.type === "text" && c.text?.trim()) onActivity({ kind: "text", text: c.text.trim() });
        if (c.type === "tool_use" && c.name) onActivity({ kind: "tool", tool: c.name, target: targetOf(c.input) });
      }
    }
    if (o.type === "result") {
      result = typeof o.result === "string" ? o.result : "";
      isError = o.is_error === true;
    }
  });
  return { push: (c: string) => lines.push(c), result: () => ({ text: result, isError }) };
}

/**
 * Codex CLI `codex exec --json`. Event shapes differ between versions; unknown events are ignored.
 *
 * `reason` is why Codex gave up, from its `turn.failed` event, or else the last problem it reported
 * in an `error` event: Codex sends those for tries it repeats too, so one only counts until a turn
 * completes. An item of type "error" is a warning and is no reason.
 * https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/exec/src/event_processor_with_jsonl_output.rs
 */
export function codexParser(onActivity: (a: AgentActivity) => void) {
  let last = "";
  let failed = "";
  let problem = "";
  const lines = new JsonLines((o) => {
    if (o.type === "turn.failed") failed = codexReason(o.error) || problem || "Codex gave no reason.";
    if (o.type === "error") problem = codexReason(o);
    if (o.type === "turn.completed") problem = "";
    const item = (o.item ?? o.msg ?? o) as Record<string, unknown>;
    const type = String(item.type ?? item.item_type ?? "");
    if (type === "reasoning" && typeof item.text === "string") onActivity({ kind: "text", text: item.text });
    if (type === "agent_message" && typeof (item.text ?? item.message) === "string") {
      last = String(item.text ?? item.message);
      onActivity({ kind: "text", text: last });
    }
    if (type === "command_execution" || type === "exec_command_begin") onActivity({ kind: "tool", tool: "Bash", target: String(item.command ?? "").slice(0, 200) });
    if (type === "file_change") onActivity({ kind: "tool", tool: "Edit", target: targetOf(item) });
    if (type === "mcp_tool_call") onActivity({ kind: "tool", tool: `mcp:${String(item.tool ?? item.name ?? "tool")}` });
  });
  return { push: (c: string) => lines.push(c), result: () => ({ text: last, isError: failed !== "", reason: failed || problem }) };
}

/** The reason in a Codex error, without what only means something to Codex: its retry count, the gateway's address, JSON around a sentence. */
function codexReason(error: unknown): string {
  const message = (error as { message?: unknown } | null | undefined)?.message;
  if (typeof message !== "string") return "";
  const reason = (/^Reconnecting\.\.\. [^(]*\(([\s\S]*)\)$/.exec(message)?.[1] ?? message).replace(/, url: [^\s,]+/, "").trim();
  try {
    const said = (JSON.parse(reason) as { error?: { message?: unknown } }).error?.message;
    if (typeof said === "string" && said) return said;
  } catch {
    // A sentence, as most are.
  }
  return reason;
}
