/**
 * Secret detection for everything that leaves the sandbox: commits before they are
 * pushed, and agent output before it is stored, posted or shown.
 */

export interface SecretRule {
  id: string;
  pattern: RegExp;
}

/** High-signal token formats. Kept narrow on purpose: a false positive blocks a push. */
export const SECRET_RULES: readonly SecretRule[] = [
  { id: "private-key", pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { id: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  // A GitHub App's installation token is `ghs_<app id>_<JWT>` since 2026: about 520 characters with two dots (gustwork#387).
  { id: "github-token", pattern: /\b(?:gh[pousr]_(?:[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{36,})|github_pat_[A-Za-z0-9_]{40,})/ },
  { id: "anthropic-key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { id: "openai-key", pattern: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/ },
  { id: "stripe-key", pattern: /\b[rs]k_live_[A-Za-z0-9]{20,}/ },
  { id: "slack-token", pattern: /\bxox[abeposr]-[A-Za-z0-9-]{10,}/ },
  { id: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}/ },
  { id: "gustwork-token", pattern: /\bgustwork_[A-Za-z0-9_-]{40,}/ },
];

/** Known values (the run's model key, the forge token) shorter than this are ignored. */
const MIN_KNOWN_LENGTH = 8;

export interface SecretFinding {
  rule: string;
  /** File path when scanning a diff. */
  file?: string;
  /** 1-based line: in the new file for a diff, in the text otherwise. */
  line: number;
}

function known(secrets: readonly string[]): string[] {
  return [...new Set(secrets.filter((s) => s.length >= MIN_KNOWN_LENGTH))];
}

function ruleFor(line: string, knownSecrets: readonly string[]): string | undefined {
  if (knownSecrets.some((s) => line.includes(s))) return "known-secret";
  return SECRET_RULES.find((r) => r.pattern.test(line))?.id;
}

/** Scans plain text line by line. */
export function scanText(text: string, knownSecrets: readonly string[] = []): SecretFinding[] {
  const ks = known(knownSecrets);
  const out: SecretFinding[] = [];
  text.split("\n").forEach((l, i) => {
    const rule = ruleFor(l, ks);
    if (rule) out.push({ rule, line: i + 1 });
  });
  return out;
}

/**
 * Scans the added lines of a unified diff (`git diff`, `git log -p`).
 * Removed lines are ignored, so deleting a leaked secret is never blocked.
 */
export function scanDiff(diff: string, knownSecrets: readonly string[] = []): SecretFinding[] {
  const ks = known(knownSecrets);
  const out: SecretFinding[] = [];
  let file: string | undefined;
  let line = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++ ")) {
      file = l.slice(4).replace(/^b\//, "");
      continue;
    }
    if (l.startsWith("--- ")) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (l.startsWith("+")) {
      const rule = ruleFor(l.slice(1), ks);
      if (rule) out.push({ rule, file, line });
      line++;
    } else if (l.startsWith(" ")) line++;
  }
  return out;
}

/** Replaces anything that looks like a secret with a placeholder. */
export function redactSecrets(text: string, knownSecrets: readonly string[] = []): string {
  let out = text;
  for (const s of known(knownSecrets).sort((a, b) => b.length - a.length)) out = out.split(s).join("[REDACTED]");
  // Whole PEM block, not just its header line.
  out = out.replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, "[REDACTED PRIVATE KEY]");
  for (const r of SECRET_RULES) {
    if (r.id !== "private-key") out = out.replace(new RegExp(r.pattern.source, "g"), "[REDACTED]");
  }
  return out;
}

/** "src/config.ts:12 (github-token)", never the secret itself. */
export function describeFindings(findings: readonly SecretFinding[], max = 10): string {
  const lines = findings.slice(0, max).map((f) => `- ${f.file ? `${f.file}:${f.line}` : `line ${f.line}`} (${f.rule})`);
  if (findings.length > max) lines.push(`- …and ${findings.length - max} more`);
  return lines.join("\n");
}
