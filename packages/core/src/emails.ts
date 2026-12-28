/** Email address helpers. No imports, so client components can use them (`@gustwork/core/emails`). */

/**
 * Splits pasted text into addresses (commas, semicolons, spaces or new lines; "Ana <ana@acme.com>"
 * works too) and says what's wrong with each invalid one: "bob@acme has no domain."
 */
export function parseEmails(text: string): { email: string; error: string | null }[] {
  const seen = new Set<string>();
  const out: { email: string; error: string | null }[] = [];
  for (const segment of text.split(/[,;\n]+/)) {
    const angled = /<([^>]*)>/.exec(segment);
    const parts = angled ? [angled[1]!] : segment.split(/\s+/);
    for (const raw of parts) {
      const email = raw.replace(/^mailto:/i, "").trim().toLowerCase();
      if (!email || seen.has(email)) continue;
      seen.add(email);
      out.push({ email, error: emailError(email) });
    }
  }
  return out;
}

export function emailError(email: string): string | null {
  const at = email.indexOf("@");
  if (at < 0) return `${email} is missing an @.`;
  if (at === 0) return `${email} has no name before the @.`;
  const domain = email.slice(at + 1);
  if (domain.includes("@")) return `${email} has more than one @.`;
  if (!domain) return `${email} has no domain.`;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return `${email} has no domain.`;
  if (!/^[^\s@"<>()[\]\\,;:]+$/.test(email.slice(0, at))) return `${email} isn't a valid address.`;
  return null;
}

/** "acme.com, @Acme.io" → ["acme.com", "acme.io"]. Invalid entries are dropped. */
export function normalizeDomains(text: string): string[] {
  const out = new Set<string>();
  for (const raw of text.split(/[\s,;]+/)) {
    const d = raw.trim().toLowerCase().replace(/^@/, "");
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)) out.add(d);
  }
  return [...out];
}

export const emailDomain = (email: string) => email.slice(email.lastIndexOf("@") + 1).toLowerCase();
