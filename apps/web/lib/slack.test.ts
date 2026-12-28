/** Slack flows end to end, with a fake Slack API and a fake database. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rows: new Map<unknown, unknown[]>(),
  inserts: [] as { table: unknown; values: unknown }[],
  slack: [] as { method: string; args: Record<string, unknown> }[],
  thread: [] as { user?: string; bot_id?: string; text?: string; ts: string; thread_ts?: string }[],
  emails: {} as Record<string, string>,
  work: [] as { fn: string; args: unknown[] }[],
  updates: [] as { table: unknown; values: unknown }[],
  deletes: [] as unknown[],
  /** Another start already claimed the thread: inserting the slack_threads row finds a conflict. */
  claimTaken: false,
  /** A one-off result (or error) for the next call of a work function. */
  next: {} as Record<string, unknown>,
  synced: 0,
}));

vi.mock("server-only", () => ({}));
vi.mock("./queue", () => ({ enqueueRun: async () => {} }));
vi.mock("./policy", () => ({ resolveModelChoice: async () => "p::m" }));
vi.mock("./access", () => ({ inVisibleWorkspaces: async () => undefined }));
vi.mock("./api", () => ({ baseUrl: async () => "https://gustwork.test" }));
vi.mock("./work", () => {
  const record =
    (fn: string, result: unknown = {}) =>
    async (...args: unknown[]) => {
      state.work.push({ fn, args });
      const once = state.next[fn];
      delete state.next[fn];
      if (once instanceof Error) throw once;
      return once ?? result;
    };
  return {
    startSessionFor: record("startSessionFor", { session: { id: "s1" } }),
    handOffTextFor: record("handOffTextFor", { session: { id: "s1" }, blocked: null }),
    sendMessageFor: record("sendMessageFor"),
    answerQuestionFor: record("answerQuestionFor", { ok: true, workspaceId: "w1", sessionId: "s1", runId: "r2" }),
    handOffFor: record("handOffFor"),
    cancelRunFor: async () => ({ cancelled: true }),
    openQuestion: async () => (state.rows.get("openQuestion") ?? [null])[0],
  };
});
vi.mock("./auth", async () => {
  const core = await import("@gustwork/core");
  return {
    actorByEmail: async (email: string) =>
      email === "max@acme.com" ? { id: "u1", name: "Max", email, organizationId: "o", role: core.resolveRole("member"), teams: ["team1"], leads: [] } : null,
  };
});

/** Selects return the rows stored for their table; inserts return what was inserted. */
vi.mock("./db", () => {
  const chain = (table?: unknown, op?: string, values?: unknown): object =>
    new Proxy(() => {}, {
      get: (_t, prop) => {
        if (prop === "then") {
          if (op === "insert") state.inserts.push({ table, values });
          if (op === "update") state.updates.push({ table, values });
          if (op === "delete") state.deletes.push(table);
          const claimLost = op === "insert" && table === slackThreadsTable() && state.claimTaken;
          const result = op === "insert" ? (claimLost ? [] : [{ id: "t-new", ...(values as object) }]) : op === "update" ? [{ id: "t-new", ...(values as object) }] : op === "select" ? (state.rows.get(table) ?? []) : [];
          return (resolve: (v: unknown) => void) => resolve(result);
        }
        return (arg: unknown) => {
          if (prop === "from") return chain(arg, op ?? String(prop), values);
          if (prop === "update" || prop === "delete") return chain(arg, String(prop));
          if (prop === "insert") return chain(arg, "insert");
          if (prop === "values" || prop === "set") return chain(table, op, arg);
          if (prop === "select") return chain(undefined, "select");
          return chain(table, op, values);
        };
      },
    });
  return { db: chain() };
});
const slackThreadsTable = () => tables.slackThreads;
const tables: { slackThreads?: unknown } = {};

vi.mock("@gustwork/slack", async (orig) => {
  const real = await orig<typeof import("@gustwork/slack")>();
  class FakeSlack {
    async authTest() {
      return { user_id: "UBOT", bot_id: "BBOT" };
    }
    async userInfo(user: string) {
      return { id: user, profile: { email: state.emails[user] } };
    }
    async replies() {
      return state.thread;
    }
    async postMessage(args: Record<string, unknown>) {
      state.slack.push({ method: "postMessage", args });
      return { ts: "9.9" };
    }
    async postEphemeral(args: Record<string, unknown>) {
      state.slack.push({ method: "postEphemeral", args });
    }
    async update(args: Record<string, unknown>) {
      state.slack.push({ method: "update", args });
    }
  }
  return { ...real, SlackClient: FakeSlack, syncThread: async () => void state.synced++ };
});

const { slackChannels, slackThreads, workspaces } = await import("@gustwork/db");
tables.slackThreads = slackThreads;
const slack = await import("./slack");

const WS = { id: "w1", name: "Payments", repo: "acme/payments", baseBranch: "main", teamId: "team1" };
const OTHER = { id: "w2", name: "Ledger", repo: "acme/ledger", baseBranch: "main", teamId: "team2" };
beforeEach(() => {
  process.env.GUSTWORK_SLACK_BOT_TOKEN = "xoxb-test";
  process.env.GUSTWORK_SLACK_SIGNING_SECRET = "secret";
  state.rows = new Map<unknown, unknown[]>([
    [workspaces, [{ ws: WS, teamName: "Payments team" }, { ws: OTHER, teamName: "Ledger team" }]],
    [slackChannels, [{ channelId: "C1", name: "payments-oncall", workspaceId: "w1", defaultMode: "plan" }]],
  ]);
  state.inserts = [];
  state.slack = [];
  state.work = [];
  state.updates = [];
  state.deletes = [];
  state.claimTaken = false;
  state.next = {};
  state.synced = 0;
  state.emails = { UMAX: "max@acme.com", USAM: "sam@elsewhere.com" };
  state.thread = [
    { user: "UOPS", text: "Refunds in JPY are off by one. Card 4242 4242 4242 4242 failed.", ts: "1.0" },
    { user: "UMAX", text: "<@UBOT> fix this", ts: "2.0", thread_ts: "1.0" },
  ];
});

const ephemeral = () => state.slack.filter((s) => s.method === "postEphemeral").map((s) => s.args.text);

describe("starting from Slack", () => {
  it("a mention starts a Plan first session with the redacted thread as context", async () => {
    await slack.startFromSlack({ channel: "C1", threadTs: "1.0", messageTs: "2.0", slackUserId: "UMAX", text: "<@UBOT> fix this" });
    expect(state.slack[0]).toEqual({ method: "postMessage", args: { channel: "C1", thread_ts: "1.0", text: "Starting a session in Payments" } });
    const call = state.work.find((w) => w.fn === "startSessionFor")!;
    expect(call.args[1]).toBe("w1");
    const input = call.args[2] as { mode: string; question: string; prompt: string };
    expect(input).toMatchObject({ mode: "plan", question: "fix this" });
    expect(input.prompt).toContain("Refunds in JPY are off by one");
    expect(input.prompt).not.toContain("4242");
    expect(call.args[3]).toBe("slack");
    // The thread is claimed before anything starts, then pointed at the session.
    expect(state.inserts.find((i) => i.table === slackThreads)?.values).toMatchObject({ channelId: "C1", threadTs: "1.0", startedBySlackId: "UMAX" });
    expect(state.updates.filter((u) => u.table === slackThreads).map((u) => u.values)).toEqual([{ statusTs: "9.9" }, { sessionId: "s1", redacted: true }]);
    expect(state.synced).toBe(1);
  });

  it("the :gustwork-ship: reaction hands off straight to implementation", async () => {
    await slack.startFromSlack({ channel: "C1", threadTs: "1.0", messageTs: "1.0", slackUserId: "UMAX", text: "", reaction: "gustwork-ship" });
    const call = state.work.find((w) => w.fn === "handOffTextFor")!;
    expect((call.args[2] as { request: string }).request).toMatch(/^Refunds in JPY are off by one/);
    expect(call.args[3]).toBe("slack");
  });

  it("implement waits for review when the workspace wants the plan approved", async () => {
    state.next.handOffTextFor = { session: { id: "s1" }, blocked: "Needs 1 approval. Ask a teammate to review it." };
    await slack.startFromSlack({ channel: "C1", threadTs: "1.0", messageTs: "2.0", slackUserId: "UMAX", text: "<@UBOT> implement fix this" });
    expect(state.slack.at(-1)?.args.text).toBe("<@UMAX> Saved the plan for review, not handed off: Needs 1 approval. Ask a teammate to review it.");
  });

  it("a workspace= the person can't open is answered like one that doesn't exist", async () => {
    await slack.startFromSlack({ channel: "C1", threadTs: "1.0", messageTs: "2.0", slackUserId: "UMAX", text: "<@UBOT> workspace=ledger fix this" });
    expect(ephemeral()).toEqual([`Couldn't start: there's no workspace named "ledger" that you can open. Add workspace=<name> or ask an admin to map this channel.`]);
    expect(state.work).toEqual([]);
    expect(state.inserts).toEqual([]);
  });

  it("a channel mapped to a workspace the person can't open says so", async () => {
    state.rows.set(slackChannels, [{ channelId: "C1", name: "ledger", workspaceId: "w2", defaultMode: "plan" }]);
    await slack.startFromSlack({ channel: "C1", threadTs: "1.0", messageTs: "2.0", slackUserId: "UMAX", text: "<@UBOT> fix this" });
    expect(ephemeral()[0]).toMatch(/^You don't have access to the Ledger workspace in Gustwork\. This workspace belongs to Ledger team/);
    expect(state.work).toEqual([]);
  });

  it("of two starts in the same second, the one that loses the claim starts nothing", async () => {
    state.claimTaken = true;
    // The winner's row, still without its session.
    state.rows.set(slackThreads, []);
    await slack.startFromSlack({ channel: "C1", threadTs: "1.0", messageTs: "2.0", slackUserId: "UMAX", text: "<@UBOT> fix this" });
    expect(state.work).toEqual([]);
    expect(state.slack.filter((m) => m.method === "postMessage")).toEqual([]);
  });

  it("a failed start frees the thread and says why", async () => {
    state.next.startSessionFor = new Error("Monthly budget used up.");
    await slack.startFromSlack({ channel: "C1", threadTs: "1.0", messageTs: "2.0", slackUserId: "UMAX", text: "<@UBOT> fix this" });
    expect(state.deletes).toContain(slackThreads);
    expect(state.slack.at(-1)).toMatchObject({ method: "update", args: { text: "Failed  Couldn't start: Monthly budget used up." } });
  });

  it("an unmapped channel gets the fix in plain words", async () => {
    state.rows.set(slackChannels, []); // the fake database ignores where(), so "C2 has no mapping" means no rows
    await slack.startFromSlack({ channel: "C2", threadTs: "1.0", messageTs: "2.0", slackUserId: "UMAX", text: "<@UBOT> fix this" });
    expect(ephemeral()).toEqual(["Couldn't start: <#C2> isn't mapped to a workspace. Add workspace=<name> or ask an admin to map this channel."]);
    expect(state.work).toEqual([]);
  });

  it("workspace= overrides the channel", async () => {
    state.rows.set(slackChannels, []);
    await slack.startFromSlack({ channel: "C2", threadTs: "1.0", messageTs: "2.0", slackUserId: "UMAX", text: "<@UBOT> workspace=payments fix this" });
    expect(state.work[0]?.fn).toBe("startSessionFor");
  });

  it("someone who isn't a Gustwork member is asked to link their account", async () => {
    await slack.startFromSlack({ channel: "C1", threadTs: "1.0", messageTs: "2.0", slackUserId: "USAM", text: "<@UBOT> fix this" });
    expect(ephemeral()[0]).toMatch(/^Link your Slack account to Gustwork/);
  });

  it("a second mention in a followed thread is a follow-up, not a new session", async () => {
    state.rows.set(slackThreads, [{ id: "t1", channelId: "C1", threadTs: "1.0", sessionId: "s1", startedBySlackId: "UMAX" }]);
    await slack.startFromSlack({ channel: "C1", threadTs: "1.0", messageTs: "3.0", slackUserId: "UMAX", text: "<@UBOT> also handle KRW" });
    expect(state.work.map((w) => w.fn)).toEqual(["sendMessageFor"]);
  });
});

describe("answering from Slack", () => {
  beforeEach(() => {
    state.rows.set(slackThreads, [{ id: "t1", channelId: "C1", threadTs: "1.0", sessionId: "s1", startedBySlackId: "UMAX" }]);
    state.rows.set("openQuestion", [{ id: "q1", content: "Round down?" }]);
  });

  it("the starter's reply becomes the answer", async () => {
    await slack.replyFromSlack({ channel: "C1", threadTs: "1.0", slackUserId: "UMAX", text: "Yes, round down" });
    expect(state.work).toEqual([{ fn: "answerQuestionFor", args: [expect.objectContaining({ id: "u1" }), "q1", { text: "Yes, round down" }, "slack"] }]);
    expect(state.slack.at(-1)?.args.text).toBe("Answer sent to the agent");
  });

  it("other people's replies are just conversation", async () => {
    await slack.replyFromSlack({ channel: "C1", threadTs: "1.0", slackUserId: "UOPS", text: "I think up" });
    expect(state.work).toEqual([]);
  });
});
