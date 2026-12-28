import { effectiveSmtp, type DeliveryChannel, type NotificationChannel } from "@gustwork/core";
import { smtpSettings, type Db } from "@gustwork/db";
import { SmtpEmail } from "./email";
import { storedSmtp } from "./smtp";
import { SlackDm } from "./slack";

export * from "./config";
export * from "./inbox";
export * from "./deliver";
export * from "./deploys";
export * from "./access";
export * from "./compose";
export * from "./smtp";
export { SmtpEmail } from "./email";
export { SlackDm, RecipientError } from "./slack";

/** The channels this install has configured: GUSTWORK_SMTP_URL (+ GUSTWORK_EMAIL_FROM) and GUSTWORK_SLACK_BOT_TOKEN. */
export function channelsFromEnv(env: Record<string, string | undefined> = process.env): Partial<Record<DeliveryChannel, NotificationChannel>> {
  const out: Partial<Record<DeliveryChannel, NotificationChannel>> = {};
  const smtp = effectiveSmtp(env, null);
  if (smtp) out.email = new SmtpEmail(smtp);
  if (env.GUSTWORK_SLACK_BOT_TOKEN) out.slack = new SlackDm(env.GUSTWORK_SLACK_BOT_TOKEN, fetch, env.GUSTWORK_SLACK_API_URL?.trim().replace(/\/+$/, "") || undefined);
  return out;
}

/**
 * The channels of the organization `db` is scoped to: the environment's, with email from the
 * organization's saved settings when the environment sets none (gustwork#235). Read on every
 * delivery, so a change on Admin → Security needs no restart.
 */
export async function channelsFor(db: Db, env: Record<string, string | undefined> = process.env): Promise<Partial<Record<DeliveryChannel, NotificationChannel>>> {
  const out = channelsFromEnv(env);
  if (out.email) return out;
  const [row] = await db.select({ organizationId: smtpSettings.organizationId }).from(smtpSettings).limit(1);
  if (row) {
    out.email = new SmtpEmail(async () => {
      const smtp = effectiveSmtp(env, await storedSmtp(db, row.organizationId));
      if (!smtp) throw new Error("The email settings were removed.");
      return smtp;
    }, row.organizationId);
  }
  return out;
}
