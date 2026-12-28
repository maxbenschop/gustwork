/**
 * What a model provider is (gustwork#98). "api" is an Anthropic or OpenAI-compatible
 * endpoint with a base URL and an API key. The cloud kinds are reached with the
 * cloud's own request format and credentials; the model gateway translates, so
 * agents still speak the Anthropic or the OpenAI-compatible API to the gateway.
 *
 * Pure and dependency-free: the web app's client components import this file.
 */
export const PROVIDER_KINDS = ["api", "bedrock", "vertex", "azure_openai"] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];
export type CloudKind = Exclude<ProviderKind, "api">;
export type ProviderProtocol = "anthropic" | "openai";

export const isProviderKind = (k: unknown): k is ProviderKind => (PROVIDER_KINDS as readonly unknown[]).includes(k);

/**
 * Where a cloud provider's credentials come from. "environment": the worker's own
 * identity (an IAM role, Workload Identity, a managed identity), so nothing is
 * stored. "key": the secret stored with the provider.
 */
export const PROVIDER_AUTHS = ["environment", "key"] as const;
export type ProviderAuth = (typeof PROVIDER_AUTHS)[number];

/** A cloud provider's settings. None of them is a secret. */
export interface ProviderSettings {
  /** Bedrock: the AWS region (`us-east-1`). Vertex: the location (`global`, `eu`, `us`, or one region such as `us-east5`). */
  region?: string;
  /** Vertex: the Google Cloud project id. */
  project?: string;
  /** Azure OpenAI: the `api-version` of the dated API. Empty: the v1 API, which needs none. */
  apiVersion?: string;
  auth?: ProviderAuth;
  /** Bedrock with a stored key: the access key id. The secret access key is the stored secret. */
  accessKeyId?: string;
}

export interface CloudKindInfo {
  label: string;
  /** The APIs agents can speak to it through the gateway. The first is the default. */
  protocols: readonly ProviderProtocol[];
  /** What the stored secret is, when credentials are stored. */
  secret: string;
  /** What "environment" credentials are called on this cloud. */
  identity: string;
  /** Hosts credentials may be sent to: the host itself or any name under it. */
  hosts: readonly string[];
}

export const CLOUD_KINDS: Record<CloudKind, CloudKindInfo> = {
  bedrock: {
    label: "Amazon Bedrock",
    protocols: ["anthropic"],
    secret: "secret access key",
    identity: "The worker's IAM role",
    hosts: ["amazonaws.com", "amazonaws.com.cn", "api.aws"],
  },
  vertex: {
    label: "Google Vertex AI",
    protocols: ["anthropic", "openai"],
    secret: "service account key",
    identity: "The worker's service account",
    hosts: ["googleapis.com"],
  },
  azure_openai: {
    label: "Azure OpenAI",
    protocols: ["openai"],
    secret: "API key",
    identity: "The worker's Entra ID identity",
    hosts: ["openai.azure.com", "cognitiveservices.azure.com", "services.ai.azure.com", "openai.azure.us", "cognitiveservices.azure.us", "openai.azure.cn", "cognitiveservices.azure.cn"],
  },
};

export const providerKindLabel = (kind: ProviderKind, protocol: ProviderProtocol) => (kind === "api" ? (protocol === "anthropic" ? "Anthropic" : "OpenAI-compatible") : CLOUD_KINDS[kind].label);

const REGION = /^[a-z][a-z0-9-]{1,40}$/;
const PROJECT = /^[a-z0-9][a-z0-9.:-]{2,62}$/;
const API_VERSION = /^[A-Za-z0-9][A-Za-z0-9.-]{0,39}$/;
const ACCESS_KEY_ID = /^[A-Z0-9]{16,128}$/;

/** The endpoint a region implies. Azure has none: its endpoint is the resource's own. */
export function cloudBaseUrl(kind: CloudKind, settings: ProviderSettings): string {
  const region = settings.region ?? "";
  if (kind === "bedrock") return `https://bedrock-runtime.${region}.${region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com"}`;
  if (kind !== "vertex") return "";
  if (region === "global") return "https://aiplatform.googleapis.com";
  return region === "eu" || region === "us" ? `https://aiplatform.${region}.rep.googleapis.com` : `https://${region}-aiplatform.googleapis.com`;
}

/**
 * Where a cloud provider's calls go: the endpoint it was given, else the one its region implies.
 * Vertex AI providers saved for `eu` or `us` before gustwork#404 hold an address Google serves nothing at.
 */
export function cloudEndpoint(kind: CloudKind, settings: ProviderSettings, baseUrl: string): string {
  const url = baseUrl.trim().replace(/\/+$/, "");
  return !url || (kind === "vertex" && url === `https://${settings.region}-aiplatform.googleapis.com`) ? cloudBaseUrl(kind, settings) : url;
}

/**
 * Why a cloud provider's requests may not go to `baseUrl`, or undefined. The gateway adds the
 * cloud's credentials to every request, so the address has to be that cloud's: otherwise
 * whoever edits a provider could point it at a server of their own and read a token there.
 */
export function cloudHostProblem(kind: CloudKind, baseUrl: string): string | undefined {
  const info = CLOUD_KINDS[kind];
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return `${info.label} needs an endpoint that is a web address.`;
  }
  if (url.protocol !== "https:") return `${info.label} endpoints must use https://.`;
  const host = url.hostname.toLowerCase();
  if (!info.hosts.some((h) => host.endsWith(`.${h}`))) return `${host} is not an ${info.label} address (expected a name ending in ${info.hosts.slice(0, 2).join(" or ")}).`;
  return undefined;
}

export interface ProviderShape {
  kind: ProviderKind;
  protocol: ProviderProtocol;
  baseUrl: string;
  settings: ProviderSettings;
}

export type ResolvedProvider = { ok: true; value: ProviderShape } | { ok: false; field: string; message: string };

/**
 * Checks a provider as typed or as written in a configuration file, and fills in what its kind
 * implies: the API agents speak and, for Bedrock and Vertex, the endpoint. `field` names the
 * form field (or document key) to fix. Whether a secret is present is the caller's to check
 * with `providerNeedsSecret`.
 */
export function resolveProvider(input: { kind?: string; protocol?: string; baseUrl?: string; settings?: ProviderSettings }): ResolvedProvider {
  const kind = input.kind || "api";
  const bad = (field: string, message: string): ResolvedProvider => ({ ok: false, field, message });
  if (!isProviderKind(kind)) return bad("kind", "Pick a provider type.");
  const baseUrl = (input.baseUrl ?? "").trim();
  if (kind === "api") {
    if (input.protocol !== "anthropic" && input.protocol !== "openai") return bad("protocol", "Pick an API.");
    if (!/^https?:\/\/\S+$/.test(baseUrl)) return bad("baseUrl", "Enter the provider's base URL, starting with https://.");
    return { ok: true, value: { kind, protocol: input.protocol, baseUrl, settings: {} } };
  }
  const info = CLOUD_KINDS[kind];
  const protocol = input.protocol || info.protocols[0]!;
  if (!info.protocols.includes(protocol as ProviderProtocol)) {
    return bad("protocol", `${info.label} is used through the ${info.protocols.map((p) => (p === "anthropic" ? "Anthropic" : "OpenAI-compatible")).join(" or the ")} API.`);
  }
  const s = input.settings ?? {};
  const auth = s.auth ?? "environment";
  if (!(PROVIDER_AUTHS as readonly string[]).includes(auth)) return bad("auth", "Pick where the credentials come from.");
  const settings: ProviderSettings = { auth };
  const region = (s.region ?? "").trim();
  if (kind !== "azure_openai") {
    if (!REGION.test(region)) return bad("region", kind === "bedrock" ? "Enter the AWS region, for example us-east-1." : "Enter the Vertex AI location: global, eu, us, or a region such as us-east5.");
    settings.region = region;
  }
  if (kind === "vertex") {
    const project = (s.project ?? "").trim();
    if (!PROJECT.test(project)) return bad("project", "Enter the Google Cloud project id.");
    settings.project = project;
  }
  if (kind === "bedrock" && auth === "key") {
    const accessKeyId = (s.accessKeyId ?? "").trim();
    if (!ACCESS_KEY_ID.test(accessKeyId)) return bad("accessKeyId", "Enter the access key id (it starts with AKIA or ASIA).");
    settings.accessKeyId = accessKeyId;
  }
  if (kind === "azure_openai") {
    const apiVersion = (s.apiVersion ?? "").trim();
    if (apiVersion && !API_VERSION.test(apiVersion)) return bad("apiVersion", "Enter an API version such as 2025-04-01-preview, or leave it empty for the v1 API.");
    if (apiVersion) settings.apiVersion = apiVersion;
  }
  // Azure's endpoint is the resource's; a pasted one may carry the API's path.
  const url = kind === "azure_openai" ? baseUrl.replace(/\/+$/, "").replace(/\/openai(\/v1)?$/, "") : cloudEndpoint(kind, settings, baseUrl);
  if (!url) return bad("baseUrl", "Enter the resource's endpoint, for example https://my-resource.openai.azure.com.");
  const problem = cloudHostProblem(kind, url);
  if (problem) return bad("baseUrl", problem);
  return { ok: true, value: { kind, protocol: protocol as ProviderProtocol, baseUrl: url, settings } };
}

/** The first dated Azure OpenAI version with the Responses API (https://learn.microsoft.com/azure/ai-foundry/openai/api-version-lifecycle). */
const AZURE_RESPONSES_SINCE = "2025-03-01";

/**
 * Why no agent can run on this provider, or null (gustwork#403). Agents on an OpenAI-compatible API run on the
 * Codex CLI, which only speaks the Responses API. A review asks for a plain chat completion, so it works on these too.
 * `field` is the setting that decides it. Whether an "api" server has the Responses API only a call can tell.
 */
export function agentProblem(p: Pick<ProviderShape, "kind" | "protocol" | "settings">): { field: "protocol" | "apiVersion"; message: string } | null {
  if (p.kind === "vertex" && p.protocol === "openai") {
    return { field: "protocol", message: "Agents can't run on Gemini, because Google Vertex AI doesn't serve it through the Responses API they need. It works for reviews." };
  }
  const version = p.kind === "azure_openai" ? (p.settings.apiVersion ?? "") : "";
  if (/^\d{4}-\d{2}-\d{2}/.test(version) && version.slice(0, 10) < AZURE_RESPONSES_SINCE) {
    return { field: "apiVersion", message: `Agents can't run on Azure OpenAI's API version ${version}, because it doesn't have the Responses API they need. Use ${AZURE_RESPONSES_SINCE}-preview or later, or leave the version empty for the v1 API.` };
  }
  return null;
}

/**
 * What is wrong with a provider's secret that no request can carry, as "API key has a line break…", or
 * undefined. A reference to a secret with several fields gives such a value, and so does an invisible
 * character pasted along. Node's own error repeats the header it can't send, and with it the key, so
 * every place that sends one asks this first (gustwork#408). A service account key is a file, and never sent.
 */
export function secretProblem(kind: ProviderKind, secret: string): string | undefined {
  // Space around it is fine: `fetch` leaves that out of a header.
  if (kind === "vertex" || !/[^\t\x20-\x7e\x80-\xff]/.test(secret.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, ""))) return undefined;
  return `${kind === "api" ? "API key" : CLOUD_KINDS[kind].secret} has a line break or another character in it that a request can't carry`;
}

/** Whether this provider can't work without a stored secret. */
export const providerNeedsSecret = (p: { kind: ProviderKind; settings: ProviderSettings }) => p.kind !== "api" && p.settings.auth === "key";

/** Whether this provider uses the worker's own cloud identity: not allowed where the worker is shared between organizations. */
export const usesWorkerIdentity = (p: { kind: ProviderKind; settings: ProviderSettings }) => p.kind !== "api" && p.settings.auth !== "key";
