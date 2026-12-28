import { createHmac } from "node:crypto";
import type { Server } from "node:http";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const PORT = 39_917;
let mock: typeof import("../src/slack-mock");
let server: Server;

beforeAll(async () => {
  vi.stubEnv("GUSTWORK_E2E_SLACK_PORT", String(PORT));
  vi.resetModules();
  mock = await import("../src/slack-mock");
  server = await mock.startSlackMock(PORT);
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  vi.unstubAllEnvs();
});

const call = async (method: string, body: unknown, token = "xoxb-gustwork-e2e") => {
  const { env } = await import("../src/env");
  const res = await fetch(`${env.slack.mockUrl}/api/${method}`, { method: "POST", headers: { authorization: `Bearer ${token === "xoxb-gustwork-e2e" ? env.slack.botToken : token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  return (await res.json()) as Record<string, unknown>;
};

it("signs events the way Slack does", () => {
  const body = '{"type":"event_callback"}';
  expect(mock.signSlack(body, "1700000000", "secret")).toBe(`v0=${createHmac("sha256", "secret").update(`v0:1700000000:${body}`).digest("hex")}`);
});

it("keeps a thread: the person's message, Gustwork's status message and every edit of it", async () => {
  const asked = await mock.postAsPerson("<@U0GUSTWORKBOT> add a helper");
  const posted = await call("chat.postMessage", { channel: asked.channel, thread_ts: asked.ts, text: "Starting a session in Tally" });
  expect(posted.ok).toBe(true);
  await call("chat.update", { channel: asked.channel, ts: posted.ts, text: "Plan ready: add a helper" });

  const [status] = await mock.gustworkMessages(asked.ts);
  expect(status!.text).toBe("Plan ready: add a helper");
  expect(status!.history).toEqual(["Starting a session in Tally", "Plan ready: add a helper"]);

  const replies = (await call("conversations.replies", { channel: asked.channel, ts: asked.ts })) as { messages: { text: string }[] };
  expect(replies.messages.map((m) => m.text)).toEqual(["<@U0GUSTWORKBOT> add a helper", "Plan ready: add a helper"]);
});

it("knows the person who asks, by Slack id, with the email Gustwork matches on", async () => {
  const info = (await call("users.info", { user: mock.SLACK_USER.id })) as { ok: boolean; user: { profile: { email: string } } };
  expect(info.user.profile.email).toBe(mock.SLACK_USER.email);
  expect((await call("users.info", { user: "U0NOBODY" })).ok).toBe(false);
});

it("refuses a wrong token and an unknown method, as Slack does", async () => {
  expect(await call("auth.test", {}, "xoxb-wrong")).toEqual({ ok: false, error: "invalid_auth" });
  expect(await call("files.upload", {})).toEqual({ ok: false, error: "unknown_method" });
});

it("keeps its own paths for the suite: without this run's token nobody reads the threads or writes into them", async () => {
  const { env } = await import("../src/env");
  const read = await fetch(`${env.slack.mockUrl}/__state`);
  expect(read.status).toBe(401);
  expect(JSON.stringify(await read.json())).not.toContain("add a helper");
  const write = await fetch(`${env.slack.mockUrl}/__message`, { method: "POST", headers: { "x-gustwork-e2e-token": "guess" }, body: JSON.stringify({ channel: "C1", user: "U1", text: "injected" }) });
  expect(write.status).toBe(401);
  expect((await mock.slackState()).messages.some((m) => m.text === "injected")).toBe(false);
});
