import "server-only";
import { ensureWebhook } from "@gustwork/forge-bitbucket/webhook";
import { bitbucketConnection, bitbucketWebhook } from "./code-host";
import type { WebhookFailure } from "./gitlab-webhooks";

/** Where Bitbucket delivers webhooks, given Gustwork's public address. Cloud and Data Center alike. */
export const bitbucketWebhookUrl = (base: string) => `${base.replace(/\/+$/, "")}/api/webhooks/bitbucket`;

/** Bitbucket Cloud can't reach this machine, and Data Center usually can't either. */
const local = (base: string) => !base.trim() || /^https?:\/\/(localhost|127\.|\[::1\])/i.test(base);

/** What to tell someone on a page that can't show Bitbucket's own reason (see lib/gitlab-webhooks.ts). */
export const BITBUCKET_WEBHOOK_FAILURES: Record<WebhookFailure, string> = {
  "no-secret":
    "Gustwork has no webhook secret for Bitbucket, so it couldn't add its webhook to the repository and refuses anything Bitbucket sends. Set BITBUCKET_WEBHOOK_SECRET next to BITBUCKET_TOKEN and restart Gustwork, then add the webhook by hand under the repository's settings with that secret.",
  local:
    "Gustwork has no address Bitbucket can reach, so it couldn't add its webhook to the repository. Set Gustwork's public address under Admin → Security, then connect Bitbucket again under Admin → Setup, or add the webhook by hand under the repository's settings.",
  refused:
    "Bitbucket refused Gustwork's webhook for the repository. Adding one needs admin access to it (on Bitbucket Cloud, a token with the webhook scope): fix the token and connect Bitbucket again under Admin → Setup, or add the webhook by hand under the repository's settings.",
};

/**
 * Adds Gustwork's webhook to each repository (or updates the one it added before), so pull
 * requests get reviewed and pushes keep code search current. Needs admin access to the
 * repository; repositories where that fails are named, and work without webhooks until someone
 * adds one by hand.
 */
export async function addBitbucketWebhooks(repos: string[], base: string): Promise<{ added: string[]; failed: string[]; reason: string; cause: WebhookFailure | null }> {
  const out = { added: [] as string[], failed: [] as string[], reason: "", cause: null as WebhookFailure | null };
  const [conn, hook] = await Promise.all([bitbucketConnection(), bitbucketWebhook()]);
  if (!conn) return out;
  if (!hook) return { ...out, failed: repos, cause: "no-secret", reason: "Gustwork has no webhook secret for Bitbucket. Set BITBUCKET_WEBHOOK_SECRET next to BITBUCKET_TOKEN and restart Gustwork." };
  if (local(base)) return { ...out, failed: repos, cause: "local", reason: `${base.trim() ? `${base} only works on this machine` : "Gustwork's public address isn't set"}, so Bitbucket can't deliver webhooks to it. Set Gustwork's public address under Admin → Security.` };
  for (const repo of repos) {
    try {
      await ensureWebhook(conn.client, repo, bitbucketWebhookUrl(base), hook.secret);
      out.added.push(repo);
    } catch (err) {
      out.failed.push(repo);
      out.cause = "refused";
      out.reason ||= (err instanceof Error ? err.message : String(err)).slice(0, 200);
    }
  }
  return out;
}
