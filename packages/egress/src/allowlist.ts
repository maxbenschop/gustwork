/**
 * Hosts a sandbox may reach. An entry is a hostname (`registry.npmjs.org`), a
 * wildcard for its subdomains (`*.githubusercontent.com`, which does not match
 * the bare domain), or either with a port (`ollama.internal:11434`). Without a
 * port, an entry allows 80 and 443 only.
 */
export interface AllowRule {
  host: string;
  wildcard: boolean;
  port?: number;
}

const HOST = /^(\*\.)?[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*$/;
const DEFAULT_PORTS = [80, 443];

/** Parses one entry. Accepts pasted URLs (`https://pypi.org/simple/`) and keeps only the host and port. */
export function parseAllowEntry(raw: string): AllowRule | { error: string } {
  let s = raw.trim().toLowerCase();
  if (!s) return { error: "empty entry" };
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "").replace(/^[^@]*@/, "");
  // "host:port", "[v6]:port", or a bare IPv6 address (more than one colon, no port).
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s) ?? (s.split(":").length === 2 ? /^([^:]+):(\d+)$/.exec(s) : null);
  let port: number | undefined;
  if (m) {
    s = m[1]!;
    if (m[2] !== undefined) port = Number(m[2]);
  } else if (s.split(":").length === 2) {
    return { error: `"${raw.trim()}": port must be a number` };
  }
  if (port !== undefined && !(port >= 1 && port <= 65535)) return { error: `"${raw.trim()}": port must be between 1 and 65535` };
  s = s.replace(/\.$/, "");
  if (!HOST.test(s) && !isIp(s)) return { error: `"${raw.trim()}" is not a hostname` };
  const wildcard = s.startsWith("*.");
  return { host: wildcard ? s.slice(2) : s, wildcard, port };
}

/** Parses a list of entries (one per line, or separated by commas or spaces). Throws on the first bad entry. */
export function parseAllowlist(input: string | string[]): AllowRule[] {
  const entries = (Array.isArray(input) ? input : [input]).flatMap((s) => s.split(/[\s,]+/)).filter(Boolean);
  return entries.map((e) => {
    const r = parseAllowEntry(e);
    if ("error" in r) throw new Error(r.error);
    return r;
  });
}

/** Normalizes entries for storage: parsed, lowercased, deduplicated, in input order. */
export function normalizeAllowlist(input: string | string[]): string[] {
  return [...new Set(parseAllowlist(input).map(formatRule))];
}

export function formatRule(r: AllowRule): string {
  const host = r.host.includes(":") ? `[${r.host}]` : r.host;
  return `${r.wildcard ? "*." : ""}${host}${r.port ? `:${r.port}` : ""}`;
}

export function isAllowed(rules: AllowRule[], host: string, port: number): boolean {
  const h = host.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  return rules.some((r) => {
    if (r.port ? r.port !== port : !DEFAULT_PORTS.includes(port)) return false;
    return r.wildcard ? h.endsWith(`.${r.host}`) : h === r.host;
  });
}

function isIp(s: string) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(s) || (/^[0-9a-f:]+$/.test(s) && s.includes(":"));
}

/**
 * Package registries every sandbox may reach unless its environment says
 * otherwise: npm, PyPI, RubyGems, crates.io, Go modules, Maven Central (under
 * both its names) and Gradle's plugin portal. The hosts they send a download on
 * to are here too, except one anybody can upload to: Go's storage bucket (the
 * worker follows that redirect itself, go.ts) and github.com, where the Gradle
 * wrapper gets Gradle (the "GitHub downloads" preset).
 */
export const DEFAULT_ALLOWED_HOSTS = [
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "rubygems.org",
  "index.rubygems.org",
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "repo.maven.apache.org",
  "repo1.maven.org",
  "plugins.gradle.org",
  "plugins-artifacts.gradle.org",
  "services.gradle.org",
];
