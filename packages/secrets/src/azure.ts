/**
 * Microsoft Entra access tokens for Azure Key Vault, first that applies:
 * 1. AZURE_TENANT_ID + AZURE_CLIENT_ID + AZURE_CLIENT_SECRET (an app registration's secret)
 * 2. AZURE_TENANT_ID + AZURE_CLIENT_ID + AZURE_FEDERATED_TOKEN_FILE (AKS workload identity)
 * 3. A managed identity, through the instance metadata service (AZURE_CLIENT_ID picks a user-assigned one)
 */
import { type Deps, request, str } from "./http";

const RESOURCE = "https://vault.azure.net";
const EARLY_MS = 5 * 60_000;
const cached = new WeakMap<Deps, { token: string; expires: number }>();

async function load(deps: Deps): Promise<{ token: string; expires: number }> {
  const { AZURE_TENANT_ID: tenant, AZURE_CLIENT_ID: client, AZURE_CLIENT_SECRET: secret, AZURE_FEDERATED_TOKEN_FILE: federated } = deps.env;
  let j: { access_token?: unknown; expires_in?: unknown };
  if (tenant && client && (secret || federated)) {
    const form = new URLSearchParams({ grant_type: "client_credentials", client_id: client, scope: `${RESOURCE}/.default` });
    if (secret) form.set("client_secret", secret);
    else {
      form.set("client_assertion_type", "urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
      form.set("client_assertion", (await deps.readFile(federated!)).trim());
    }
    const authority = (deps.env.AZURE_AUTHORITY_HOST || "https://login.microsoftonline.com").replace(/\/+$/, "");
    j = (await request(deps, "Microsoft Entra's token endpoint", `${authority}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    })) as typeof j;
  } else {
    const q = new URLSearchParams({ "api-version": "2018-02-01", resource: RESOURCE });
    if (client) q.set("client_id", client);
    j = (await request(deps, "The Azure metadata service (no AZURE_CLIENT_SECRET or AZURE_FEDERATED_TOKEN_FILE was set)", `http://169.254.169.254/metadata/identity/oauth2/token?${q}`, {
      headers: { metadata: "true" },
      metadata: true,
    })) as typeof j;
  }
  return { token: str(j?.access_token, "access_token"), expires: deps.now() + (Number(j?.expires_in) || 3600) * 1000 };
}

export async function azureToken(deps: Deps): Promise<string> {
  const hit = cached.get(deps);
  if (hit && hit.expires - EARLY_MS > deps.now()) return hit.token;
  const fresh = await load(deps);
  cached.set(deps, fresh);
  return fresh.token;
}
