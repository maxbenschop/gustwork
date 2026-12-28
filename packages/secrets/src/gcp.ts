/**
 * Google Cloud access tokens: a service account key file (GOOGLE_APPLICATION_CREDENTIALS), or
 * the metadata server (Compute Engine, Cloud Run, GKE workload identity).
 */
import { createSign } from "node:crypto";
import { b64url, type Deps, request, SecretStoreError, str } from "./http";

const SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const EARLY_MS = 5 * 60_000;
const cached = new WeakMap<Deps, { token: string; expires: number }>();

async function load(deps: Deps): Promise<{ token: string; expires: number }> {
  const file = deps.env.GOOGLE_APPLICATION_CREDENTIALS;
  let j: { access_token?: unknown; expires_in?: unknown };
  if (file) {
    let key: { type?: string; client_email?: string; private_key?: string; token_uri?: string };
    try {
      key = JSON.parse(await deps.readFile(file)) as typeof key;
    } catch (e) {
      throw new SecretStoreError(`GOOGLE_APPLICATION_CREDENTIALS (${file}) could not be read: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (key.type !== "service_account" || !key.client_email || !key.private_key) {
      throw new SecretStoreError(`GOOGLE_APPLICATION_CREDENTIALS must be a service account key (it is "${key.type ?? "unknown"}"). On GKE, leave it unset and use workload identity.`);
    }
    const aud = key.token_uri || "https://oauth2.googleapis.com/token";
    const iat = Math.floor(deps.now() / 1000);
    const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ iss: key.client_email, scope: SCOPE, aud, iat, exp: iat + 3600 }))}`;
    const assertion = `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(key.private_key).toString("base64url")}`;
    j = (await request(deps, "Google's token endpoint", aud, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
    })) as typeof j;
  } else {
    const host = deps.env.GCE_METADATA_HOST || "metadata.google.internal";
    j = (await request(deps, "The Google metadata server (GOOGLE_APPLICATION_CREDENTIALS is not set)", `http://${host}/computeMetadata/v1/instance/service-accounts/default/token`, {
      headers: { "metadata-flavor": "Google" },
      metadata: true,
    })) as typeof j;
  }
  return { token: str(j?.access_token, "access_token"), expires: deps.now() + (Number(j?.expires_in) || 3600) * 1000 };
}

export async function gcpToken(deps: Deps): Promise<string> {
  const hit = cached.get(deps);
  if (hit && hit.expires - EARLY_MS > deps.now()) return hit.token;
  const fresh = await load(deps);
  cached.set(deps, fresh);
  return fresh.token;
}

export async function gcpJson(deps: Deps, what: string, url: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = { authorization: `Bearer ${await gcpToken(deps)}` };
  if (body) headers["content-type"] = "application/json";
  return ((await request(deps, what, url, { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined })) ?? {}) as Record<string, unknown>;
}
