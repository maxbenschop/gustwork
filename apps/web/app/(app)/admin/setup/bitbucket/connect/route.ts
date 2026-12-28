import { randomBytes } from "node:crypto";
import { bitbucketKind } from "@gustwork/core";
import { bitbucketConnections, isHosted, onCodeHost, workspaces } from "@gustwork/db";
import { bitbucketClient, bitbucketWebUrl, bitbucketWorkspace, checkBitbucketToken } from "@gustwork/forge-bitbucket";
import { and, eq } from "drizzle-orm";
import { withAudit } from "@/lib/audit";
import { authorize, organization } from "@/lib/auth";
import { beforeConnecting, bitbucketConnection } from "@/lib/code-host";
import { addBitbucketWebhooks } from "@/lib/bitbucket-webhooks";
import { db } from "@/lib/db";
import { backToSetup, gustworkUrl } from "@/lib/github-flow";
import { sealInput, typedExpiry, typedSecret } from "@/lib/secret-input";
import { forgetGitHubVerified } from "@/lib/setup";
import { formScopePath, saveConnection } from "@/lib/code-host-scope";

/**
 * "Connect Bitbucket" on the setup checklist: checks the access token against Bitbucket Cloud
 * (no address) or a Data Center server, stores it encrypted with a new webhook secret, and adds
 * Gustwork's webhook to the repositories of the workspaces that already exist (docs/code-hosts.md).
 */
export async function POST(req: Request) {
  try {
    const actor = await authorize("manage_github");
    if (isHosted()) throw new Error("Hosted Gustwork connects to GitHub only. Bitbucket needs a self-hosted install.");
    if (process.env.BITBUCKET_TOKEN) throw new Error("Bitbucket is connected with BITBUCKET_TOKEN in .env. Remove it there to manage the connection here.");
    const fd = await req.formData();
    const web = bitbucketWebUrl(String(fd.get("server") ?? ""));
    const typed = String(fd.get("token") ?? "").trim();
    if (!typed) throw new Error("Paste a Bitbucket access token.");
    // Bitbucket Cloud lists repositories by workspace only (gustwork#392): that is this connection's scope.
    const cloud = bitbucketKind(web) === "bitbucket";
    const scopePath = cloud ? bitbucketWorkspace(String(fd.get("scope") ?? "")) : formScopePath(fd);
    if (cloud && !scopePath) throw new Error("Fill in the workspace: the part after bitbucket.org/ in its address.");
    // Bitbucket doesn't say when a token expires: the owner does, so Gustwork can warn ahead (gustwork#209).
    const expiresAt = typedExpiry(fd.get("expiresAt"));
    const check = await checkBitbucketToken(bitbucketClient(web, await typedSecret(typed, "token")), cloud ? scopePath : "");
    const values = {
      organizationId: actor.organizationId,
      scopePath,
      webUrl: web,
      username: check.username,
      tokenEnc: await sealInput(actor.organizationId, typed, "token"),
      tokenExpiresAt: expiresAt,
      webhookSecretEnc: await sealInput(actor.organizationId, randomBytes(32).toString("hex"), "token"),
      createdBy: actor.id,
      createdAt: new Date(),
    };
    // Another code host beside one already in use (gustwork#212): the workspaces there stay there.
    const scope = await beforeConnecting(bitbucketKind(web), actor.organizationId);
    // The stored connection makes way when it names no workspace, from before the form asked, or can't be used any more.
    const usable = Boolean(await bitbucketConnection());
    await withAudit(
      actor,
      async (tx) => {
        await tx
          .update(bitbucketConnections)
          .set({ scopePath })
          .where(and(eq(bitbucketConnections.organizationId, actor.organizationId), usable ? eq(bitbucketConnections.scopePath, "") : undefined));
        // Reconnecting keeps when Bitbucket was first connected: the host connected first stays the default.
        await saveConnection("Bitbucket", () => tx.insert(bitbucketConnections).values(values).onConflictDoUpdate({ target: [bitbucketConnections.organizationId, bitbucketConnections.scopePath], set: { ...values, createdAt: undefined } }));
        // Home can't ask Bitbucket what the token reaches: Admin → Setup verifies it again.
        await forgetGitHubVerified(tx, actor.organizationId);
      },
      { action: "bitbucket.connected", target: { type: "bitbucket", id: web, name: web }, data: { kind: check.kind, username: check.username, scopes: check.scopes, version: check.version, expiresAt, scopePath } },
    );
    const repos = (await db.selectDistinct({ repo: workspaces.repo }).from(workspaces).where(onCodeHost(scope))).map((w) => w.repo);
    const hooks = repos.length ? await addBitbucketWebhooks(repos, gustworkUrl(req, (await organization()).baseUrl)) : null;
    if (hooks?.failed.length) return back(req, { error: `Bitbucket is connected, but its webhook couldn't be added to ${hooks.failed.join(", ")}: ${hooks.reason}` });
    return back(req, { notice: "bitbucket-connected" });
  } catch (err) {
    return back(req, { error: err, form: true });
  }
}

/** Back to the step. After an error the Bitbucket form stays open (`host=bitbucket`), since nothing is stored yet to say which host this is. */
function back(req: Request, opts: { error?: unknown; notice?: string; form?: boolean }): Response {
  const res = backToSetup(req, opts);
  if (!opts.form) return res;
  const url = new URL(res.headers.get("location")!);
  url.searchParams.set("host", "bitbucket");
  return Response.redirect(url, 303);
}
