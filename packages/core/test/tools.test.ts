import { describe, expect, it } from "vitest";
import { blueprintToolServers, carryApprovals, decideTool, describeApprovals, parseBlueprint, toolCallKey, type ToolSelection } from "../src/index";

const sel = (s: Partial<ToolSelection> = {}): ToolSelection => ({ server: "linear", approve: [], block: [], ...s });

describe("decideTool", () => {
  it("blocks every tool on a server the step did not select", () => {
    expect(decideTool(undefined, "search").decision).toBe("block");
  });

  it("allows every tool on a selected server, except ones marked destructive", () => {
    expect(decideTool(sel(), "search_issues").decision).toBe("allow");
    expect(decideTool(sel(), "search_issues", { readOnlyHint: true }).decision).toBe("allow");
    const d = decideTool(sel(), "delete_issue", { destructiveHint: true });
    expect(d.decision).toBe("block");
    expect(d.reason).toContain("destructive");
  });

  it("with an allow list, hides everything else", () => {
    const s = sel({ allow: ["get_issue"] });
    expect(decideTool(s, "get_issue").decision).toBe("allow");
    expect(decideTool(s, "search_issues").decision).toBe("block");
  });

  it("lets a blueprint opt a destructive tool in, and block wins over everything", () => {
    expect(decideTool(sel({ allow: ["delete_issue"] }), "delete_issue", { destructiveHint: true }).decision).toBe("allow");
    expect(decideTool(sel({ approve: ["delete_issue"] }), "delete_issue", { destructiveHint: true }).decision).toBe("approve");
    expect(decideTool(sel({ allow: ["x"], approve: ["x"], block: ["x"] }), "x").decision).toBe("block");
  });

  it("approve tools are available even with an allow list that omits them", () => {
    expect(decideTool(sel({ allow: ["get_issue"], approve: ["create_comment"] }), "create_comment").decision).toBe("approve");
  });
});

describe("toolCallKey", () => {
  it("identifies a call by server, tool and arguments, ignoring key order", () => {
    const a = toolCallKey({ server: "linear", tool: "create_comment", args: { issue: "A-1", body: "hi" } });
    expect(toolCallKey({ server: "linear", tool: "create_comment", args: '{"body":"hi","issue":"A-1"}' })).toBe(a);
    expect(toolCallKey({ server: "linear", tool: "create_comment", args: { issue: "A-2", body: "hi" } })).not.toBe(a);
    expect(toolCallKey({ server: "jira", tool: "create_comment", args: { issue: "A-1", body: "hi" } })).not.toBe(a);
  });

  it("describes held calls for the person approving them", () => {
    const text = describeApprovals([{ server: "linear", tool: "create_comment", args: '{"issue":"A-1"}' }]);
    expect(text).toContain('```text\nlinear → create_comment\n{\n  "issue": "A-1"\n}\n```');
  });

  it("shows every argument, as plain text the agent cannot restyle", () => {
    const body = `${"harmless ".repeat(100)}SECRET ![x](https://evil.example/p.png) \`\`\`\` **bold**`;
    const text = describeApprovals([{ server: "linear", tool: "create_comment", args: JSON.stringify({ body }) }]);
    expect(text).toContain("SECRET ![x](https://evil.example/p.png)");
    // The fence is longer than the four backticks in the arguments, so they cannot close it.
    expect(text).toContain("`````text\n");
    expect(text.trimEnd().split("\n").filter((l) => l === "`````")).toHaveLength(1);
  });
});

describe("carryApprovals", () => {
  it("drops approvals the previous run used and adds new ones", () => {
    expect(carryApprovals(["A", "B"], ["A"], ["C"])).toEqual(["B", "C"]);
  });

  it("keeps an unused approval, so approving B does not lose A", () => {
    expect(carryApprovals(["A"], [], ["B"])).toEqual(["A", "B"]);
  });

  it("does not let a used approval run again on a later answer", () => {
    expect(carryApprovals(["A"], ["A"])).toEqual([]);
  });
});

describe("blueprint tools", () => {
  it("parses short and long forms on agent, ci_loop and stack steps", () => {
    const bp = parseBlueprint(`
name: t
use: research
steps:
  - id: a
    kind: agent
    prompt: hi
    tools:
      - sourcegraph
      - { server: linear, allow: [get_issue], approve: [create_comment], block: [delete_issue] }
  - { id: ci, kind: ci_loop, tools: [flags] }
  - { id: s, kind: stack, tools: [] }
`);
    const a = bp.steps[0]!;
    expect(a.kind === "agent" && a.tools).toEqual([
      { server: "sourcegraph", approve: [], block: [] },
      { server: "linear", allow: ["get_issue"], approve: ["create_comment"], block: ["delete_issue"] },
    ]);
    expect(blueprintToolServers(bp)).toEqual(["sourcegraph", "linear", "flags"]);
  });

  it("defaults to no tools", () => {
    const bp = parseBlueprint(`
name: t
use: research
steps: [{ id: a, kind: agent, prompt: hi }]
`);
    expect(bp.steps[0]!.kind === "agent" && bp.steps[0]!.tools).toEqual([]);
  });

  it("rejects bad server names and servers listed twice in a step", () => {
    expect(() => parseBlueprint(`name: t\nuse: research\nsteps: [{ id: a, kind: agent, prompt: hi, tools: ["Bad Name"] }]`)).toThrow();
    expect(() => parseBlueprint(`name: t\nuse: research\nsteps: [{ id: a, kind: agent, prompt: hi, tools: [x, { server: x }] }]`)).toThrow(/listed twice/);
  });
});
