/**
 * Redaction of stored transcripts and gateway logs (HALL-68, docs/data.md): before messages, run
 * events, model call bodies and gateway errors are written, credentials and the organization's own
 * patterns (card numbers, customer IDs...) are replaced. What the agent and the model saw is not
 * changed, only what Gustwork keeps.
 */

import { REDACTED } from "./audit";
import { cleanText } from "./clean-text";

export interface RedactionSettings {
  /** Replace numbers that pass the Luhn check and look like payment cards (13 to 19 digits). */
  cardNumbers?: boolean;
  /** Regular expressions (JavaScript syntax, case-sensitive) whose matches are replaced. Set by an owner; keep them simple, they run on every write. */
  patterns?: string[];
}

/** Credentials, as `looksLikeSecret` in ./audit knows them, but global, to replace every occurrence in long text. */
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  // GitHub: 36 letters and digits, or `ghs_<app id>_<JWT>` for a GitHub App since 2026 (gustwork#387). The longer form
  // first, so a signed token goes whole; a full stop after it stays.
  /\bgh[pousr]_(?:[A-Za-z0-9._-]{35,}[A-Za-z0-9_-]|[A-Za-z0-9]{20,})/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\b(AIza[0-9A-Za-z_-]{35})\b/g, // Google API keys
  /\b(glpat-[A-Za-z0-9_-]{20,})\b/g, // GitLab
  /\b[A-Za-z0-9]{76}AZDO[A-Za-z0-9]{4}\b/g, // Azure DevOps personal access tokens (the 84-character format)
];

/** 13 to 19 digits, optionally in groups split by spaces or dashes. */
const CARD_CANDIDATE = /\b\d(?:[ -]?\d){12,18}\b/g;

export function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** Longest pattern accepted, and how many: they run on every stored message. */
export const MAX_REDACTION_PATTERNS = 20;
const MAX_PATTERN_LENGTH = 300;

/**
 * Checks the organization's patterns when they are saved. Returns the reason the first bad one is
 * refused, or null. Patterns that can match the empty string are refused: they would do nothing useful.
 */
export function redactionPatternProblem(patterns: readonly string[]): string | null {
  if (patterns.length > MAX_REDACTION_PATTERNS) return `At most ${MAX_REDACTION_PATTERNS} patterns.`;
  for (const p of patterns) {
    if (p.length > MAX_PATTERN_LENGTH) return `"${p.slice(0, 40)}…" is longer than ${MAX_PATTERN_LENGTH} characters.`;
    let re: RegExp;
    try {
      re = new RegExp(p, "g");
    } catch (e) {
      return `"${p}" isn't a valid regular expression: ${(e as Error).message}`;
    }
    if (re.test("")) return `"${p}" matches empty text.`;
  }
  return null;
}

/** A function that redacts text with the organization's settings. Build it once per organization and reuse it. */
export function redactor(settings: RedactionSettings | null | undefined): (text: string) => string {
  const custom: RegExp[] = [];
  for (const p of settings?.patterns ?? []) {
    try {
      const re = new RegExp(p, "g");
      if (!re.test("")) custom.push(re);
    } catch {
      // Checked on save; an old bad one is skipped rather than failing every write.
    }
  }
  const cards = settings?.cardNumbers ?? false;
  return (text: string) => {
    if (!text) return text;
    // First: a secret with one of these characters in it is a secret too.
    let out = cleanText(text);
    for (const re of SECRET_PATTERNS) out = out.replace(re, REDACTED);
    if (cards)
      out = out.replace(CARD_CANDIDATE, (m) => {
        const digits = m.replace(/[ -]/g, "");
        return digits.length >= 13 && digits.length <= 19 && luhn(digits) ? REDACTED : m;
      });
    for (const re of custom) out = out.replace(re, REDACTED);
    return out;
  };
}

/** Applies `redact` to every string inside a JSON value (run events, message metadata). */
export function redactDeep<T>(value: T, redact: (s: string) => string): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, redact)) as T;
  if (value && typeof value === "object" && !(value instanceof Date)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, redact)])) as T;
  return value;
}
