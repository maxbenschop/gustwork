import { describe, expect, it } from "vitest";
import {
  ACTION_CANCEL,
  ACTION_HAND_OFF,
  createAppUrl,
  parseRequest,
  questionReply,
  redactThreadText,
  signSlackRequest,
  SlackClient,
  SlackApiError,
  slackConfigFromEnv,
  startMode,
  statusMessage,
  statusWord,
  threadContext,
  titleFrom,
  verifySlackSignature,
  type ThreadState,
} from "../src";

describe("verifySlackSignature", () => {
  const secret = "8f742231b10e8888abcd99yyyzzz85a5";
  const body = "token=x&team_id=T1";
  const now = 1_700_000_000_000;
  const ts = String(now / 1000);

  it("accepts a request signed with the signing secret", () => {
    expect(verifySlackSignature({ signingSecret: secret, body, timestamp: ts, signature: signSlackRequest(secret, body, ts), now })).toBe(true);
  });

  it("refuses a changed body, a wrong secret and a missing header", () => {
    const signature = signSlackRequest(secret, body, ts);
    expect(verifySlackSignature({ signingSecret: secret, body: `${body}&x=1`, timestamp: ts, signature, now })).toBe(false);
    expect(verifySlackSignature({ signingSecret: "other", body, timestamp: ts, signature, now })).toBe(false);
    expect(verifySlackSignature({ signingSecret: secret, body, timestamp: ts, signature: null, now })).toBe(false);
  });

  it("refuses replays older than five minutes", () => {
    const old = String(now / 1000 - 301);
    expect(verifySlackSignature({ signingSecret: secret, body, timestamp: old, signature: signSlackRequest(secret, body, old), now })).toBe(false);
  });
});

describe("parseRequest", () => {
  it("strips the mention and reads inline options", () => {
    expect(parseRequest("<@UBOT> workspace=platform implement fix the flaky refund test", "UBOT")).toEqual({
      prompt: "fix the flaky refund test",
      workspace: "platform",
      implement: true,
    });
  });

  it("reads options only before the request starts", () => {
    expect(parseRequest("<@UBOT> please implement workspace=x the thing", "UBOT")).toEqual({ prompt: "please implement workspace=x the thing", implement: false, workspace: undefined });
  });

  it("accepts a quoted workspace name", () => {
    expect(parseRequest('<@UBOT> workspace="Payments API" fix it', "UBOT").workspace).toBe("Payments API");
  });

  it("returns an empty prompt for a bare mention", () => {
    expect(parseRequest("<@UBOT>", "UBOT").prompt).toBe("");
  });
});

describe("startMode", () => {
  it("plans first unless told to implement", () => {
    expect(startMode({})).toBe("plan");
    expect(startMode({ reaction: "gustwork" })).toBe("plan");
    expect(startMode({ reaction: "gustwork-ship" })).toBe("implement");
    expect(startMode({ implement: true, channelDefault: "plan" })).toBe("implement");
    expect(startMode({ channelDefault: "implement" })).toBe("implement");
  });
});

describe("redaction", () => {
  it("redacts tokens, card numbers and email addresses, and says so", () => {
    const r = redactThreadText("key ghp_abcdefghijklmnopqrstuvwxyz0123456789AB card 4242 4242 4242 4242 from <mailto:jo@acme.com|jo@acme.com>");
    expect(r.redacted).toBe(true);
    expect(r.text).not.toContain("ghp_");
    expect(r.text).not.toContain("4242 4242");
    expect(r.text).not.toContain("jo@acme.com");
  });

  it("leaves numbers that aren't card numbers alone", () => {
    expect(redactThreadText("order 1234567890123 failed")).toEqual({ text: "order 1234567890123 failed", redacted: false });
  });
});

describe("threadContext", () => {
  it("skips Gustwork's own messages and keeps the newest when too long", () => {
    const msgs = [
      { user: "U1", text: "refunds in JPY are off by one", ts: "1" },
      { bot_id: "B1", text: "Queued: ...", ts: "2" },
      { user: "U2", text: "<@UBOT> fix this", ts: "3" },
    ];
    expect(threadContext(msgs, { botId: "B1" }).text).toBe("@U1: refunds in JPY are off by one\n@U2: @UBOT fix this");
    expect(threadContext(msgs, { botId: "B1", maxChars: 20 }).text).toMatch(/^\(earlier messages left out\)\n/);
  });
});

describe("titleFrom", () => {
  it("uses the first line, shortened", () => {
    expect(titleFrom("\nfix it\nmore")).toBe("fix it");
    expect(titleFrom("x".repeat(100))).toHaveLength(80);
  });
});

describe("status message", () => {
  const base: ThreadState = { title: "Fix JPY rounding", workspace: "Payments", startedBy: "Max", sessionUrl: "https://gustwork.test/w/1/s/2" };
  const run = (status: NonNullable<ThreadState["run"]>["status"], extra: Partial<NonNullable<ThreadState["run"]>> = {}) => ({ ...base, run: { id: "r1", blueprint: "plan", status, ...extra } });

  it("picks the status word", () => {
    expect(statusWord(base)).toBe("Starting");
    expect(statusWord(run("queued"))).toBe("Queued");
    expect(statusWord(run("running"))).toBe("Planning");
    expect(statusWord(run("running", { blueprint: "research" }))).toBe("Researching");
    expect(statusWord(run("running", { blueprint: "implement-plan", step: 2, steps: 5 }))).toBe("Implementing step 2 of 5");
    expect(statusWord({ ...run("succeeded"), planReady: { versionId: "v", version: 1 } })).toBe("Plan ready");
    expect(statusWord(run("succeeded", { prUrl: "https://github.com/a/b/pull/1" }))).toBe("PR opened");
    expect(statusWord({ ...run("needs_human"), question: "JPY?" })).toBe("Needs you");
    expect(statusWord(run("failed"))).toBe("Failed");
  });

  it("leads with the status word and offers the right buttons", () => {
    const ready = statusMessage({ ...run("succeeded"), planReady: { versionId: "v1", version: 1 } });
    expect(ready.text).toBe("Plan ready: Fix JPY rounding");
    const ids = (m: typeof ready) => ((m.blocks[2] as { elements: { action_id: string }[] }).elements).map((e) => e.action_id);
    expect(ids(ready)).toContain(ACTION_HAND_OFF);
    expect(ids(statusMessage(run("queued")))).toContain(ACTION_CANCEL);
    expect(ids(statusMessage(run("running")))).toContain(ACTION_CANCEL);
    expect(ids(statusMessage(run("succeeded")))).not.toContain(ACTION_CANCEL);
  });

  it("escapes text so a title can't inject links or mentions", () => {
    const m = statusMessage({ ...base, title: "<!channel> & <https://evil|x>" });
    expect(JSON.stringify(m.blocks)).toContain("&lt;!channel&gt; &amp; &lt;https://evil|x&gt;");
  });

  it("asks the starter by mention", () => {
    expect(questionReply("U9", "Round <down>?")).toBe("<@U9> The agent has a question: Round &lt;down&gt;?\nReply in this thread to answer.");
  });
});

describe("SlackClient", () => {
  it("sends the bot token and surfaces Slack errors", async () => {
    const calls: [string, RequestInit][] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      return new Response(JSON.stringify(url.endsWith("chat.update") ? { ok: false, error: "message_not_found" } : { ok: true, ts: "1.2" }));
    }) as unknown as typeof fetch;
    const c = new SlackClient("xoxb-test", fake);
    expect(await c.postMessage({ channel: "C1", text: "hi" })).toMatchObject({ ts: "1.2" });
    expect((calls[0]![1].headers as Record<string, string>).authorization).toBe("Bearer xoxb-test");
    await expect(c.update({ channel: "C1", ts: "1", text: "x" })).rejects.toBeInstanceOf(SlackApiError);
  });
});

describe("setup", () => {
  it("prefills the manifest with this install's URLs", () => {
    const url = decodeURIComponent(createAppUrl("https://gustwork.acme.com/"));
    expect(url).toContain("https://gustwork.acme.com/api/slack/events");
    expect(url).toContain("users:read.email");
  });

  it("is off until both secrets are set", () => {
    expect(slackConfigFromEnv({ GUSTWORK_SLACK_BOT_TOKEN: "xoxb" })).toBeNull();
    expect(slackConfigFromEnv({ GUSTWORK_SLACK_BOT_TOKEN: "xoxb", GUSTWORK_SLACK_SIGNING_SECRET: "s", GUSTWORK_URL: "https://h/" })?.baseUrl).toBe("https://h");
    // Slack's own API unless another address is set (the end-to-end suite's mock).
    const cfg = { GUSTWORK_SLACK_BOT_TOKEN: "xoxb", GUSTWORK_SLACK_SIGNING_SECRET: "s" };
    expect(slackConfigFromEnv(cfg)?.apiUrl).toBeUndefined();
    expect(slackConfigFromEnv({ ...cfg, GUSTWORK_SLACK_API_URL: " http://slack.test/api/ " })?.apiUrl).toBe("http://slack.test/api");
  });
});
