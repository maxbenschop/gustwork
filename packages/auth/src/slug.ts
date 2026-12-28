/** Slug rules for hosted sign-up (HALL-49). Pure, so the sign-up form can use them in the browser too. */

/**
 * Names that must never be an organization's address: our own services, words people would
 * trust, and names mail and certificate authorities treat specially. Look-alikes of these are
 * refused too (slugSkeleton).
 */
export const RESERVED_SLUGS: readonly string[] = [
  "www", "api", "app", "apps", "admin", "administrator", "status", "statuspage", "health", "metrics",
  "auth", "login", "logout", "signin", "sign-in", "signup", "sign-up", "register", "join", "invite", "oauth", "sso", "saml", "oidc", "id", "identity", "account", "accounts",
  "billing", "pay", "payment", "payments", "checkout", "invoice", "invoices",
  "dashboard", "console", "operator", "ops", "internal", "intranet", "staff", "support", "help", "helpdesk", "docs", "doc", "documentation", "blog", "news", "about", "legal", "terms", "privacy", "security", "trust", "abuse",
  "mail", "email", "smtp", "imap", "pop", "mx", "postmaster", "hostmaster", "webmaster", "noreply", "no-reply",
  "static", "assets", "cdn", "img", "images", "media", "files", "download", "downloads", "upload", "uploads",
  "git", "github", "gitlab", "webhook", "webhooks", "hooks", "events", "queue", "worker", "workers", "gateway", "proxy", "egress", "sandbox", "sandboxes",
  "gustwork", "root", "system", "localhost", "local", "test", "testing", "dev", "development", "staging", "stage", "prod", "production", "demo", "beta", "preview", "sandbox-test",
  "eu", "us", "region",
];

/**
 * The slug with look-alike characters folded and hyphens dropped: `adm1n`, `a-dmin` and `admln`
 * all become `admln`. Two slugs with the same skeleton could be mistaken for each other in an
 * address bar, so only one of them can exist.
 */
export function slugSkeleton(slug: string): string {
  return slug
    .toLowerCase()
    .replace(/-/g, "")
    .replace(/rn/g, "m")
    .replace(/vv/g, "w")
    .replace(/[0]/g, "o")
    .replace(/[1il|!]/g, "l")
    .replace(/[3]/g, "e")
    .replace(/[4]/g, "a")
    .replace(/[5]/g, "s")
    .replace(/[7]/g, "t")
    .replace(/[8]/g, "b")
    .replace(/[9]/g, "g");
}

const RESERVED_SKELETONS = new Set(RESERVED_SLUGS.map(slugSkeleton));

/** "Acme Corp" → "acme-corp": a suggestion for the address field. */
export function suggestSlug(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
}

/** Why a slug can't be used, before asking the database whether it is taken; null when it can. */
export function slugProblem(slug: string): string | null {
  if (slug.length < 3) return "The address needs at least 3 characters.";
  if (slug.length > 40) return "The address can have at most 40 characters.";
  if (!/^[a-z0-9-]+$/.test(slug)) return "Use only lowercase letters, digits and hyphens in the address.";
  if (slug.startsWith("-") || slug.endsWith("-")) return "The address can't start or end with a hyphen.";
  if (slug.includes("--")) return "The address can't have two hyphens in a row.";
  if (/^\d+$/.test(slug)) return "The address needs at least one letter.";
  if (RESERVED_SKELETONS.has(slugSkeleton(slug))) return `"${slug}" is reserved. Choose another address.`;
  return null;
}
