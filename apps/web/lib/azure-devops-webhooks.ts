import "server-only";
import { ensureWebhooks } from "@gustwork/forge-azure-devops";
import { azureDevOpsConnection, azureDevOpsWebhook } from "./code-host";
import type { WebhookFailure } from "./gitlab-webhooks";

/** Where Azure DevOps delivers service hooks, given Gustwork's public address. */
export const azureDevOpsWebhookUrl = (base: string) => `${base.replace(/\/+$/, "")}/api/webhooks/azure-devops`;

/** Azure DevOps (in the cloud) can't deliver to an address only this machine can reach. */
const local = (base: string) => !base.trim() || /^https?:\/\/(localhost|127\.|\[::1\])/i.test(base);

/** What to tell someone on a workspace page when its service hooks couldn't be added (see `WEBHOOK_FAILURES` for GitLab's). */
export const AZURE_WEBHOOK_FAILURES: Record<WebhookFailure, string> = {
  "no-secret":
    "Gustwork has no service hook password for Azure DevOps, so it couldn't add its service hooks to the project and refuses anything Azure DevOps sends. Set AZURE_DEVOPS_WEBHOOK_SECRET next to AZURE_DEVOPS_ORG and restart Gustwork, then add the service hooks by hand (docs/code-hosts.md).",
  local:
    "Gustwork has no address Azure DevOps can reach, so it couldn't add its service hooks to the project. Set Gustwork's public address under Admin → Security, then connect Azure DevOps again under Admin → Setup.",
  refused:
    "Azure DevOps refused Gustwork's service hooks for the project. Adding them needs the \"Edit subscriptions\" permission, which Project Administrators have: add Gustwork's identity to that group and connect Azure DevOps again under Admin → Setup.",
};

/**
 * Adds Gustwork's service hook subscriptions to each repository and its project (or updates the
 * ones it added before): pull requests get reviewed, work items can start work and pushes keep
 * code search current. Repositories where that fails are named, and work without them until
 * someone fixes the permission.
 */
export async function addAzureDevOpsWebhooks(repos: string[], base: string): Promise<{ added: string[]; failed: string[]; reason: string; cause: WebhookFailure | null }> {
  const out = { added: [] as string[], failed: [] as string[], reason: "", cause: null as WebhookFailure | null };
  const [conn, hook] = await Promise.all([azureDevOpsConnection(), azureDevOpsWebhook()]);
  if (!conn) return out;
  if (!hook) return { ...out, failed: repos, cause: "no-secret", reason: "Gustwork has no service hook password for Azure DevOps. Set AZURE_DEVOPS_WEBHOOK_SECRET next to AZURE_DEVOPS_ORG and restart Gustwork." };
  if (local(base)) return { ...out, failed: repos, cause: "local", reason: `${base.trim() ? `${base} only works on this machine` : "Gustwork's public address isn't set"}, so Azure DevOps can't deliver service hooks to it. Set Gustwork's public address under Admin → Security.` };
  for (const repo of repos) {
    try {
      await ensureWebhooks(conn.client, repo, azureDevOpsWebhookUrl(base), hook.secret);
      out.added.push(repo);
    } catch (err) {
      out.failed.push(repo);
      out.cause = "refused";
      out.reason ||= (err instanceof Error ? err.message : String(err)).slice(0, 200);
    }
  }
  return out;
}
