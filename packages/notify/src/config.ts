import type { DeliveryChannel } from "@gustwork/core";
import { smtpSettings, type Db } from "@gustwork/db";

type Env = Record<string, string | undefined>;

/**
 * Which delivery channels the server's environment sets up. Unconfigured channels show "Not set up"
 * and are never scheduled. Email may also be set up by the organization (`channelConfigFor`).
 */
export function channelConfig(env: Env = process.env): Record<DeliveryChannel, boolean> {
  return { email: Boolean(env.GUSTWORK_SMTP_URL?.trim()), slack: Boolean(env.GUSTWORK_SLACK_BOT_TOKEN) };
}

/** Which delivery channels the organization `db` is scoped to can use: the environment's, plus email saved on Admin → Security (gustwork#235). */
export async function channelConfigFor(db: Db, env: Env = process.env): Promise<Record<DeliveryChannel, boolean>> {
  const base = channelConfig(env);
  if (base.email) return base;
  const [row] = await db.select({ id: smtpSettings.id }).from(smtpSettings).limit(1);
  return { ...base, email: Boolean(row) };
}

/** Where people reach Gustwork, for links in email and Slack: the base URL from first-run setup, else GUSTWORK_URL. */
export function publicUrl(orgBaseUrl?: string | null, env: Env = process.env): string {
  return (orgBaseUrl || env.GUSTWORK_URL || "http://localhost:3000").replace(/\/+$/, "");
}
