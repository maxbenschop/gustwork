import { redactSecrets } from "@gustwork/core";

/**
 * What must never reach a log line or a metric label: secret values, and by
 * default what people and agents wrote (prompts, plans, diffs, messages).
 *
 * Three layers, each cheap:
 * - field names: a field called `apiKey`, `authorization` or `prompt` is
 *   replaced whatever its value;
 * - known values: every environment variable that looks like a credential,
 *   plus anything registered at runtime (a run's model key), is cut out of
 *   every string;
 * - patterns: token formats from @gustwork/core's secret scanner.
 */

const SECRET_FIELD = /(passw(or)?d|^pass$|secret|token$|api[-_]?key|private[-_]?key|authorization|cookie|credential|dsn|^key$|Enc$)/i;
/** Content fields, including run errors (they quote command output and provider replies): logged only with GUSTWORK_LOG_CONTENT=1. */
const CONTENT_FIELD = /^(prompt|system|user|content|plan|diff|question|instructions|history|body|text|messages?|output|stdout|stderr|error|detail|reason|failures)$/i;
// `PRIVATE` alone is not a credential (Next.js sets `__NEXT_PRIVATE_ORIGIN` to the app's URL); `PRIVATE_KEY` is caught by `KEY`.
const SECRET_ENV = /(PASS(WORD)?|SECRET|TOKEN|KEY|CREDENTIALS?)/;
/** Framework variables that only look secret by name: Next.js internals and values it ships to the browser anyway. */
const NOT_SECRET_ENV = /^(__NEXT_|NEXT_PUBLIC_)/;

/** A bare http(s) origin such as `http://localhost:3000`: an address, not a credential. */
function isPlainOrigin(v: string): boolean {
  try {
    const u = new URL(v);
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password && u.pathname === "/" && !u.search && !u.hash;
  } catch {
    return false;
  }
}

const known = new Set<string>();

/** Credentials present in the environment, plus the password in DATABASE_URL. */
function fromEnv(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (!v) continue;
    if (SECRET_ENV.test(k) && !NOT_SECRET_ENV.test(k) && !isPlainOrigin(v)) out.push(v);
    if (/_URL$/.test(k)) {
      try {
        const u = new URL(v);
        if (u.password) out.push(decodeURIComponent(u.password), u.password);
      } catch {}
    }
  }
  return out;
}

let envLoaded = false;
function ensureEnv() {
  if (envLoaded) return;
  envLoaded = true;
  for (const v of fromEnv(process.env)) addKnownSecret(v);
}

/** Registers a value that must never be logged or exported, e.g. a model API key once it is decrypted. */
export function addKnownSecret(value: string | undefined | null) {
  // Short values ("1", "true", "proxy") would mangle every log line and protect nothing.
  if (value && value.length >= 8) known.add(value);
}

/** For tests: forget registered values and read the environment again on next use. */
export function resetKnownSecrets() {
  known.clear();
  envLoaded = false;
}

export function redactString(s: string): string {
  ensureEnv();
  return redactSecrets(s, [...known]);
}

export const includeContent = () => process.env.GUSTWORK_LOG_CONTENT === "1";

/** Deep-copies a log payload with secrets and (by default) content removed. */
export function redactFields(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactString(value);
  if (value === null || typeof value !== "object") return value;
  if (depth > 6) return "[truncated]";
  if (value instanceof Error) {
    // An error may carry text from outside (a provider's response body echoing the prompt).
    // It can offer `logMessage` to say what is safe to log; the stack then loses the full message too.
    const safe = (value as Error & { logMessage?: unknown }).logMessage;
    const message = typeof safe === "string" ? safe : value.message;
    const stack = value.stack && typeof safe === "string" ? value.stack.replace(value.message, safe) : value.stack;
    return { name: value.name, message: redactString(message), stack: stack ? redactString(stack) : undefined };
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((v) => redactFields(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    if (SECRET_FIELD.test(k)) out[k] = "[redacted]";
    else if (CONTENT_FIELD.test(k) && !includeContent()) out[k] = typeof v === "string" ? `[${v.length} chars]` : "[omitted]";
    else out[k] = redactFields(v, depth + 1);
  }
  return out;
}

/**
 * A metric label value. Labels are stored and indexed forever by Prometheus,
 * so they get the strictest treatment: anything that looks secret becomes
 * "redacted", and values are short and printable.
 */
export function safeLabel(value: string | number | boolean | undefined | null): string {
  if (value === undefined || value === null || value === "") return "";
  const s = String(value);
  const r = redactString(s);
  if (r !== s) return "redacted";
  return s.replace(/[^\x20-\x7e]/g, "?").slice(0, 100);
}
