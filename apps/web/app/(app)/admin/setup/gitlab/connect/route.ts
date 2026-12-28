import { randomBytes } from "node:crypto";
import { gitlabConnections, isHosted, onCodeHost, workspaces } from "@gustwork/db";
import { checkGitLabToken, GitLabClient, gitlabWebUrl } from "@gustwork/forge-gitlab";
import { withAudit } from "@/lib/audit";
import { authorize, organization } from "@/lib/auth";
import { beforeConnecting } from "@/lib/code-host";
import { addGitLabWebhooks } from "@/lib/gitlab-webhooks";
import { db } from "@/lib/db";
import { backToSetup, gustworkUrl } from "@/lib/github-flow";
import { sealInput, typedSecret } from "@/lib/secret-input";
import { forgetGitHubVerified } from "@/lib/setup";
import { formScopePath, saveConnection } from "@/lib/code-host-scope";

/**
 * "Connect GitLab" on the setup checklist: checks the access token against GitLab, stores it
 * encrypted with a new webhook secret, and adds Gustwork's webhook to the projects of the
 * workspaces that already exist (docs/code-hosts.md).
 */
export async function POST(req: Request) {
  try {
    const actor = await authorize("manage_github");
    // Hosted: an address our servers would then call (docs/hosted.md section 3), and hosted trials start from a GitHub account.
    if (isHosted()) throw new Error("Hosted Gustwork connects to GitHub only. GitLab needs a self-hosted install.");
    if (process.env.GITLAB_TOKEN) throw new Error("GitLab is connected with GITLAB_TOKEN in .env. Remove it there to manage the connection here.");
    const fd = await req.formData();
    const typed = String(fd.get("token") ?? "").trim();
    if (!typed) throw new Error("Paste a GitLab access token.");
    const web = gitlabWebUrl(String(fd.get("server") ?? ""));
    const scopePath = formScopePath(fd);
    const check = await checkGitLabToken(new GitLabClient({ web, token: await typedSecret(typed, "token") }));
    const values = {
      organizationId: actor.organizationId,
      scopePath,
      webUrl: web,
      username: check.username,
      tokenEnc: await sealInput(actor.organizationId, typed, "token"),
      tokenExpiresAt: check.expiresAt,
      webhookSecretEnc: await sealInput(actor.organizationId, randomBytes(32).toString("hex"), "token"),
      createdBy: actor.id,
      createdAt: new Date(),
    };
    // Another code host beside one already in use (gustwork#212): the workspaces there stay there.
    const scope = await beforeConnecting("gitlab", actor.organizationId);
    await withAudit(
      actor,
      async (tx) => {
        // Reconnecting keeps when GitLab was first connected: the host connected first stays the default.
        await saveConnection("GitLab", () => tx.insert(gitlabConnections).values(values).onConflictDoUpdate({ target: [gitlabConnections.organizationId, gitlabConnections.scopePath], set: { ...values, createdAt: undefined } }));
        // Home can't ask GitLab what the token reaches: Admin → Setup verifies it again.
        await forgetGitHubVerified(tx, actor.organizationId);
      },
      { action: "gitlab.connected", target: { type: "gitlab", id: web, name: web }, data: { username: check.username, bot: check.bot, version: check.version, expiresAt: check.expiresAt, scopePath } },
    );
    const repos = (await db.selectDistinct({ repo: workspaces.repo }).from(workspaces).where(onCodeHost(scope))).map((w) => w.repo);
    const hooks = repos.length ? await addGitLabWebhooks(repos, gustworkUrl(req, (await organization()).baseUrl)) : null;
    if (hooks?.failed.length) return back(req, { error: `GitLab is connected, but its webhook couldn't be added to ${hooks.failed.join(", ")}: ${hooks.reason}` });
    return back(req, { notice: "gitlab-connected" });
  } catch (err) {
    return back(req, { error: err, form: true });
  }
}

/** Back to the step. After an error the GitLab form stays open (`host=gitlab`), since nothing is stored yet to say which host this is. */
function back(req: Request, opts: { error?: unknown; notice?: string; form?: boolean }): Response {
  const res = backToSetup(req, opts);
  if (!opts.form) return res;
  const url = new URL(res.headers.get("location")!);
  url.searchParams.set("host", "gitlab");
  return Response.redirect(url, 303);
}
