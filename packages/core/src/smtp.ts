/**
 * Email settings (gustwork#235, docs/sign-in.md "Email"). An organization's owner sets the mail
 * server on Admin → Security; the install's GUSTWORK_SMTP_URL (and GUSTWORK_EMAIL_FROM) still
 * work and win when set. Pure: parsing, precedence and wording. Storage is `smtp_settings` in
 * @gustwork/db, sending is in @gustwork/notify.
 */

/** How the connection is protected: STARTTLS on 587 (required), TLS from the first byte on 465, or none (a relay on a trusted network). */
export const SMTP_SECURITY = ["starttls", "tls", "none"] as const;
export type SmtpSecurity = (typeof SMTP_SECURITY)[number];

export const SMTP_SECURITY_LABEL: Record<SmtpSecurity, string> = { starttls: "STARTTLS", tls: "TLS", none: "None" };

/** The sender when nobody named one. */
export const DEFAULT_EMAIL_FROM = "Gustwork <gustwork@localhost>";

export interface SmtpServer {
  host: string;
  port: number;
  security: SmtpSecurity;
  username: string | null;
  password: string | null;
}

export interface SmtpSettings extends SmtpServer {
  /** The From header: "Gustwork <gustwork@acme.com>" or a bare address. */
  from: string;
}

/** Where the settings in use come from: the server's environment, or the form on Admin → Security. */
export type SmtpSource = "env" | "stored";

export interface EffectiveSmtp {
  source: SmtpSource;
  settings: SmtpSettings;
  /** Only for "env": the URL exactly as set, which is what is handed to the mail library, so its options keep working. */
  url?: string;
}

export class SmtpSettingsError extends Error {
  constructor(
    message: string,
    /** The form field the message is about. */
    readonly field?: string,
  ) {
    super(message);
  }
}

const defaultPort = (security: SmtpSecurity) => (security === "tls" ? 465 : security === "starttls" ? 587 : 25);

/**
 * Reads an SMTP URL: smtps://user:password@smtp.example.com:465 (TLS) or smtp://… (STARTTLS; no
 * encryption with ?ignoreTLS=true, TLS with ?secure=true, as nodemailer reads them).
 * The user name and password may be percent-encoded. Throws SmtpSettingsError.
 */
export function parseSmtpUrl(raw: string): SmtpServer {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new SmtpSettingsError("That isn't an SMTP URL. Use the form smtps://user:password@smtp.example.com:465.", "url");
  }
  if (url.protocol !== "smtp:" && url.protocol !== "smtps:") throw new SmtpSettingsError("An SMTP URL starts with smtps:// or smtp://.", "url");
  if (!url.hostname) throw new SmtpSettingsError("The SMTP URL has no server name.", "url");
  // The query options nodemailer reads that change the connection's security, read the same way
  // ("true" is true), so the summary says what actually happens: ?secure=true is TLS, and
  // ?ignoreTLS=true on smtp:// never upgrades the connection.
  const flag = (name: string) => url.searchParams.get(name) === "true";
  const tls = url.protocol === "smtps:" || flag("secure");
  const security: SmtpSecurity = tls ? "tls" : flag("ignoreTLS") ? "none" : "starttls";
  const decode = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  return {
    host: url.hostname.replace(/^\[(.*)\]$/, "$1"),
    // Without a port nodemailer uses 465 for TLS and 587 otherwise, also when it ignores STARTTLS.
    port: url.port ? Number(url.port) : tls ? 465 : 587,
    security,
    username: url.username ? decode(url.username) : null,
    password: url.password ? decode(url.password) : null,
  };
}

/** A bare address, or "Name <address>". */
const FROM = /^(?:[^<>@\r\n]*<\s*[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+\s*>|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)$/;

/** The From address someone typed, checked. Throws SmtpSettingsError. */
export function checkFrom(raw: string): string {
  const from = raw.trim();
  if (!from) throw new SmtpSettingsError("Enter the address Gustwork sends from, e.g. Gustwork <gustwork@acme.com>.", "from");
  if (!FROM.test(from)) throw new SmtpSettingsError("Use an email address, or a name and an address: Gustwork <gustwork@acme.com>.", "from");
  return from;
}

/**
 * The server fields someone typed on the form, checked. Throws SmtpSettingsError naming the field.
 * `password` null keeps the one already saved (the form never shows it).
 */
export function checkSmtpServer(input: { host: string; port: string; security: string; username: string }): Omit<SmtpServer, "password"> {
  const host = input.host.trim().replace(/^\[(.*)\]$/, "$1");
  if (!host) throw new SmtpSettingsError("Enter the mail server's name, e.g. smtp.example.com.", "host");
  if (/[\s/:@]/.test(host) && !/^[0-9a-f:]+$/i.test(host)) throw new SmtpSettingsError("Enter only the server's name, e.g. smtp.example.com, without smtp:// or a port.", "host");
  if (!(SMTP_SECURITY as readonly string[]).includes(input.security)) throw new SmtpSettingsError("Choose how the connection is secured.", "security");
  const security = input.security as SmtpSecurity;
  const port = input.port.trim() ? Number(input.port.trim()) : defaultPort(security);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SmtpSettingsError("The port is a number from 1 to 65535, usually 587 or 465.", "port");
  return { host, port, security, username: input.username.trim() || null };
}

/**
 * The settings in use: the environment's when GUSTWORK_SMTP_URL is set (it wins, so an install
 * managed from .env or Helm stays that way), else the organization's saved ones, else none.
 * An unreadable GUSTWORK_SMTP_URL still counts as set: it is handed to the mail library as before,
 * and `gustwork doctor` says what is wrong with it.
 */
export function effectiveSmtp(env: Record<string, string | undefined>, stored: SmtpSettings | null): EffectiveSmtp | null {
  const url = env.GUSTWORK_SMTP_URL?.trim();
  if (url) {
    const from = env.GUSTWORK_EMAIL_FROM?.trim() || DEFAULT_EMAIL_FROM;
    let server: SmtpServer;
    try {
      server = parseSmtpUrl(url);
    } catch {
      server = { host: "", port: 0, security: "starttls", username: null, password: null };
    }
    return { source: "env", settings: { ...server, from }, url };
  }
  return stored ? { source: "stored", settings: stored } : null;
}

/** One line about a server, for people: "smtp.example.com:587, STARTTLS, as apikey". Never the password. */
export function smtpSummary(s: Pick<SmtpServer, "host" | "port" | "security" | "username">): string {
  return [`${s.host}:${s.port}`, SMTP_SECURITY_LABEL[s.security], s.username ? `as ${s.username}` : "without a user name"].join(", ");
}

/** The audit log's view of saved settings: every field by its label, the password only as whether one is set. */
export function smtpAuditFields(s: SmtpSettings | null, passwordChanged = false): Record<string, string | null> {
  if (!s) return { Server: null, Security: null, "User name": null, Password: null, From: null };
  return {
    Server: `${s.host}:${s.port}`,
    Security: SMTP_SECURITY_LABEL[s.security],
    "User name": s.username,
    // A changed password must show as a change without showing either value.
    Password: s.password ? (passwordChanged ? "Set (changed)" : "Set") : "Not set",
    From: s.from,
  };
}

/**
 * Takes secrets out of a mail server's error before anyone sees it: any URL's credentials, and the
 * password as typed, percent-encoded (in a URL) or base64-encoded (alone, or in an AUTH PLAIN line
 * with the user name, which a server may echo back).
 */
export function scrubSmtpError(message: string, password?: string | null, username?: string | null): string {
  let out = message.replace(/(smtps?:\/\/)[^@\s/]*@/gi, "$1***@");
  if (password && password.length >= 3) {
    const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
    const forms = [password, encodeURIComponent(password), b64(password), b64(`\u0000${username ?? ""}\u0000${password}`), b64(`${username ?? ""}\u0000${username ?? ""}\u0000${password}`)];
    for (const form of new Set(forms)) out = out.split(form).join("***");
  }
  return out;
}
