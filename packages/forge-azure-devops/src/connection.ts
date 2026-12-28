import { AzureDevOpsClient, type AzureDevOpsAuth } from "./client";

/** An Azure DevOps connection saved from the setup checklist, as stored (secrets decrypted) in the database. */
export interface StoredAzureDevOps {
  webUrl: string;
  organization: string;
  authKind: AzureDevOpsAuth["kind"];
  tenantId: string | null;
  clientId: string | null;
  /** The personal access token or the client secret; null for a managed identity. */
  secret: string | null;
}

export interface AzureDevOpsConnection {
  /** Where the credentials came from, for messages: `.env` or the setup checklist. */
  source: "env" | "database";
  web: string;
  organization: string;
  /** One client for the connection: it keeps its Entra token until it runs out, and remembers who it is. */
  client: AzureDevOpsClient;
}

/**
 * Validates an Azure DevOps Server address a person typed: http(s), no credentials, no query.
 * Empty means Azure DevOps Services, https://dev.azure.com. Returns it without a trailing slash.
 */
export function azureDevOpsWebUrl(input: string | undefined): string {
  const raw = (input ?? "").trim() || "https://dev.azure.com";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`"${raw}" is not an address. Leave it empty for Azure DevOps Services, or use your server's address, for example https://ado.example.com/tfs`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("The Azure DevOps address must start with https:// (or http://)");
  if (url.username || url.password || url.search || url.hash) throw new Error("The Azure DevOps address must not hold a user name, a query or a fragment");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** An organization (or, on Azure DevOps Server, a collection) name: a URL path segment Azure accepts. */
export function azureDevOpsOrganization(input: string | undefined): string {
  const org = (input ?? "").trim().replace(/^https:\/\/dev\.azure\.com\//i, "").replace(/\/+$/, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(org)) throw new Error(`"${org}" is not an organization name. Use the part after dev.azure.com/ in its address, for example "acme".`);
  return org;
}

/** How to sign in, from the environment: a service principal, then a managed identity, then a personal access token. */
function authFromEnv(env: Record<string, string | undefined>): AzureDevOpsAuth | null {
  if (env.AZURE_DEVOPS_CLIENT_ID && env.AZURE_DEVOPS_CLIENT_SECRET && env.AZURE_DEVOPS_TENANT_ID) {
    return { kind: "service-principal", tenantId: env.AZURE_DEVOPS_TENANT_ID, clientId: env.AZURE_DEVOPS_CLIENT_ID, clientSecret: env.AZURE_DEVOPS_CLIENT_SECRET, authority: env.AZURE_AUTHORITY_HOST || undefined };
  }
  if (env.AZURE_DEVOPS_MANAGED_IDENTITY && !/^(0|false|no|off)$/i.test(env.AZURE_DEVOPS_MANAGED_IDENTITY)) return managedIdentity(env, env.AZURE_DEVOPS_CLIENT_ID || undefined);
  if (env.AZURE_DEVOPS_TOKEN) return { kind: "pat", token: env.AZURE_DEVOPS_TOKEN };
  return null;
}

/** App Service and Container Apps hand out tokens on their own endpoint; elsewhere it is the instance metadata address. */
function managedIdentity(env: Record<string, string | undefined>, clientId: string | undefined): AzureDevOpsAuth {
  const endpoint = env.IDENTITY_ENDPOINT && env.IDENTITY_HEADER ? { url: env.IDENTITY_ENDPOINT, header: env.IDENTITY_HEADER } : undefined;
  return { kind: "managed-identity", clientId, endpoint };
}

function authFromStored(stored: StoredAzureDevOps, env: Record<string, string | undefined>): AzureDevOpsAuth {
  if (stored.authKind === "service-principal") return { kind: "service-principal", tenantId: stored.tenantId ?? "", clientId: stored.clientId ?? "", clientSecret: stored.secret ?? "", authority: env.AZURE_AUTHORITY_HOST || undefined };
  if (stored.authKind === "managed-identity") return managedIdentity(env, stored.clientId ?? undefined);
  return { kind: "pat", token: stored.secret ?? "" };
}

/**
 * How Gustwork reaches Azure DevOps, in order: `AZURE_DEVOPS_ORG` with a credential from the
 * environment (`AZURE_DEVOPS_URL` for Azure DevOps Server), then the connection saved from the
 * setup checklist. Null when neither is set. `cache` keeps one client per connection, so its
 * Entra token and identity are reused.
 */
export function resolveAzureDevOps(env: Record<string, string | undefined>, stored: StoredAzureDevOps | null, cache?: Map<string, AzureDevOpsConnection>): AzureDevOpsConnection | null {
  const envAuth = env.AZURE_DEVOPS_ORG ? authFromEnv(env) : null;
  const found = envAuth
    ? { source: "env" as const, web: azureDevOpsWebUrl(env.AZURE_DEVOPS_URL), organization: azureDevOpsOrganization(env.AZURE_DEVOPS_ORG), auth: envAuth }
    : stored
      ? { source: "database" as const, web: azureDevOpsWebUrl(stored.webUrl), organization: azureDevOpsOrganization(stored.organization), auth: authFromStored(stored, env) }
      : null;
  if (!found) return null;
  const secret = found.auth.kind === "pat" ? found.auth.token : found.auth.kind === "service-principal" ? `${found.auth.clientId}:${found.auth.clientSecret}` : (found.auth.clientId ?? "");
  const key = `${found.source}|${found.web}|${found.organization}|${found.auth.kind}|${secret.length}|${secret.slice(-12)}`;
  let conn = cache?.get(key);
  if (!conn) {
    conn = { source: found.source, web: found.web, organization: found.organization, client: new AzureDevOpsClient({ web: found.web, organization: found.organization, auth: found.auth }) };
    if (cache) {
      cache.clear();
      cache.set(key, conn);
    }
  }
  return conn;
}

/** What setup learns from Azure DevOps when a credential is connected. */
export interface AzureDevOpsCheck {
  /** Who Gustwork signs in as. */
  username: string;
  /** How many repositories it can read in the organization. */
  repositories: number;
}

/** Signs in and lists the organization's repositories. Throws a sentence a person can act on when something is wrong. */
export async function checkAzureDevOps(client: AzureDevOpsClient): Promise<AzureDevOpsCheck> {
  let me: { id: string; name: string };
  try {
    me = await client.identity();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/Entra/.test(message)) throw new Error(message);
    if (/\b(401|203)\b|credential/.test(message)) throw new Error(`Azure DevOps didn't accept the credential for ${client.organization}. Check that it was copied whole, hasn't expired, and was added to the organization.`);
    if (/\b404\b/.test(message)) throw new Error(`There is no organization "${client.organization}" at ${client.web}. Check its name and the address.`);
    throw new Error(`Couldn't reach Azure DevOps at ${client.web}: ${message.slice(0, 200)}`);
  }
  let repositories: number;
  try {
    repositories = (await client.list<unknown>("", `/${encodeURIComponent(client.organization)}/_apis/git/repositories`, 1)).length;
  } catch (err) {
    throw new Error(`Signed in to Azure DevOps as ${me.name || me.id}, but couldn't list the organization's repositories: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}. A personal access token needs the Code (read, write & manage) scope.`);
  }
  return { username: me.name || me.id, repositories };
}

/** A stored connection's row, its secret decrypted with `open` (the database's `openSecret`). */
export async function storedAzureDevOps(
  row: { organizationId: string; webUrl: string; organization: string; authKind: AzureDevOpsAuth["kind"]; tenantId: string | null; clientId: string | null; secretEnc: string | null },
  open: (organizationId: string, sealed: string) => Promise<string>,
): Promise<StoredAzureDevOps> {
  return { webUrl: row.webUrl, organization: row.organization, authKind: row.authKind, tenantId: row.tenantId, clientId: row.clientId, secret: row.secretEnc ? await open(row.organizationId, row.secretEnc) : null };
}
