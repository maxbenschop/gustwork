/** The few Slack Web API methods Gustwork uses. Plain fetch, no SDK. */

export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
  ) {
    super(`Slack ${method} failed: ${code}`);
  }
}

export interface SlackUser {
  id: string;
  name?: string;
  real_name?: string;
  profile?: { email?: string; display_name?: string; real_name?: string };
}

export class SlackClient {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly apiUrl = "https://slack.com/api",
  ) {}

  async call<T = Record<string, unknown>>(method: string, body: Record<string, unknown>): Promise<T> {
    const res = await this.fetchImpl(`${this.apiUrl}/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({ ok: false, error: `http_${res.status}` }))) as { ok: boolean; error?: string };
    if (!json.ok) throw new SlackApiError(method, json.error ?? "unknown_error");
    return json as T;
  }

  /** Reading methods take form-encoded arguments more reliably than JSON. */
  async get<T = Record<string, unknown>>(method: string, args: Record<string, string>): Promise<T> {
    const res = await this.fetchImpl(`${this.apiUrl}/${method}?${new URLSearchParams(args)}`, { headers: { authorization: `Bearer ${this.token}` } });
    const json = (await res.json().catch(() => ({ ok: false, error: `http_${res.status}` }))) as { ok: boolean; error?: string };
    if (!json.ok) throw new SlackApiError(method, json.error ?? "unknown_error");
    return json as T;
  }

  async postMessage(msg: { channel: string; thread_ts?: string; text: string; blocks?: unknown[] }): Promise<{ ts: string }> {
    return this.call("chat.postMessage", { ...msg, unfurl_links: false, unfurl_media: false });
  }

  async update(msg: { channel: string; ts: string; text: string; blocks?: unknown[] }): Promise<void> {
    await this.call("chat.update", msg);
  }

  async postEphemeral(msg: { channel: string; user: string; thread_ts?: string; text: string }): Promise<void> {
    await this.call("chat.postEphemeral", msg);
  }

  /** Every message of a thread (the parent first). `ts` may be any message in the thread. */
  async replies(channel: string, ts: string): Promise<{ user?: string; bot_id?: string; text?: string; ts: string; thread_ts?: string }[]> {
    const out: { user?: string; bot_id?: string; text?: string; ts: string; thread_ts?: string }[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.get<{ messages: typeof out; response_metadata?: { next_cursor?: string } }>("conversations.replies", {
        channel,
        ts,
        limit: "200",
        ...(cursor ? { cursor } : {}),
      });
      out.push(...page.messages);
      cursor = page.response_metadata?.next_cursor || undefined;
    } while (cursor && out.length < 1000);
    return out;
  }

  async userInfo(user: string): Promise<SlackUser> {
    return (await this.get<{ user: SlackUser }>("users.info", { user })).user;
  }

  async authTest(): Promise<{ user_id: string; bot_id?: string; team: string; url: string }> {
    return this.call("auth.test", {});
  }
}
