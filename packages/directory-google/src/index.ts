import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import type { GroupDirectory } from "@gustwork/core";

/** Read-only access to groups; nothing else. */
export const DIRECTORY_SCOPE = "https://www.googleapis.com/auth/admin.directory.group.readonly";

export interface GoogleDirectoryOptions {
  /** The service account key file's `client_email` and `private_key`. */
  clientEmail: string;
  privateKey: string;
  /** A Workspace admin the service account acts as (domain-wide delegation needs one). */
  adminEmail: string;
  tokenUrl?: string;
  api?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

/** A cap on nested groups per sign-in, so a huge tree can't stall it. Past it, sign-in fails closed. */
const MAX_GROUPS = 500;

/**
 * Google Workspace groups for a person, from the Admin SDK Directory API.
 * Google's sign-in never includes groups, so Gustwork asks the directory at each sign-in.
 * Returns group emails, which is what Google Workspace mapping rules match on.
 */
export class GoogleDirectory implements GroupDirectory {
  private key: KeyObject;
  private fetchImpl: typeof fetch;
  private now: () => number;
  private token: { value: string; expiresAt: number } | null = null;

  constructor(private opts: GoogleDirectoryOptions) {
    this.key = createPrivateKey(opts.privateKey.replace(/\\n/g, "\n"));
    this.fetchImpl = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Every group the person is in, directly or through nested groups (like Entra ID's claim).
   * `groups.list?userKey=` returns direct groups only, but a group email works as a userKey too,
   * so this walks up from the person's groups to the groups those are in.
   */
  async groupsFor(email: string): Promise<string[]> {
    const seen = new Set<string>();
    let frontier = [email];
    while (frontier.length) {
      const next: string[] = [];
      for (const key of frontier) {
        for (const g of await this.directGroups(key)) {
          if (seen.has(g)) continue;
          seen.add(g);
          next.push(g);
        }
      }
      if (seen.size > MAX_GROUPS) throw new Error(`more than ${MAX_GROUPS} groups, counting nested ones`);
      frontier = next;
    }
    return [...seen];
  }

  private async directGroups(userKey: string): Promise<string[]> {
    const api = (this.opts.api ?? "https://admin.googleapis.com").replace(/\/+$/, "");
    const groups: string[] = [];
    let pageToken: string | undefined;
    do {
      const q = new URLSearchParams({ userKey, maxResults: "200" });
      if (pageToken) q.set("pageToken", pageToken);
      const res = await this.fetchImpl(`${api}/admin/directory/v1/groups?${q}`, { headers: { authorization: `Bearer ${await this.accessToken()}` } });
      if (!res.ok) throw new Error(`Google Directory API: ${res.status} ${await res.text().catch(() => "")}`.trim());
      const body = (await res.json()) as { groups?: { email?: string }[]; nextPageToken?: string };
      for (const g of body.groups ?? []) if (g.email) groups.push(g.email.toLowerCase());
      pageToken = body.nextPageToken;
    } while (pageToken);
    return groups;
  }

  /** OAuth 2.0 JWT bearer grant as the admin, cached until five minutes before it expires. */
  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt - 5 * 60_000 > this.now()) return this.token.value;
    const tokenUrl = this.opts.tokenUrl ?? "https://oauth2.googleapis.com/token";
    const iat = Math.floor(this.now() / 1000);
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const unsigned = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({ iss: this.opts.clientEmail, sub: this.opts.adminEmail, scope: DIRECTORY_SCOPE, aud: tokenUrl, iat, exp: iat + 3600 })}`;
    const assertion = `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(this.key).toString("base64url")}`;
    const res = await this.fetchImpl(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
    });
    if (!res.ok) throw new Error(`Google token exchange failed: ${res.status}`);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: body.access_token, expiresAt: this.now() + body.expires_in * 1000 };
    return body.access_token;
  }
}

/**
 * Builds the directory from `GOOGLE_DIRECTORY_CREDENTIALS` (the service account JSON key)
 * or `GOOGLE_DIRECTORY_CREDENTIALS_PATH`. Returns null when neither is set.
 */
export function googleDirectoryFromEnv(env: Record<string, string | undefined>, readFile: (path: string) => string, adminEmail: string): GoogleDirectory | null {
  const raw = env.GOOGLE_DIRECTORY_CREDENTIALS || (env.GOOGLE_DIRECTORY_CREDENTIALS_PATH ? readFile(env.GOOGLE_DIRECTORY_CREDENTIALS_PATH) : "");
  if (!raw) return null;
  const key = JSON.parse(raw) as { client_email?: string; private_key?: string };
  if (!key.client_email || !key.private_key) throw new Error("The Google service account key needs client_email and private_key");
  return new GoogleDirectory({ clientEmail: key.client_email, privateKey: key.private_key, adminEmail });
}
