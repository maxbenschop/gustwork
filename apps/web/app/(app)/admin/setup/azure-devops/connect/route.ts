import { randomBytes } from "node:crypto";
import { azureDevOpsInEnv } from "@gustwork/core";
import { azureDevOpsConnections, isHosted, onCodeHost, workspaces } from "@gustwork/db";
import { AzureDevOpsClient, azureDevOpsOrganization, azureDevOpsWebUrl, checkAzureDevOps, type AzureDevOpsAuth } from "@gustwork/forge-azure-devops";
import { withAudit } from "@/lib/audit";
import { authorize, organization } from "@/lib/auth";
import { beforeConnecting } from "@/lib/code-host";
import { addAzureDevOpsWebhooks } from "@/lib/azure-devops-webhooks";
import { db } from "@/lib/db";
import { backToSetup, gustworkUrl } from "@/lib/github-flow";
import { sealInput, typedExpiry, typedSecret } from "@/lib/secret-input";
import { forgetGitHubVerified } from "@/lib/setup";
import { formScopePath, saveConnection } from "@/lib/code-host-scope";

const KINDS = ["service-principal", "managed-identity", "pat"] as const;

/**
 * "Connect Azure DevOps" on the setup checklist: signs in with the credential given, stores it
 * (its secret encrypted) with a new service hook password, and adds Gustwork's service hooks to
 * the repositories of the workspaces that already exist (docs/code-hosts.md).
 */
export async function POST(req: Request) {
  try {
    const actor = await authorize("manage_github");
    // Hosted: an address our servers would then call (docs/hosted.md section 3), and hosted trials start from a GitHub account.
    if (isHosted()) throw new Error("Hosted Gustwork connects to GitHub only. Azure DevOps needs a self-hosted install.");
    if (azureDevOpsInEnv(process.env)) throw new Error("Azure DevOps is connected with AZURE_DEVOPS_* in .env. Remove those variables there to manage the connection here.");

    const fd = await req.formData();
    const text = (name: string) => String(fd.get(name) ?? "").trim();
    const kind = KINDS.find((k) => k === text("auth")) ?? "service-principal";
    const web = azureDevOpsWebUrl(text("server"));
    const org = azureDevOpsOrganization(text("organization"));
    const scopePath = formScopePath(fd);
    let auth: AzureDevOpsAuth;
    let typed: string | null = null;
    let tenantId: string | null = null;
    let clientId: string | null = null;
    if (kind === "service-principal") {
      tenantId = text("tenantId");
      clientId = text("clientId");
      typed = text("clientSecret");
      if (!tenantId || !clientId || !typed) throw new Error("A service principal needs its tenant id, client id and a client secret.");
      if (!/^[\w.-]{1,100}$/.test(tenantId) || !/^[\w.-]{1,100}$/.test(clientId)) throw new Error("The tenant and client ids are GUIDs (or the tenant's domain name).");
      auth = { kind, tenantId, clientId, clientSecret: await typedSecret(typed, "clientSecret") };
    } else if (kind === "managed-identity") {
      clientId = text("miClientId") || null;
      if (clientId && !/^[\w.-]{1,100}$/.test(clientId)) throw new Error("The managed identity's client id is a GUID.");
      auth = { kind, clientId: clientId ?? undefined, endpoint: process.env.IDENTITY_ENDPOINT && process.env.IDENTITY_HEADER ? { url: process.env.IDENTITY_ENDPOINT, header: process.env.IDENTITY_HEADER } : undefined };
    } else {
      typed = text("token");
      if (!typed) throw new Error("Paste a personal access token.");
      auth = { kind, token: await typedSecret(typed, "token") };
    }
    // Azure DevOps won't tell a personal access token when it expires, nor Entra a client secret without directory rights: the owner does (gustwork#209).
    const expiryField = kind === "pat" ? "tokenExpiresAt" : "secretExpiresAt";
    const expiresAt = kind === "managed-identity" ? null : typedExpiry(fd.get(expiryField), expiryField);
    const check = await checkAzureDevOps(new AzureDevOpsClient({ web, organization: org, auth }));
    const values = {
      organizationId: actor.organizationId,
      scopePath,
      webUrl: web,
      organization: org,
      authKind: kind,
      tenantId,
      clientId,
      secretEnc: typed ? await sealInput(actor.organizationId, typed, kind === "pat" ? "token" : "clientSecret") : null,
      secretExpiresAt: expiresAt,
      username: check.username,
      webhookSecretEnc: await sealInput(actor.organizationId, randomBytes(32).toString("hex"), "token"),
      createdBy: actor.id,
      createdAt: new Date(),
    };
    // Another code host beside one already in use (gustwork#212): the workspaces there stay there.
    const scope = await beforeConnecting("azure-devops", actor.organizationId);
    await withAudit(
      actor,
      async (tx) => {
        // Reconnecting keeps when Azure DevOps was first connected: the host connected first stays the default.
        await saveConnection("Azure DevOps", () => tx.insert(azureDevOpsConnections).values(values).onConflictDoUpdate({ target: [azureDevOpsConnections.organizationId, azureDevOpsConnections.scopePath], set: { ...values, createdAt: undefined } }));
        // Home can't ask Azure DevOps what it reaches: Admin → Setup verifies it again.
        await forgetGitHubVerified(tx, actor.organizationId);
      },
      { action: "azure_devops.connected", target: { type: "azure_devops", id: `${web}/${org}`, name: `${web}/${org}` }, data: { username: check.username, auth: kind, repositories: check.repositories, expiresAt, scopePath } },
    );
    const repos = (await db.selectDistinct({ repo: workspaces.repo }).from(workspaces).where(onCodeHost(scope))).map((w) => w.repo);
    const hooks = repos.length ? await addAzureDevOpsWebhooks(repos, gustworkUrl(req, (await organization()).baseUrl)) : null;
    if (hooks?.failed.length) return back(req, { error: `Azure DevOps is connected, but its service hooks couldn't be added to ${hooks.failed.join(", ")}: ${hooks.reason}` });
    return back(req, { notice: "azure-devops-connected" });
  } catch (err) {
    return back(req, { error: err, form: true });
  }
}

/** Back to the step. After an error the Azure DevOps form stays open (`host=azure-devops`), since nothing is stored yet to say which host this is. */
function back(req: Request, opts: { error?: unknown; notice?: string; form?: boolean }): Response {
  const res = backToSetup(req, opts);
  if (!opts.form) return res;
  const url = new URL(res.headers.get("location")!);
  url.searchParams.set("host", "azure-devops");
  return Response.redirect(url, 303);
}
