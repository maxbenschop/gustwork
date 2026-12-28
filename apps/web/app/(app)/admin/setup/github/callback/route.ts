import { githubApps, isHosted, sealSecret } from "@gustwork/db";
import { convertManifestCode, githubUrls, installAppUrl } from "@gustwork/forge-github";
import { cookies } from "next/headers";
import { authorize } from "@/lib/auth";
import { beforeConnecting } from "@/lib/code-host";
import { db } from "@/lib/db";
import { STATE_COOKIE, STATE_PATH, backToSetup, type ManifestState } from "@/lib/github-flow";
import { withAudit } from "@/lib/audit";
import { forgetGitHubVerified } from "@/lib/setup";

/**
 * Step 2: GitHub sends the person back with a one-time code. Exchange it for the
 * App's credentials, store them encrypted, then send the person on to install the App.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const jar = await cookies();
  const raw = jar.get(STATE_COOKIE)?.value;
  jar.delete({ name: STATE_COOKIE, path: STATE_PATH });
  try {
    const actor = await authorize("manage_github");
    let saved: ManifestState | null = null;
    try {
      saved = raw ? (JSON.parse(raw) as ManifestState) : null;
    } catch {}
    if (!saved || !url.searchParams.get("state") || saved.state !== url.searchParams.get("state")) {
      throw new Error("This GitHub link doesn't match a connection started from this browser in the last hour. Start again.");
    }
    // The cookie is the browser's to change, and its addresses are requested below and stored for every later GitHub
    // call. Hosted takes github.com only, so none of them can be made to point at our own network (docs/hosted.md section 3).
    const dotCom = githubUrls();
    if (isHosted() && (saved.api !== dotCom.api || saved.web !== dotCom.web)) throw new Error("Hosted Gustwork connects to github.com only. GitHub Enterprise Server needs a self-hosted install.");
    const code = url.searchParams.get("code");
    if (!code) throw new Error("GitHub didn't send a code back. Start again.");
    const app = await convertManifestCode(code, { web: saved.web, api: saved.api });
    const values = {
      organizationId: actor.organizationId,
      appId: String(app.id),
      slug: app.slug,
      name: app.name,
      htmlUrl: app.htmlUrl,
      owner: app.owner,
      webUrl: saved.web,
      apiUrl: saved.api,
      clientId: app.clientId,
      clientSecretEnc: app.clientSecret ? await sealSecret(db, actor.organizationId, app.clientSecret) : null,
      privateKeyEnc: await sealSecret(db, actor.organizationId, app.privateKey),
      webhookSecretEnc: app.webhookSecret ? await sealSecret(db, actor.organizationId, app.webhookSecret) : null,
      createdBy: actor.id,
      createdAt: new Date(),
    };
    // GitHub beside a host already in use (gustwork#212): the workspaces there stay there.
    if (!isHosted()) await beforeConnecting("github", actor.organizationId);
    // A new App starts uninstalled: Admin → Setup verifies it again before Home shows it as done.
    const store = async (tx: Parameters<typeof forgetGitHubVerified>[0]) => {
      // Reconnecting keeps when GitHub was first connected: the host connected first stays the default.
      await tx.insert(githubApps).values(values).onConflictDoUpdate({ target: githubApps.organizationId, set: { ...values, createdAt: undefined } });
      await forgetGitHubVerified(tx, actor.organizationId);
    };
    await withAudit(actor, store, {
      action: "github.app_created",
      target: { type: "github_app", id: String(app.id), name: app.name },
      data: { slug: app.slug, htmlUrl: app.htmlUrl, owner: app.owner, web: saved.web, webhook: Boolean(app.webhookSecret) },
    });
    return Response.redirect(installAppUrl(app.htmlUrl), 303);
  } catch (err) {
    return backToSetup(req, { error: err });
  }
}
