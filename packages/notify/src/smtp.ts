/**
 * Sending email with the organization's settings (gustwork#235): GUSTWORK_SMTP_URL when the
 * server's environment sets it, else what the owner saved on Admin → Security. Both the web app
 * (sign-in links, invites) and the worker (notifications) read the settings here on every send,
 * so a change on the form takes effect without a restart.
 */
import { effectiveSmtp, scrubSmtpError, type EffectiveSmtp, type SmtpSettings } from "@gustwork/core";
import { openSecret, smtpSettings, type Db } from "@gustwork/db";
import { BlockedAddressError, resolvePublic, type Lookup } from "@gustwork/egress/guard";
import { eq } from "drizzle-orm";
import nodemailer from "nodemailer";

type Env = Record<string, string | undefined>;

/** How long to wait for the mail server before giving up, so a wrong host fails the test quickly. */
const TIMEOUT_MS = 15_000;

/**
 * The same limits for every send, the environment's URL included: nodemailer's own default is a
 * two-minute connection timeout, which held an invite dialog for minutes when the server was
 * unreachable. A `?connectionTimeout=` in GUSTWORK_SMTP_URL still overrides these.
 */
export const SMTP_TIMEOUTS = { connectionTimeout: TIMEOUT_MS, greetingTimeout: TIMEOUT_MS, socketTimeout: TIMEOUT_MS * 2 } as const;

/**
 * The organization's saved settings with the password opened (a vault:// reference is read), or
 * null when none are saved. `db` must see the organization's rows: its scoped handle, or the
 * system handle with `organizationId`.
 */
export async function storedSmtp(db: Db, organizationId?: string): Promise<SmtpSettings | null> {
  const [row] = await (organizationId ? db.select().from(smtpSettings).where(eq(smtpSettings.organizationId, organizationId)) : db.select().from(smtpSettings)).limit(1);
  if (!row) return null;
  return {
    host: row.host,
    port: row.port,
    security: row.security,
    username: row.username,
    password: row.passwordEnc ? await openSecret(db, row.organizationId, row.passwordEnc) : null,
    from: row.fromAddress,
  };
}

/** The settings in use for the organization `db` is scoped to (or `organizationId`): the environment's first. */
export async function smtpFor(db: Db, opts: { organizationId?: string; env?: Env } = {}): Promise<EffectiveSmtp | null> {
  const env = opts.env ?? process.env;
  // The environment wins, so its installs never read the table (or need the organization's key).
  if (env.GUSTWORK_SMTP_URL?.trim()) return effectiveSmtp(env, null);
  return effectiveSmtp(env, await storedSmtp(db, opts.organizationId));
}

const hosted = (env: Env) => env.GUSTWORK_HOSTED === "1";

/**
 * The nodemailer transport options for saved settings. On hosted Gustwork the server is one a
 * tenant chose, so it must be a public address (docs/hosted.md section 3): the name is resolved and
 * checked, and the connection goes to the checked address with TLS verified against the name.
 */
export async function transportOptions(s: SmtpSettings, opts: { env?: Env; lookup?: Lookup } = {}) {
  const env = opts.env ?? process.env;
  let host = s.host;
  let servername: string | undefined;
  if (hosted(env)) {
    const [first] = await resolvePublic(s.host, { lookup: opts.lookup });
    host = first!.address;
    servername = s.host;
  }
  return {
    host,
    port: s.port,
    secure: s.security === "tls",
    requireTLS: s.security === "starttls",
    ignoreTLS: s.security === "none",
    auth: s.username ? { user: s.username, pass: s.password ?? "" } : undefined,
    tls: servername ? { servername } : undefined,
    ...SMTP_TIMEOUTS,
  };
}

export interface MailMessage {
  to: string | { name: string; address: string };
  subject: string;
  text: string;
  html?: string;
}

/**
 * Sends one message with the settings given. Errors come back with the password taken out, so
 * they can be shown and logged.
 */
export async function sendMail(smtp: EffectiveSmtp, message: MailMessage, opts: { env?: Env; lookup?: Lookup } = {}): Promise<void> {
  try {
    const transport = nodemailer.createTransport(smtp.source === "env" ? { url: smtp.url!, ...SMTP_TIMEOUTS } : await transportOptions(smtp.settings, opts));
    await transport.sendMail({ from: smtp.settings.from, ...message });
  } catch (err) {
    const message = err instanceof BlockedAddressError ? `${smtp.settings.host} can't be used: it is, or resolves to, a private or reserved address.` : err instanceof Error ? err.message : String(err);
    throw new Error(scrubSmtpError(message, smtp.settings.password, smtp.settings.username));
  }
}
