import "server-only";
import { BlockedAddressError, tenantFetch } from "@gustwork/egress/guard";
import { assertUsableSecret } from "./provider-input";
import { UserError } from "./result";

/**
 * Asks a provider for its models with the given key. Whether an agent can run on one of them only a
 * call tells (`testModel`).
 * Returns the model ids, or throws a UserError that says what went wrong and which field to fix.
 */
export async function listProviderModels(protocol: "anthropic" | "openai", baseUrl: string, apiKey: string | null): Promise<string[]> {
  const base = baseUrl.replace(/\/+$/, "");
  const url = protocol === "anthropic" ? (base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`) : `${base}/models`;
  let host: string;
  try {
    host = new URL(url).host;
  } catch {
    throw new UserError("The base URL isn't a web address. It should start with https://.", "baseUrl");
  }
  assertUsableSecret({ kind: "api" }, apiKey ?? "");
  const headers: Record<string, string> =
    protocol === "anthropic" ? { "anthropic-version": "2023-06-01", ...(apiKey ? { "x-api-key": apiKey } : {}) } : apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  let res: Response;
  try {
    res = await tenantFetch(url, { headers, signal: AbortSignal.timeout(8000), redirect: "manual", cache: "no-store" });
  } catch (e) {
    // Hosted: the base URL is not https, or leads to a private address (docs/hosted.md section 3).
    if (e instanceof BlockedAddressError) throw new UserError(`The base URL can't be used: ${e.message}`, "baseUrl");
    const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    throw new UserError(timeout ? `No answer from ${host} within 8 seconds. Check the base URL and that the server is reachable from Gustwork.` : `Couldn't reach ${host}. Check the base URL.`, "baseUrl");
  }
  if (res.status === 401 || res.status === 403) throw new UserError(`The provider rejected the API key (HTTP ${res.status}). Check the key and try again.`, "apiKey");
  if (res.status === 404) throw new UserError(`${url} doesn't exist (HTTP 404). Check the base URL${protocol === "openai" ? "; OpenAI-compatible servers usually end in /v1" : ""}.`, "baseUrl");
  if (res.status >= 300 && res.status < 400) throw new UserError(`The server redirected to another address (HTTP ${res.status}). Use the final URL as the base URL.`, "baseUrl");
  if (!res.ok) throw new UserError(`The provider answered HTTP ${res.status}. Try again, or check its status page.`);
  const body = (await res.json().catch(() => null)) as { data?: { id?: unknown }[]; models?: { name?: unknown }[] } | null;
  const ids = [...(body?.data ?? []).map((m) => m.id), ...(body?.models ?? []).map((m) => m.name)].filter((x): x is string => typeof x === "string");
  return [...new Set(ids)];
}
