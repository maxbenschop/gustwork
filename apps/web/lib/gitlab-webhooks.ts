import "server-only";
import { ensureWebhook } from "@gustwork/forge-gitlab";
import { gitlabConnection, gitlabWebhook } from "./code-host";

/** Where GitLab delivers webhooks, given Gustwork's public address. */
export const gitlabWebhookUrl = (base: string) => `${base.replace(/\/+$/, "")}/api/webhooks/gitlab`;

/** GitLab refuses webhooks to addresses only this machine can reach, and couldn't deliver to them anyway. */
const local = (base: string) => !base.trim() || /^https?:\/\/(localhost|127\.|\[::1\])/i.test(base);

/**
 * Why a webhook couldn't be added: Gustwork has no secret to give it (GitLab set up from the
 * environment without GITLAB_WEBHOOK_SECRET), its address is local or unset, or GitLab refused
 * (most often a token below Maintainer).
 */
export type WebhookFailure = "no-secret" | "local" | "refused";

/**
 * What to tell someone on a page that can't show GitLab's own reason (a workspace page takes
 * only a keyword in its address, never text to show). Without the webhook the workspace
 * works, but nothing GitLab would have told Gustwork about happens.
 */
export const WEBHOOK_FAILURES: Record<WebhookFailure, string> = {
  "no-secret":
    "Gustwork has no webhook secret for GitLab, so it couldn't add its webhook to the project and refuses anything GitLab sends. Set GITLAB_WEBHOOK_SECRET next to GITLAB_TOKEN and restart Gustwork, then add the webhook by hand under the project's Settings → Webhooks with that secret token.",
  local:
    "Gustwork has no address GitLab can reach, so it couldn't add its webhook to the project. Set Gustwork's public address under Admin → Security, then connect GitLab again under Admin → Setup, or add the webhook by hand under the project's Settings → Webhooks.",
  refused:
    "GitLab refused Gustwork's webhook for the project. Adding one needs the Maintainer role: give the token that role and connect GitLab again under Admin → Setup, or add the webhook by hand under the project's Settings → Webhooks.",
};

/**
 * Adds Gustwork's webhook to each project (or updates the one it added before), so merge
 * requests get reviewed, issues can start work and pushes keep code search current. GitLab's
 * group webhooks need a paid tier, so each project gets its own. Needs the Maintainer role;
 * projects where that fails are named, and work without webhooks until someone adds one by hand.
 */
export async function addGitLabWebhooks(repos: string[], base: string): Promise<{ added: string[]; failed: string[]; reason: string; cause: WebhookFailure | null }> {
  const out = { added: [] as string[], failed: [] as string[], reason: "", cause: null as WebhookFailure | null };
  const [conn, hook] = await Promise.all([gitlabConnection(), gitlabWebhook()]);
  if (!conn) return out;
  // GitLab from the environment (GITLAB_TOKEN) with no GITLAB_WEBHOOK_SECRET: connected, yet no webhook can be added or checked.
  if (!hook) return { ...out, failed: repos, cause: "no-secret", reason: "Gustwork has no webhook secret for GitLab. Set GITLAB_WEBHOOK_SECRET next to GITLAB_TOKEN and restart Gustwork." };
  if (local(base)) return { ...out, failed: repos, cause: "local", reason: `${base.trim() ? `${base} only works on this machine` : "Gustwork's public address isn't set"}, so GitLab can't deliver webhooks to it. Set Gustwork's public address under Admin → Security.` };
  for (const repo of repos) {
    try {
      await ensureWebhook(conn.client, repo, gitlabWebhookUrl(base), hook.secret);
      out.added.push(repo);
    } catch (err) {
      out.failed.push(repo);
      out.cause = "refused";
      out.reason ||= (err instanceof Error ? err.message : String(err)).slice(0, 200);
    }
  }
  return out;
}
