import type { NotificationChannel, NotificationRecipient, OutgoingNotification } from "@gustwork/core";
import { composeSlack } from "./compose";

/** The person can't be reached on this channel (no Slack account with their email). Not a channel outage. */
export class RecipientError extends Error {}

type Fetch = typeof fetch;

/** Slack DMs from a bot (scopes: chat:write, users:read, users:read.email), matched to people by email. */
export class SlackDm implements NotificationChannel {
  readonly name = "slack" as const;
  private readonly ids = new Map<string, string>();

  constructor(
    private readonly token: string,
    private readonly http: Fetch = fetch,
    private readonly api = "https://slack.com/api",
  ) {}

  async send(to: NotificationRecipient, items: OutgoingNotification[]): Promise<void> {
    const channel = await this.userId(to.email);
    await this.call("chat.postMessage", { channel, unfurl_links: false, unfurl_media: false, ...composeSlack(items) });
  }

  private async userId(email: string): Promise<string> {
    const known = this.ids.get(email);
    if (known) return known;
    const res = await this.http(`${this.api}/users.lookupByEmail?email=${encodeURIComponent(email)}`, { headers: { authorization: `Bearer ${this.token}` } });
    const body = (await res.json()) as { ok: boolean; error?: string; user?: { id: string } };
    if (!body.ok || !body.user) {
      if (body.error === "users_not_found") throw new RecipientError(`no Slack account uses ${email}`);
      throw new Error(`Slack users.lookupByEmail: ${body.error ?? res.status}`);
    }
    this.ids.set(email, body.user.id);
    return body.user.id;
  }

  private async call(method: string, payload: object) {
    const res = await this.http(`${this.api}/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as { ok: boolean; error?: string };
    if (!body.ok) throw new Error(`Slack ${method}: ${body.error ?? res.status}`);
  }
}
