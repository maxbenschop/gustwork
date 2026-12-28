import type { OutgoingNotification } from "@gustwork/core";
import { describe, expect, it } from "vitest";
import { composeEmail, composeSlack } from "../src/compose";
import { RecipientError, SlackDm } from "../src/slack";

const item = (o: Partial<OutgoingNotification> = {}): OutgoingNotification => ({
  event: "agent_question",
  tier: "needs_you",
  reason: "Needs you",
  title: "Add rate limiting",
  headline: "The agent asked you a question",
  body: "Should limits be per user or per <script>alert(1)</script> key?",
  workspace: "acme/api",
  url: "https://gustwork.example/inbox/1",
  answerUrl: "https://gustwork.example/inbox/1",
  muteUrl: "https://gustwork.example/inbox?mute=s1",
  because: "You're getting this because you started the run that asked it.",
  ...o,
});

describe("email", () => {
  it("leads with the reason, says why, and has a plain-text part", () => {
    const m = composeEmail("Ana", [item()]);
    expect(m.subject).toBe("Needs you: Add rate limiting");
    expect(m.text).toContain("Needs you: Add rate limiting (acme/api)");
    expect(m.text).toContain("You're getting this because");
    expect(m.text).toContain("Mute this session: https://gustwork.example/inbox?mute=s1");
  });

  it("escapes model output in HTML", () => {
    const { html } = composeEmail("Ana", [item()]);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("digests several items into one message", () => {
    const m = composeEmail("Ana", [item(), item({ tier: "updates", reason: "Mentioned", answerUrl: null })]);
    expect(m.subject).toBe("1 need you, 2 updates in Gustwork");
  });
});

describe("Slack", () => {
  it("adds Answer for agent questions and escapes mrkdwn", () => {
    const { blocks, text } = composeSlack([item({ title: "<!channel> & co" })]);
    const json = JSON.stringify(blocks);
    expect(json).toContain('"Answer"');
    expect(json).toContain("&lt;!channel&gt; &amp; co");
    expect(text.startsWith("Needs you:")).toBe(true);
  });

  it("has no Answer button for other events", () => {
    expect(JSON.stringify(composeSlack([item({ answerUrl: null })]).blocks)).not.toContain('"Answer"');
  });

  it("finds the person by email and DMs them", async () => {
    const calls: { url: string; body?: string }[] = [];
    const http = (async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body as string | undefined });
      const ok = url.includes("lookupByEmail") ? { ok: true, user: { id: "U123" } } : { ok: true };
      return new Response(JSON.stringify(ok));
    }) as typeof fetch;
    await new SlackDm("xoxb-test", http, "https://slack.test/api").send({ name: "Ana", email: "ana@acme.dev" }, [item()]);
    expect(calls[0]!.url).toBe("https://slack.test/api/users.lookupByEmail?email=ana%40acme.dev");
    expect(JSON.parse(calls[1]!.body!).channel).toBe("U123");
  });

  it("tells a missing Slack account apart from an outage", async () => {
    const http = (async () => new Response(JSON.stringify({ ok: false, error: "users_not_found" }))) as unknown as typeof fetch;
    await expect(new SlackDm("t", http).send({ name: "A", email: "a@b.c" }, [item()])).rejects.toBeInstanceOf(RecipientError);
  });
});
