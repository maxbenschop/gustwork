import "server-only";
import { auditEvent, type AuditInput } from "@gustwork/core";
import { auditEvents, type Db } from "@gustwork/db";
import { githubUrls } from "@gustwork/forge-github";
import { githubConnection } from "./github";
import type { ClaimDeps } from "./github-claim";
import { GITHUB_RELAY_PATH, signUpBaseUrl } from "./hosted";
import { hostedGitHubOAuth } from "./trial";

/**
 * Hosted: the one public GitHub App (HALL-50). Its id and key come from `.env` (GITHUB_APP_ID,
 * GITHUB_APP_PRIVATE_KEY), its user authorization from GITHUB_APP_CLIENT_ID and
 * GITHUB_APP_CLIENT_SECRET, and GitHub returns every browser to the bare domain's relay.
 * On GitHub the App must have "Request user authorization (OAuth) during installation" and
 * "Redirect on update" turned on (docs/hosted.md section 2).
 */

/** Set after a claim a non-owner can't make: the approval link to send to an owner (encrypted). */
export const APPROVAL_COOKIE = "gustwork_github_approval";
export const APPROVAL_COOKIE_PATH = "/admin/setup";
/** Set by "Find installations": the unclaimed installations the admin proved they administer (encrypted FoundInstallations). */
export const FOUND_COOKIE = "gustwork_github_found";

export const relayRedirectUri = () => `${signUpBaseUrl()}${GITHUB_RELAY_PATH}`;

export async function hostedGitHub() {
  const conn = await githubConnection();
  const oauth = hostedGitHubOAuth();
  if (!conn?.app || conn.source !== "env") throw new Error("GitHub isn't set up on this server: the operator must set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY.");
  if (!oauth) throw new Error("GitHub sign-in isn't set up on this server: the operator must set GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET.");
  const app = conn.app;
  const web = githubUrls().web;
  return {
    app,
    oauth: { ...oauth, web, api: githubUrls().api },
    /** Where "Connect GitHub" sends the browser: pick an account and repositories for the App. */
    installUrl: async (state: string) => {
      const slug = (await app.botLogin()).replace(/\[bot\]$/, "");
      const url = new URL(`${web}/apps/${encodeURIComponent(slug)}/installations/new`);
      url.searchParams.set("state", state);
      return url.toString();
    },
  };
}

/** What the claim rules need, for the organization `db` is scoped to. */
export async function claimDeps(db: Db): Promise<ClaimDeps> {
  const { app, oauth } = await hostedGitHub();
  return {
    db,
    oauth,
    redirectUri: relayRedirectUri(),
    // Only when GitHub won't show the person their own membership: ask with an installation token,
    // which needs the App's "Members: read" permission. Any failure is `false` (fail closed).
    membershipFallback: (installationId) => async (org, login) => {
      const { token } = (await app.request("POST", `/app/installations/${installationId}/access_tokens`, { permissions: { members: "read" } })) as { token: string };
      return (await app.request("GET", `/orgs/${encodeURIComponent(org)}/memberships/${encodeURIComponent(login)}`, undefined, token)) as { role?: unknown; state?: unknown };
    },
  };
}

/** Audit for a GitHub account that approved through an owner's link: no Gustwork person to name. */
export async function auditAsGitHubUser(db: Db, organizationId: string, login: string, input: AuditInput) {
  await db.insert(auditEvents).values(auditEvent(input, { organizationId, actor: { id: null, name: `@${login} on GitHub`, kind: "system" }, source: "web" }));
}
