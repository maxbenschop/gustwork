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

  describe("an answer that is also the run's message", () => {
    const text = (t: string) => ({ kind: "text" as const, text: t });
    const read = { kind: "tool" as const, tool: "Read", target: "src/a.ts" };
    const events = (...acts: object[]) => acts.map((activity) => ev("r3", { type: "agent.activity", activity }));

    it("is left out of the trail, whatever white space surrounds it", () => {
      const trail = trailByRun(events(text("Looking around"), read, text("It retries twice.\n")), [{ runId: "r3", content: "\nIt retries twice." }]);
      expect(trail.get("r3")).toEqual([text("Looking around"), read]);
    });

    it("leaves an empty trail when the agent only answered", () => {
      expect(trailByRun(events(text("Yes.")), [{ runId: "r3", content: "Yes." }]).get("r3")).toEqual([]);
    });

    it("is found before tool calls that were reported after it", () => {
      expect(trailByRun(events(text("Done."), read), [{ runId: "r3", content: "Done." }]).get("r3")).toEqual([read]);
    });

    it("only drops the last text: the same words earlier on are part of the work", () => {
      expect(trailByRun(events(text("Done."), read, text("Done.")), [{ runId: "r3", content: "Done." }]).get("r3")).toEqual([text("Done."), read]);
    });

    it("keeps the text while there is no message yet, when they differ, and for other runs", () => {
      const acts = [read, text("It retries twice.")];
      expect(trailByRun(events(...acts)).get("r3")).toEqual(acts);
      expect(trailByRun(events(...acts), [{ runId: "r3", content: "Run failed: no model" }]).get("r3")).toEqual(acts);
      expect(trailByRun(events(...acts), [{ runId: "r4", content: "It retries twice." }, { runId: null, content: "It retries twice." }]).get("r3")).toEqual(acts);
    });
  });
});
