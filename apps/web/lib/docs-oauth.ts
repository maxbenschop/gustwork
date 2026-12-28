import "server-only";
import { randomBytes } from "node:crypto";
import { DOC_SOURCE_LABELS, type DocSourceConfig } from "@gustwork/core";
import { DOCS_OAUTH_ENV, oauthAppFromEnv, type OAuthApp, type OAuthDocKind } from "@gustwork/docs-connectors/oauth";

/**
 * Connecting Notion, Confluence and Google Drive (#72): the Docs tab sends the browser to the
 * service to sign in; it comes back to OAUTH_CALLBACK_PATH with a code the web app trades for
 * tokens, stored encrypted on the source. The worker reads with them; the web app only
 * exchanges and, on Disconnect, revokes them.
 */

export const OAUTH_CALLBACK_PATH = "/api/docs/oauth/callback";
export const docsRedirectUri = (base: string) => `${base}${OAUTH_CALLBACK_PATH}`;

/** Holds the state while the browser is away (encrypted, like the OIDC cookie). */
export const DOCS_OAUTH_COOKIE = "gustwork_docs_oauth";
/** Set when connecting fails; the Docs tab shows it once. */
export const DOCS_ERROR_COOKIE = "gustwork_docs_error";

/** What the browser carries to the service and back. */
export interface DocsOAuthPending {
  state: string;
  kind: OAuthDocKind;
  workspaceId: string;
  userId: string;
  /** Set when reconnecting an existing source. */
  sourceId?: string;
  name: string;
  /** What the connect form asked for, before the service says who the account is. */
  request: { spaces?: string[]; site?: string; folders?: string[] };
  at: number;
}

/** The OAuth app for a kind, or why it isn't set up. */
export function docsOAuthApp(kind: OAuthDocKind): { app: OAuthApp } | { missing: string } {
  const app = oauthAppFromEnv(kind);
  if (app) return { app };
  const env = DOCS_OAUTH_ENV[kind];
  return { missing: `Connecting ${DOC_SOURCE_LABELS[kind]} needs an OAuth app: an admin sets ${env.id} and ${env.secret} on the web app and worker (docs/integrations.md).` };
}

export const newState = () => randomBytes(24).toString("base64url");

/** The config to store, from the form's request and the connected account. Throws a sentence for the person. */
export function sourceConfig(
  pending: DocsOAuthPending,
  account: { who: string; notionWorkspace?: { id: string; name: string }; atlassianSites?: { id: string; url: string; name: string }[] },
): DocSourceConfig {
  if (pending.kind === "notion") {
    const w = account.notionWorkspace ?? { id: "", name: "Notion" };
    return { workspaceId: w.id, workspaceName: w.name, connectedAs: account.who };
  }
  if (pending.kind === "gdrive") return { folders: pending.request.folders ?? [], connectedAs: account.who };
  const sites = account.atlassianSites ?? [];
  const want = pending.request.site?.replace(/\/+$/, "").toLowerCase();
  const site = want ? sites.find((s) => s.url.toLowerCase() === want || s.url.toLowerCase().replace(/^https:\/\//, "") === want.replace(/^https?:\/\//, "")) : sites.length === 1 ? sites[0] : undefined;
  if (!site) {
    if (!sites.length) throw new Error(`${account.who} can't read any Confluence site with Gustwork's access.`);
    throw new Error(
      want
        ? `${account.who} can't reach ${pending.request.site} with Gustwork's access. Sites they can reach: ${sites.map((s) => s.url).join(", ")}.`
        : `${account.who} can reach more than one Confluence site (${sites.map((s) => s.url).join(", ")}). Connect again and name the site.`,
    );
  }
  return { cloudId: site.id, site: site.url, spaces: pending.request.spaces ?? [], connectedAs: account.who };
}
