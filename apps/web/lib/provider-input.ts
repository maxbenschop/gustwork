import "server-only";
import { agentProblem, CLOUD_KINDS, cloudEndpoint, type ProviderSettings, type ProviderShape, providerNeedsSecret, redactSecrets, resolveProvider, secretProblem, usesWorkerIdentity } from "@gustwork/core";
import { isHosted } from "@gustwork/db";
import { BlockedAddressError, tenantFetch } from "@gustwork/egress/guard";
import { CloudCredentials, CredentialError, ModelCallError, completeDirect, probeAgent } from "@gustwork/gateway";
import { UserError } from "./result";

const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();

/**
 * Why a provider may not be saved here, or undefined. On hosted Gustwork the worker is ours, so
 * its cloud identity is too: an organization's provider has to bring its own credentials.
 */
export function hostedProviderProblem(p: Pick<ProviderShape, "kind" | "settings">): string | undefined {
  if (!isHosted() || !usesWorkerIdentity(p) || p.kind === "api") return undefined;
  return `On hosted Gustwork, ${CLOUD_KINDS[p.kind].label} needs credentials of its own: store ${p.kind === "bedrock" ? "an access key" : p.kind === "vertex" ? "a service account key" : "an API key"} with the provider.`;
}

/**
 * The provider a form describes: its type, the API agents speak, its endpoint and its cloud
 * settings, checked. Throws a UserError on the field to fix. An API version agents can't run on is
 * one of those, as leaving it empty always works. Gemini is not: it is a choice, for reviews.
 */
export function providerFromForm(fd: FormData): ProviderShape {
  const auth = field(fd, "auth");
  const r = resolveProvider({
    kind: field(fd, "kind"),
    protocol: field(fd, "protocol"),
    baseUrl: field(fd, "baseUrl"),
    settings: { region: field(fd, "region"), project: field(fd, "project"), apiVersion: field(fd, "apiVersion"), auth: (auth || undefined) as ProviderSettings["auth"], accessKeyId: field(fd, "accessKeyId") },
  });
  if (!r.ok) throw new UserError(r.message, r.field);
  const problem = hostedProviderProblem(r.value);
  if (problem) throw new UserError(problem, "auth");
  const unfit = agentProblem(r.value);
  if (unfit?.field === "apiVersion") throw new UserError(unfit.message, unfit.field);
  return r.value;
}

/** Whether a secret is stored for this provider at all: cloud providers on the worker's identity store none. */
export const storesSecret = (p: Pick<ProviderShape, "kind" | "settings">) => p.kind === "api" || providerNeedsSecret(p);

export const secretName = (p: Pick<ProviderShape, "kind">) => (p.kind === "api" ? "API key" : CLOUD_KINDS[p.kind].secret);

/** Refuses a secret that no request can carry, before it is saved or tried (gustwork#408). */
export function assertUsableSecret(p: Pick<ProviderShape, "kind">, secret: string) {
  const problem = secretProblem(p.kind, secret);
  if (problem) throw new UserError(`The ${problem}. Paste only the key. For a secret with several fields, end the reference in # and the name of the field.`, "apiKey");
}

/** Non-secret settings as the audit log shows them. */
export const settingsView = (p: Pick<ProviderShape, "kind" | "settings">) => ({
  Region: p.settings.region ?? null,
  Project: p.settings.project ?? null,
  "API version": p.kind === "azure_openai" ? (p.settings.apiVersion ?? "v1") : null,
  Credentials: p.kind === "api" ? null : p.settings.auth === "key" ? (p.settings.accessKeyId ? `Access key ${p.settings.accessKeyId}` : `Stored ${secretName(p)}`) : CLOUD_KINDS[p.kind].identity,
});

// The web app's own identity, used only by "Test connection". Runs use the worker's.
const credentials = new CloudCredentials({ allowEnvironment: !isHosted() });

const TIMEOUT_S = 30;

/**
 * "Test connection": one tiny call to `model`, to the endpoint an agent will call and sent the way
 * the model gateway sends a run's calls (gustwork#403). A provider agents can't run on is asked what
 * a review asks instead, and the answer says so. Returns what to tell the admin, or throws a
 * UserError that says what to fix. With the worker's identity, the web app must have the same one
 * for this to pass.
 */
export async function testModel(p: ProviderShape, model: string, secret: string): Promise<string> {
  if (!model) throw new UserError("Enter at least one model to test with.", "models");
  if (!URL.canParse(p.baseUrl)) throw new UserError("The base URL isn't a web address. It should start with https://.", "baseUrl");
  assertUsableSecret(p, secret);
  const route = { providerId: "test", model, ...p, apiKey: secret };
  const o = { fetch: tenantFetch, credentials, signal: AbortSignal.timeout(TIMEOUT_S * 1000) };
  const started = Date.now();
  const answered = (note = "") => `Connected. ${model} answered in ${((Date.now() - started) / 1000).toFixed(1)} s${note}.`;
  const unfit = agentProblem(p);
  try {
    if (!unfit) {
      await probeAgent(route, o);
      return answered();
    }
    const reply = await completeDirect(route, { system: "You are a connection test. Reply with the single word OK.", user: "Reply with OK." }, o);
    return `${answered(reply.trim() ? "" : " (with an empty reply)")} ${unfit.message}`;
  } catch (err) {
    throw testProblem(err, p, model, secret);
  }
}

/** What a failed test means for the admin: what to fix, and on which field. */
function testProblem(err: unknown, p: ProviderShape, model: string, secret: string): UserError {
  const { host } = new URL(p.kind === "api" ? p.baseUrl : cloudEndpoint(p.kind, p.settings, p.baseUrl));
  const label = p.kind === "api" ? host : CLOUD_KINDS[p.kind].label;
  // The setting that decides where the call goes.
  const [where, field] = p.kind === "api" ? ["base URL", "baseUrl"] : p.kind === "azure_openai" ? ["endpoint", "baseUrl"] : [p.kind === "vertex" ? "location" : "region", "region"];
  if (err instanceof ModelCallError) return refusal(err, p, label, model, secret);
  if (err instanceof BlockedAddressError) return new UserError(`The ${p.kind === "api" ? "base URL" : "endpoint"} can't be used: ${err.message}`, "baseUrl");
  if (err instanceof CredentialError) {
    const ambient = usesWorkerIdentity(p);
    return new UserError(
      ambient
        ? `No ${label} credentials here: ${err.message}. This test runs in the web app; runs use the worker's identity. If only the worker has the role, save the provider and check with a first run.`
        : `The stored credentials can't be used: ${err.message}.`,
      ambient ? "auth" : "apiKey",
    );
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
    const advice = p.kind === "api" ? "Check the base URL, and that Gustwork can reach the server. A server that is still loading the model may answer the next test." : `Check that Gustwork can reach ${host}.`;
    return new UserError(`No answer from ${label} within ${TIMEOUT_S} seconds. ${advice}`, field);
  }
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|EAI_AGAIN/i.test(msg)) {
    return new UserError(`Couldn't reach ${host}. Check the ${where}${p.kind === "api" ? ", and that Gustwork can reach the server (a local one must listen on an address Gustwork's containers can see)" : ""}.`, field);
  }
  // Node repeats a header it can't send, and with it the key.
  return new UserError(redactSecrets(msg, [secret]).slice(0, 400));
}

/** The provider answered, and not with what was asked. */
function refusal(err: ModelCallError, p: ProviderShape, label: string, model: string, secret: string): UserError {
  const { status } = err;
  const http = `(HTTP ${status})`;
  const words = redactSecrets(providerWords(err.message), [secret]);
  const said = words ? `: ${words}` : ".";
  const api = p.kind === "api";
  if (status === 200) return new UserError(`${label} took the call, but it failed${said}`);
  if (api && status >= 300 && status < 400) return new UserError(`${label} redirected to another address ${http}. Use the final URL as the base URL.`, "baseUrl");
  if (status === 401 || status === 403) {
    if (api) return new UserError(`${label} refused the API key ${http}${said} Check the key, and that it may use ${model}.`, "apiKey");
    return new UserError(`${label} refused the call ${http}${said} Check the credentials and the permissions in docs/cloud-providers.md.`, p.settings.auth === "key" ? "apiKey" : "auth");
  }
  if (status === 404 || (api && status === 405)) {
    // A server without the endpoint doesn't mention the model: the address is wrong, or the server can't run agents.
    if (api && !/\bmodel\b/i.test(words)) {
      if (p.protocol === "anthropic") return new UserError(`${label} has no Messages API at this address ${http}. Check the base URL.`, "baseUrl");
      const path = /\/v1\/*$/.test(p.baseUrl) ? "" : " Check that the base URL ends in /v1.";
      return new UserError(`${label} has no Responses API at this address ${http}, and agents need it.${path} If the server doesn't have that API, update it or put LiteLLM in front of it.`, "baseUrl");
    }
    const { region } = p.settings;
    // Which Claude model is where: https://docs.cloud.google.com/gemini/platform/resources/locations
    if (p.kind === "vertex" && p.protocol === "anthropic" && region !== "global") {
      return new UserError(`${label} doesn't serve "${model}" in ${region} ${http}${said} Newer Claude models are in global, eu and us, older ones in global and single regions: change the location, or check the model's name and the project.`, "region");
    }
    const also = { api: "", bedrock: " and the region", vertex: region === "global" ? " and the project" : ", the location and the project", azure_openai: ", which is the deployment's, and the endpoint" }[p.kind];
    return new UserError(`${label} doesn't know "${model}" ${http}${said} Check the model's name${also}.`, "models");
  }
  if (status === 429) return new UserError(api ? `The key works, but ${label} is limiting it or the account has no credit left${said}` : `The credentials work, but ${label} is throttling this model or the account has no quota for it${said}`);
  return new UserError(`${label} answered HTTP ${status}${said}`);
}

/** The provider's own sentence out of a failed call, or "" when it only sent a web page or nothing. */
function providerWords(message: string): string {
  const body = message.replace(/^model call failed: \d+ /, "").trim();
  const sentence = (m: string) => (/[.!?]$/.test(m) ? m : `${m}.`);
  try {
    const j = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown; detail?: unknown };
    const m = (typeof j.error === "object" ? j.error?.message : j.error) ?? j.message ?? j.detail;
    if (typeof m === "string" && m) return sentence(m);
  } catch {
    // Cut off, or not JSON: shown as it is.
  }
  return !body || body.startsWith("<") ? "" : sentence(body.slice(0, 300));
}
