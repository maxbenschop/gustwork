import { describe, expect, it } from "vitest";
import { BLOCKED_TOOL, trailByRun } from "./trail";

const ev = (runId: string, event: object) => ({ runId, event });

describe("trailByRun", () => {
  it("shows code search results once, with their links, instead of the agent CLI's own entry", () => {
    const links = [{ label: "acme/ledger/ledger/payout.go:4", url: "https://github.com/acme/ledger/blob/abc/ledger/payout.go#L4" }];
    const trail = trailByRun([
      ev("r1", { type: "agent.activity", activity: { kind: "text", text: "Looking around" } }),
      ev("r1", { type: "agent.activity", activity: { kind: "tool", tool: "mcp__code_search__code_search", target: "PayoutIntent" } }),
      ev("r1", { type: "tool.call", server: "code_search", tool: "code_search", decision: "allowed" }),
      ev("r1", { type: "tool.result", server: "code_search", tool: "code_search", summary: "Searched code: `PayoutIntent` in 2 repos", links }),
      ev("r1", { type: "agent.activity", activity: { kind: "tool", tool: "Read", target: "src/a.ts" } }),
    ]);
    expect(trail.get("r1")).toEqual([
      { kind: "text", text: "Looking around" },
      { kind: "tool", tool: "code_search:code_search", target: "Searched code: `PayoutIntent` in 2 repos", links },
      { kind: "tool", tool: "Read", target: "src/a.ts" },
    ]);
  });

  it("keeps the CLI's entry when code search reported nothing (another backend), and adds what the gateways stopped", () => {
    const trail = trailByRun([
      ev("r2", { type: "agent.activity", activity: { kind: "tool", tool: "mcp:read_file" } }),
      ev("r2", { type: "tool.call", server: "linear", tool: "delete_issue", decision: "blocked" }),
      ev("r2", { type: "egress.blocked", host: "evil.example", port: 443 }),
    ]);
    expect(trail.get("r2")).toEqual([
      { kind: "tool", tool: "mcp:read_file" },
      { kind: "tool", tool: BLOCKED_TOOL, target: "linear:delete_issue" },
      { kind: "tool", tool: BLOCKED_TOOL, target: "evil.example" },
    ]);
  });
});
