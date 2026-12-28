import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import { env, people, ports } from "./env";

/**
 * A stand-in for Slack's Web API with just the methods Gustwork calls, plus what the suite needs
 * to play the Slack side: put a message in a thread, deliver a signed event to Gustwork, and read
 * back what Gustwork posted. Gustwork is pointed at it with GUSTWORK_SLACK_API_URL; everything on
 * Gustwork's side (signature check, matching people by email, the status message) is the real code.
 */

export const BOT = { userId: "U0GUSTWORKBOT", botId: "B0GUSTWORKBOT" };
export const SLACK_USER = { id: "U0E2EOWNER", email: people.owner.email, name: people.owner.name };

export interface SlackMessage {
  channel: string;
  ts: string;
  thread_ts?: string;
  user?: string;
  bot_id?: string;
  text: string;
  blocks?: unknown[];
  /** Every text this message has had, oldest first: Gustwork edits its status message in place. */
  history: string[];
  ephemeralTo?: string;
}

export interface SlackMockState {
  messages: SlackMessage[];
  calls: { method: string; at: string }[];
}

/**
 * The mock listens on all interfaces, so the suite's own paths (`/__state`, `/__message`) take a
 * token made for this run. Global setup makes it; the test workers inherit it through the environment.
 */
const TOKEN_ENV = "GUSTWORK_E2E_SLACK_MOCK_TOKEN";
const TOKEN_HEADER = "x-gustwork-e2e-token";
const suiteToken = () => process.env[TOKEN_ENV] ?? "";
const sameToken = (given: unknown, expected: string) => typeof given === "string" && given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));

export function startSlackMock(port = ports.slack): Promise<Server> {
  const token = (process.env[TOKEN_ENV] ||= randomBytes(24).toString("hex"));
  const state: SlackMockState = { messages: [], calls: [] };
  let clock = Math.floor(Date.now() / 1000);
  const nextTs = () => `${++clock}.000100`;
  const ok = (extra: object = {}) => ({ ok: true, ...extra });

  const methods: Record<string, (args: Record<string, unknown>) => object> = {
    "auth.test": () => ok({ user_id: BOT.userId, bot_id: BOT.botId, team: "Gustwork E2E", url: "https://gustwork-e2e.slack.test/" }),
    "users.info": (a) =>
      a.user === SLACK_USER.id ? ok({ user: { id: SLACK_USER.id, name: "olivia", real_name: SLACK_USER.name, profile: { email: SLACK_USER.email, real_name: SLACK_USER.name } } }) : { ok: false, error: "user_not_found" },
    "users.lookupByEmail": (a) => (a.email === SLACK_USER.email ? ok({ user: { id: SLACK_USER.id } }) : { ok: false, error: "users_not_found" }),
    "conversations.replies": (a) => ok({ messages: state.messages.filter((m) => !m.ephemeralTo && m.channel === a.channel && (m.ts === a.ts || m.thread_ts === a.ts)).map(({ history: _h, ...m }) => m) }),
    "chat.postMessage": (a) => {
      const msg: SlackMessage = { channel: String(a.channel), ts: nextTs(), thread_ts: a.thread_ts ? String(a.thread_ts) : undefined, bot_id: BOT.botId, user: BOT.userId, text: String(a.text ?? ""), blocks: a.blocks as unknown[], history: [String(a.text ?? "")] };
      state.messages.push(msg);
      return ok({ ts: msg.ts, channel: msg.channel });
    },
    "chat.update": (a) => {
      const msg = state.messages.find((m) => m.channel === a.channel && m.ts === a.ts);
      if (!msg) return { ok: false, error: "message_not_found" };
      msg.text = String(a.text ?? "");
      msg.blocks = a.blocks as unknown[];
      msg.history.push(msg.text);
      return ok({ ts: msg.ts, channel: msg.channel });
    },
    "chat.postEphemeral": (a) => {
      state.messages.push({ channel: String(a.channel), ts: nextTs(), thread_ts: a.thread_ts ? String(a.thread_ts) : undefined, bot_id: BOT.botId, text: String(a.text ?? ""), history: [String(a.text ?? "")], ephemeralTo: String(a.user) });
      return ok({ message_ts: String(clock) });
    },
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://slack.mock");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

    // The suite's side.
    if (url.pathname.startsWith("/__") && !sameToken(req.headers[TOKEN_HEADER], token)) return send(401, { ok: false, error: "not_the_suite" });
    if (url.pathname === "/__state") return send(200, state);
    if (url.pathname === "/__message" && req.method === "POST") {
      const m = JSON.parse(raw) as { channel: string; user: string; text: string; thread_ts?: string };
      const msg: SlackMessage = { ...m, ts: nextTs(), history: [m.text] };
      state.messages.push(msg);
      return send(200, msg);
    }

    // Gustwork's side: https://slack.com/api/<method>.
    const method = /^\/api\/([\w.]+)$/.exec(url.pathname)?.[1];
    if (!method) return send(404, { ok: false, error: "unknown_path" });
    state.calls.push({ method, at: new Date().toISOString() });
    if (req.headers.authorization !== `Bearer ${env.slack.botToken}`) return send(200, { ok: false, error: "invalid_auth" });
    let args: Record<string, unknown> = Object.fromEntries(url.searchParams);
    if (raw) {
      try {
        args = { ...args, ...(JSON.parse(raw) as Record<string, unknown>) };
      } catch {
        args = { ...args, ...Object.fromEntries(new URLSearchParams(raw)) };
      }
    }
    const handler = methods[method];
    return send(200, handler ? handler(args) : { ok: false, error: "unknown_method" });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    // All interfaces: Gustwork's containers reach it through host.docker.internal. Hence the token above.
    server.listen(port, "0.0.0.0", () => resolve(server));
  });
}

// ── The suite's client ─────────────────────────────────────────────────────

async function asSuite<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${env.slack.mockUrl}${path}`, { ...init, headers: { [TOKEN_HEADER]: suiteToken() } });
  if (!res.ok) throw new Error(`The Slack mock answered ${res.status} on ${path}. Was it started by this run's global setup?`);
  return (await res.json()) as T;
}

export const slackState = () => asSuite<SlackMockState>("/__state");

/** A person writes in a channel. Nothing reaches Gustwork until an event is delivered. */
export async function postAsPerson(text: string, threadTs?: string): Promise<SlackMessage> {
  return asSuite<SlackMessage>("/__message", { method: "POST", body: JSON.stringify({ channel: env.slack.channel, user: SLACK_USER.id, text, thread_ts: threadTs }) });
}

export function signSlack(body: string, timestamp: string, secret = env.slack.signingSecret) {
  return `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
}

/** Delivers an Events API callback to Gustwork, signed the way Slack signs it. */
export async function deliverSlackEvent(event: Record<string, unknown>): Promise<number> {
  const body = JSON.stringify({ type: "event_callback", event });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const res = await fetch(`${env.baseUrl}/api/slack/events`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-slack-request-timestamp": timestamp, "x-slack-signature": signSlack(body, timestamp) },
    body,
  });
  return res.status;
}

/** Gustwork's messages in a thread, the status message first. */
export async function gustworkMessages(threadTs: string): Promise<SlackMessage[]> {
  return (await slackState()).messages.filter((m) => m.bot_id === BOT.botId && m.thread_ts === threadTs);
}
