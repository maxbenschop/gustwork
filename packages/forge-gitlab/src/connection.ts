import { GitLabClient } from "./client";

/** A GitLab connection saved from the setup checklist, as stored (decrypted) in the database. */
export interface StoredGitLab {
  webUrl: string;
  token: string;
}

export interface GitLabConnection {
  /** Where the credentials came from, for messages: `.env` or the setup checklist. */
  source: "env" | "database";
  web: string;
  /** One client for the connection: it remembers who the token is. */
  client: GitLabClient;
}

/** Validates a GitLab address a person typed: http(s), no credentials, no query. Returns it without a trailing slash. */
export function gitlabWebUrl(input: string | undefined): string {
  const raw = (input ?? "").trim() || "https://gitlab.com";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`"${raw}" is not an address. Use the address people open GitLab at, for example https://gitlab.example.com`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("The GitLab address must start with https:// (or http://)");
  if (url.username || url.password || url.search || url.hash) throw new Error("The GitLab address must not hold a user name, a query or a fragment");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * How Gustwork reaches GitLab, in order: `GITLAB_TOKEN` (with `GITLAB_URL` for self-managed)
 * from the environment, then the connection saved from the setup checklist. Null when
 * neither is set. `cache` keeps one client per address and token, so its answers are reused.
 */
export function resolveGitLab(env: Record<string, string | undefined>, stored: StoredGitLab | null, cache?: Map<string, GitLabConnection>): GitLabConnection | null {
  const found = env.GITLAB_TOKEN ? { source: "env" as const, web: gitlabWebUrl(env.GITLAB_URL), token: env.GITLAB_TOKEN } : stored ? { source: "database" as const, web: gitlabWebUrl(stored.webUrl), token: stored.token } : null;
  if (!found) return null;
  const key = `${found.source}|${found.web}|${found.token.length}|${found.token.slice(-12)}`;
  let conn = cache?.get(key);
  if (!conn) {
    conn = { source: found.source, web: found.web, client: new GitLabClient({ token: found.token, web: found.web }) };
    if (cache) {
      cache.clear();
      cache.set(key, conn);
    }
  }
  return conn;
}

/** What a token can do, read from GitLab when it is connected, so setup can say what is wrong with it. */
export interface GitLabTokenCheck {
  username: string;
  bot: boolean;
  /** Scopes of the token, when GitLab says (it does for personal, group and project tokens). */
  scopes: string[] | null;
  expiresAt: string | null;
  version: string | null;
}

/** Asks GitLab who the token is. Throws a sentence a person can act on when the token or address is wrong. */
export async function checkGitLabToken(client: GitLabClient): Promise<GitLabTokenCheck> {
  let user: { username?: string; bot?: boolean };
  try {
    user = (await client.json("", "GET", "/user")) as typeof user;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/\b401\b/.test(message)) throw new Error("GitLab rejected the token. Check that it was copied whole and has not expired.");
    if (/\b403\b/.test(message)) throw new Error("GitLab refused the token: it needs the api scope.");
    throw new Error(`Couldn't reach GitLab at ${client.web}: ${message.slice(0, 200)}`);
  }
  if (!user.username) throw new Error(`${client.web} didn't answer like GitLab. Check the address.`);
  const self = (await client.json("", "GET", "/personal_access_tokens/self").catch(() => null)) as { scopes?: string[]; expires_at?: string | null } | null;
  const version = (await client.json("", "GET", "/version").catch(() => null)) as { version?: string } | null;
  if (self?.scopes && !self.scopes.includes("api")) throw new Error(`The token needs the api scope (it has ${self.scopes.join(", ") || "none"}). Create one with api and try again.`);
  return { username: user.username, bot: user.bot === true, scopes: self?.scopes ?? null, expiresAt: self?.expires_at ?? null, version: version?.version ?? null };
}
