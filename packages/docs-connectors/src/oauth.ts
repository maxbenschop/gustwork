import { DocsSourceError, type DocsCredentials } from "@gustwork/core";
import type { TokenSource } from "./http";

/** The kinds that connect through OAuth (GitHub folders use the GitHub App). */
export const OAUTH_DOC_KINDS = ["notion", "confluence", "gdrive"] as const;
export type OAuthDocKind = (typeof OAUTH_DOC_KINDS)[number];

/** An OAuth app an admin registered with Notion, Atlassian or Google for this install. */
export interface OAuthApp {
  clientId: string;
  clientSecret: string;
}

/** Environment variables holding each OAuth app (docs/integrations.md, "Docs sources"). */
export const DOCS_OAUTH_ENV: Record<OAuthDocKind, { id: string; secret: string }> = {
  notion: { id: "GUSTWORK_NOTION_CLIENT_ID", secret: "GUSTWORK_NOTION_CLIENT_SECRET" },
  confluence: { id: "GUSTWORK_ATLASSIAN_CLIENT_ID", secret: "GUSTWORK_ATLASSIAN_CLIENT_SECRET" },
  gdrive: { id: "GUSTWORK_GOOGLE_CLIENT_ID", secret: "GUSTWORK_GOOGLE_CLIENT_SECRET" },
};

export function oauthAppFromEnv(kind: OAuthDocKind, env: NodeJS.ProcessEnv = process.env): OAuthApp | undefined {
  const { id, secret } = DOCS_OAUTH_ENV[kind];
  const clientId = env[id]?.trim();
  const clientSecret = env[secret]?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

/** Read-only scopes Gustwork asks for. */
export const ATLASSIAN_SCOPES = ["read:page:confluence", "read:space:confluence", "read:me", "offline_access"];
export const GOOGLE_DRIVE_SCOPES = ["https://www.googleapis.com/auth/drive.readonly"];

/** Where to send the browser to connect a source. `redirectUri` must be registered with the app. */
export function authorizeUrl(kind: OAuthDocKind, app: OAuthApp, redirectUri: string, state: string): string {
  const u =
    kind === "notion"
      ? new URL("https://api.notion.com/v1/oauth/authorize")
      : kind === "confluence"
        ? new URL("https://auth.atlassian.com/authorize")
        : new URL("https://accounts.google.com/o/oauth2/v2/auth");
  const p = u.searchParams;
  p.set("client_id", app.clientId);
  p.set("redirect_uri", redirectUri);
  p.set("response_type", "code");
  p.set("state", state);
  if (kind === "notion") p.set("owner", "user");
  if (kind === "confluence") {
    p.set("audience", "api.atlassian.com");
    p.set("scope", ATLASSIAN_SCOPES.join(" "));
    p.set("prompt", "consent");
  }
  if (kind === "gdrive") {
    p.set("scope", GOOGLE_DRIVE_SCOPES.join(" "));
    // A refresh token, every time: the worker syncs long after the person leaves.
    p.set("access_type", "offline");
    p.set("prompt", "consent");
  }
  return u.toString();
}

/** Who connected and what their token can reach, for the source's name and scope. */
export interface ConnectedAccount {
  /** "Jane Doe (jane@acme.com)" */
  who: string;
  /** Notion's workspace, from the token response. */
  notionWorkspace?: { id: string; name: string };
  /** Confluence sites the token can read. */
  atlassianSites?: { id: string; url: string; name: string }[];
}

type TokenResponse = { access_token: string; refresh_token?: string; expires_in?: number; [k: string]: unknown };

const TOKEN_URLS: Record<OAuthDocKind, string> = {
  notion: "https://api.notion.com/v1/oauth/token",
  confluence: "https://auth.atlassian.com/oauth/token",
  gdrive: "https://oauth2.googleapis.com/token",
};

async function tokenRequest(kind: OAuthDocKind, app: OAuthApp, params: Record<string, string>, fetchImpl: typeof fetch): Promise<TokenResponse> {
  let init: RequestInit;
  if (kind === "notion") {
    init = {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString("base64")}` },
      body: JSON.stringify(params),
    };
  } else if (kind === "confluence") {
    init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...params, client_id: app.clientId, client_secret: app.clientSecret }) };
  } else {
    init = { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...params, client_id: app.clientId, client_secret: app.clientSecret }) };
  }
  const res = await fetchImpl(TOKEN_URLS[kind], { ...init, headers: { ...(init.headers as Record<string, string>), accept: "application/json" } });
  const text = await res.text();
  if (!res.ok) {
    let reason = text.slice(0, 200);
    try {
      const j = JSON.parse(text) as { error?: string; error_description?: string; message?: string };
      reason = j.error_description ?? j.message ?? j.error ?? reason;
    } catch {}
    // invalid_grant: the refresh token was revoked, expired or already used.
    const kindOf = res.status === 400 || res.status === 401 ? "auth" : res.status === 429 ? "rate_limit" : "other";
    throw new DocsSourceError(kindOf, `${LABEL[kind]} refused to ${params.grant_type === "refresh_token" ? "renew Gustwork's access" : "finish connecting"} (${reason}).`);
  }
  const json = JSON.parse(text) as TokenResponse;
  if (!json.access_token) throw new DocsSourceError("other", `${LABEL[kind]} sent no access token.`);
  return json;
}

const LABEL: Record<OAuthDocKind, string> = { notion: "Notion", confluence: "Atlassian", gdrive: "Google" };

const credentialsOf = (t: TokenResponse, previous?: DocsCredentials): DocsCredentials => ({
  accessToken: t.access_token,
  // Google keeps the refresh token; Atlassian rotates it on every refresh.
  refreshToken: t.refresh_token ?? previous?.refreshToken,
  expiresAt: t.expires_in ? Date.now() + t.expires_in * 1000 : undefined,
});

/** Trades the code from the redirect for tokens, and asks who they belong to. */
export async function exchangeCode(
  kind: OAuthDocKind,
  app: OAuthApp,
  code: string,
  redirectUri: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ credentials: DocsCredentials; account: ConnectedAccount }> {
  const t = await tokenRequest(kind, app, { grant_type: "authorization_code", code, redirect_uri: redirectUri }, fetchImpl);
  const credentials = credentialsOf(t);
  const get = async <T>(url: string): Promise<T> => {
    const res = await fetchImpl(url, { headers: { authorization: `Bearer ${credentials.accessToken}`, accept: "application/json" } });
    if (!res.ok) throw new DocsSourceError(res.status === 403 ? "permission" : "other", `${LABEL[kind]} didn't say whose account this is (${res.status}).`);
    return res.json() as Promise<T>;
  };
  if (kind === "notion") {
    const owner = (t.owner as { user?: { name?: string; person?: { email?: string } } } | undefined)?.user;
    return {
      credentials,
      account: {
        who: person(owner?.name, owner?.person?.email) || "a Notion user",
        notionWorkspace: { id: String(t.workspace_id ?? ""), name: String(t.workspace_name ?? "Notion") },
      },
    };
  }
  if (kind === "confluence") {
    const [me, sites] = await Promise.all([
      get<{ name?: string; email?: string }>("https://api.atlassian.com/me"),
      get<{ id: string; url: string; name: string; scopes: string[] }[]>("https://api.atlassian.com/oauth/token/accessible-resources"),
    ]);
    return {
      credentials,
      account: { who: person(me.name, me.email) || "an Atlassian user", atlassianSites: sites.filter((s) => s.scopes.some((x) => x.includes("confluence"))).map(({ id, url, name }) => ({ id, url, name })) },
    };
  }
  const about = await get<{ user?: { displayName?: string; emailAddress?: string } }>("https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress)");
  return { credentials, account: { who: person(about.user?.displayName, about.user?.emailAddress) || "a Google user" } };
}

const person = (name?: string, email?: string) => (name && email ? `${name} (${email})` : (name ?? email ?? ""));

export async function refreshCredentials(kind: OAuthDocKind, app: OAuthApp, credentials: DocsCredentials, fetchImpl: typeof fetch = fetch): Promise<DocsCredentials> {
  if (!credentials.refreshToken) throw new DocsSourceError("auth", `${LABEL[kind]} access expired and can't be renewed without signing in again.`);
  const t = await tokenRequest(kind, app, { grant_type: "refresh_token", refresh_token: credentials.refreshToken }, fetchImpl);
  return credentialsOf(t, credentials);
}

/**
 * Revokes a source's tokens on Disconnect. Returns false when the service has no way to
 * (Atlassian: people remove the app from their account) or the call failed; the
 * tokens are deleted from Gustwork either way.
 */
export async function revokeCredentials(kind: OAuthDocKind, app: OAuthApp, credentials: DocsCredentials, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    if (kind === "gdrive") {
      // Revoking the refresh token also revokes the access tokens issued from it.
      const res = await fetchImpl("https://oauth2.googleapis.com/revoke", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: credentials.refreshToken ?? credentials.accessToken }),
        signal: AbortSignal.timeout(10_000),
      });
      // 400 invalid_token: already revoked.
      return res.ok || res.status === 400;
    }
    if (kind === "notion") {
      const res = await fetchImpl("https://api.notion.com/v1/oauth/revoke", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString("base64")}` },
        body: JSON.stringify({ token: credentials.accessToken }),
        signal: AbortSignal.timeout(10_000),
      });
      return res.ok || res.status === 401;
    }
    return false;
  } catch {
    return false;
  }
}

/** Where a person removes Gustwork's access themselves, when Gustwork can't revoke it. */
export const MANAGE_ACCESS_URLS: Record<OAuthDocKind, string> = {
  notion: "https://www.notion.so/profile/integrations",
  confluence: "https://id.atlassian.com/manage-profile/apps",
  gdrive: "https://myaccount.google.com/connections",
};

/**
 * Tokens for one source: refreshed shortly before they expire and after a 401, with the new
 * ones handed to `save` (Atlassian's refresh tokens rotate, so the old one stops working).
 * Concurrent requests share one refresh.
 */
export class OAuthTokens implements TokenSource {
  private inflight: Promise<string> | null = null;

  constructor(
    private kind: OAuthDocKind,
    private app: OAuthApp | undefined,
    private credentials: DocsCredentials,
    private save: (c: DocsCredentials) => Promise<void>,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async token(): Promise<string> {
    if (this.inflight) return this.inflight;
    const exp = this.credentials.expiresAt;
    if (exp !== undefined && exp - 60_000 < Date.now()) return this.refresh();
    return this.credentials.accessToken;
  }

  /** `failed` is the token a 401 came back for: if another request already replaced it, use the new one. */
  refresh(failed?: string): Promise<string> {
    if (failed && failed !== this.credentials.accessToken && !this.inflight) return Promise.resolve(this.credentials.accessToken);
    this.inflight ??= (async () => {
      try {
        if (!this.app) throw new DocsSourceError("auth", `The ${LABEL[this.kind]} OAuth app isn't configured on this worker (${DOCS_OAUTH_ENV[this.kind].id}), so Gustwork can't renew its access.`);
        this.credentials = await refreshCredentials(this.kind, this.app, this.credentials, this.fetchImpl);
        await this.save(this.credentials);
        return this.credentials.accessToken;
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }
}
