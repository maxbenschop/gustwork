import { RepoUnreachable, retryingFetch, type RetryOptions } from "@gustwork/core";

/** Azure DevOps' own application id in Microsoft Entra: the audience of every token it accepts. */
export const AZURE_DEVOPS_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";

/**
 * How Gustwork signs in to Azure DevOps (docs/code-hosts.md):
 *
 * - `service-principal`: a Microsoft Entra app registration added to the organization, with a
 *   client secret. Gustwork asks Entra for a token that lasts about an hour.
 * - `managed-identity`: the identity of the Azure VM, container or App Service the worker runs
 *   on, added to the organization. Short-lived tokens again, and no secret to keep.
 * - `pat`: a personal access token, for Azure DevOps Server or when neither of the above is possible.
 */
export type AzureDevOpsAuth =
  | { kind: "pat"; token: string }
  | { kind: "service-principal"; tenantId: string; clientId: string; clientSecret: string; authority?: string }
  | { kind: "managed-identity"; clientId?: string; endpoint?: { url: string; header: string } };

export interface AzureDevOpsOptions {
  /** The server: https://dev.azure.com, or Azure DevOps Server's address (with its virtual directory, e.g. https://ado.acme.com/tfs). */
  web?: string;
  /** The organization (on Azure DevOps Server: the collection) the credential works in. */
  organization: string;
  auth: AzureDevOpsAuth;
  fetch?: typeof fetch;
  /** How rate limits, 5xx answers and dropped connections are retried. */
  retry?: RetryOptions;
  now?: () => number;
}

/** A failed Azure DevOps response, with its HTTP status. */
export class AzureDevOpsError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "AzureDevOpsError";
  }
}

/** The REST API version asked for first: Azure DevOps Services and Azure DevOps Server 2022.1 and newer. */
export const API_VERSION = "7.1";

/**
 * The versions Gustwork speaks, newest first. A server that refuses one is asked the next (#201):
 * 7.0 is Azure DevOps Server 2022, 6.0 is Azure DevOps Server 2020, the oldest release supported.
 */
export const API_VERSIONS = [API_VERSION, "7.0", "6.0"] as const;
export const MIN_SERVER = "Azure DevOps Server 2020";

/** Azure DevOps' 400 for an `api-version` newer than the server knows, which names the newest it does. */
const VERSION_OUT_OF_RANGE = /VssVersionOutOfRangeException|REST API version[^"]{0,80}out of range/i;

/**
 * Resources Gustwork asks for with a released version that 6.0 (Azure DevOps Server 2020) has
 * only as a preview: there a plain `6.0` is refused ("the resource is under preview"), so the
 * preview revision is sent. Pull request statuses were released in 7.0.
 */
const PREVIEW_AT_6: [RegExp, string][] = [[/\/pullrequests\/\d+\/statuses$/i, "preview.1"]];

/** `url` with its plain `api-version=7.1` replaced by what a server whose newest version is `version` takes. */
function atVersion(url: string, version: string): string {
  if (version === API_VERSION) return url;
  const path = url.split("?")[0]!;
  const preview = version === "6.0" ? PREVIEW_AT_6.find(([resource]) => resource.test(path))?.[1] : undefined;
  return url.replace(/([?&]api-version=)7\.1(?![\d.])(-preview)?/, (_all, key: string, suffix?: string) => `${key}${version}${suffix ?? (preview ? `-${preview}` : "")}`);
}

/** "org/project/repo" as its three parts. */
export function repoParts(repo: string): { org: string; project: string; name: string } {
  const [org = "", project = "", name = ""] = repo.split("/");
  return { org, project, name };
}

const enc = encodeURIComponent;

/** The REST path of a repository: `/org/project/_apis/git/repositories/name`. */
export const repoApi = (repo: string) => {
  const { org, project, name } = repoParts(repo);
  return `/${enc(org)}/${enc(project)}/_apis/git/repositories/${enc(name)}`;
};

/** The REST path of a project: `/org/project/_apis`. */
export const projectApi = (repo: string) => {
  const { org, project } = repoParts(repo);
  return `/${enc(org)}/${enc(project)}/_apis`;
};

/** Adds `api-version` to a path that may already have a query. */
export const versioned = (path: string, version = API_VERSION) => `${path}${path.includes("?") ? "&" : "?"}api-version=${version}`;

/** Who the credential signs in as. */
export interface AzureDevOpsIdentity {
  id: string;
  name: string;
}

/**
 * Azure DevOps' REST API with one credential. Every repository path is
 * "organization/project/repository"; the organization is part of each request's address.
 *
 * Azure DevOps answers 404 (TF401019, TF200016) for a repository or project the credential
 * can't see as well as for one that doesn't exist; both are `RepoUnreachable`.
 */
export class AzureDevOpsClient {
  readonly web: string;
  readonly organization: string;
  readonly authKind: AzureDevOpsAuth["kind"];
  private fetchImpl: typeof fetch;
  private auth: AzureDevOpsAuth;
  private now: () => number;
  private token?: { value: string; expires: number };
  private minting?: Promise<string>;
  private me?: Promise<AzureDevOpsIdentity>;
  private version: string = API_VERSION;

  constructor(opts: AzureDevOpsOptions) {
    this.web = (opts.web || "https://dev.azure.com").replace(/\/+$/, "");
    this.organization = opts.organization;
    // Rate limits, 5xx answers and dropped connections are retried with backoff (#175).
    this.fetchImpl = retryingFetch(opts.fetch ?? fetch, opts.retry);
    this.auth = opts.auth;
    this.authKind = opts.auth.kind;
    this.now = opts.now ?? Date.now;
  }

  /** True for Azure DevOps Services (dev.azure.com), false for Azure DevOps Server. */
  get cloud(): boolean {
    return /^https:\/\/dev\.azure\.com$/i.test(this.web);
  }

  /** The REST API version in use: 7.1, or the newest an older Azure DevOps Server answers. */
  get apiVersion(): string {
    return this.version;
  }

  /**
   * Where identities live: vssps.dev.azure.com/<org> on Azure DevOps Services, the collection
   * itself on Azure DevOps Server.
   */
  identityBase(org = this.organization): string {
    return this.cloud ? `https://vssps.dev.azure.com/${enc(org)}` : `${this.web}/${enc(org)}`;
  }

  /** The Authorization header: Basic with a personal access token, Bearer with an Entra token (minted and renewed here). */
  async authorization(): Promise<string> {
    if (this.auth.kind === "pat") return `Basic ${Buffer.from(`:${this.auth.token}`).toString("base64")}`;
    // Renewed five minutes before it runs out, so a long git push never starts with a dying token.
    if (this.token && this.token.expires - 5 * 60_000 > this.now()) return `Bearer ${this.token.value}`;
    if (!this.minting) {
      const p = this.mint().finally(() => this.minting === p && (this.minting = undefined));
      this.minting = p;
    }
    return `Bearer ${await this.minting}`;
  }

  private async mint(): Promise<string> {
    const a = this.auth;
    let res: Response;
    if (a.kind === "service-principal") {
      const form = new URLSearchParams({ grant_type: "client_credentials", client_id: a.clientId, client_secret: a.clientSecret, scope: `${AZURE_DEVOPS_RESOURCE}/.default` });
      const authority = (a.authority || "https://login.microsoftonline.com").replace(/\/+$/, "");
      res = await this.fetchImpl(`${authority}/${enc(a.tenantId)}/oauth2/v2.0/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: form.toString() });
    } else if (a.kind === "managed-identity") {
      // App Service and Container Apps give an endpoint and a header; VMs and AKS answer on the instance metadata address.
      const q = new URLSearchParams({ resource: AZURE_DEVOPS_RESOURCE, ...(a.clientId ? { client_id: a.clientId } : {}) });
      res = a.endpoint
        ? await this.fetchImpl(`${a.endpoint.url}?api-version=2019-08-01&${q}`, { headers: { "x-identity-header": a.endpoint.header, accept: "application/json" } })
        : await this.fetchImpl(`http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&${q}`, { headers: { metadata: "true", accept: "application/json" } });
    } else {
      throw new Error("a personal access token needs no minting");
    }
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number | string; expires_on?: number | string; error_description?: string; error?: string };
    if (!res.ok || !body.access_token) {
      const why = (body.error_description || body.error || `HTTP ${res.status}`).split("\n")[0]!.slice(0, 300);
      throw new AzureDevOpsError(401, `Microsoft Entra refused to sign Gustwork in to Azure DevOps (${a.kind === "service-principal" ? "service principal" : "managed identity"}): ${why}`);
    }
    const expiresOn = Number(body.expires_on);
    const expires = Number.isFinite(expiresOn) && expiresOn > 1e9 ? expiresOn * 1000 : this.now() + Number(body.expires_in ?? 3600) * 1000;
    this.token = { value: body.access_token, expires };
    return body.access_token;
  }

  /** Who the credential is. Gustwork posts as this identity, and never counts what it posted as a person's review. */
  identity(): Promise<AzureDevOpsIdentity> {
    if (!this.me) {
      const p = (this.json("", "GET", `/${enc(this.organization)}/_apis/connectionData`) as Promise<{ authenticatedUser?: { id?: string; providerDisplayName?: string } }>).then((d) => {
        if (!d.authenticatedUser?.id) throw new AzureDevOpsError(401, "Azure DevOps didn't say who Gustwork is signed in as");
        return { id: d.authenticatedUser.id.toLowerCase(), name: d.authenticatedUser.providerDisplayName ?? "" };
      });
      p.catch(() => this.me === p && (this.me = undefined));
      this.me = p;
    }
    return this.me;
  }

  /**
   * One request. `path` is relative to the server, or an absolute address on it or on its
   * identity service: the credential is never sent anywhere else.
   */
  async request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const url = path.startsWith("http") ? path : `${this.web}${path}`;
    if (!url.startsWith(`${this.web}/`) && !url.startsWith(`${this.identityBase()}/`) && !(this.cloud && url.startsWith("https://vssps.dev.azure.com/"))) {
      throw new Error(`refusing to send Azure DevOps credentials to ${new URL(url).origin}`);
    }
    const json = body !== undefined && typeof body !== "string";
    const init = {
      method,
      headers: {
        accept: "application/json",
        authorization: await this.authorization(),
        // Without this, a bad credential gets a 302 to a sign-in page instead of a 401.
        "x-tfs-fedauthredirect": "Suppress",
        ...(json ? { "content-type": method === "PATCH" && Array.isArray(body) ? "application/json-patch+json" : "application/json" } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : json ? JSON.stringify(body) : (body as string),
      redirect: "manual" as const,
    };
    // Callers write 7.1; an older Azure DevOps Server is asked the newest version it said it knows.
    for (;;) {
      const sent = this.version;
      const res = await this.fetchImpl(atVersion(url, sent), init);
      if (res.status !== 400 || !/[?&]api-version=7\.1(?![\d.])/.test(url)) return res;
      const text = await res
        .clone()
        .text()
        .catch(() => "");
      if (!VERSION_OUT_OF_RANGE.test(text)) return res;
      // "The latest REST API version this server supports is 6.0." Without it, the next one down.
      const newest = Number(/supports is (\d+\.\d+)/.exec(text)?.[1] ?? Number.NaN);
      // Out of range for another reason (a preview revision this release lacks): the version itself is fine.
      if (newest >= Number(sent)) return res;
      const next = API_VERSIONS.find((v) => Number(v) < Number(sent) && (Number.isNaN(newest) || Number(v) <= newest));
      if (!next) {
        throw new AzureDevOpsError(400, `This Azure DevOps Server is too old for Gustwork: it answers REST API ${Number.isNaN(newest) ? `versions below ${API_VERSIONS.at(-1)}` : `${newest.toFixed(1)} at most`}, and Gustwork needs ${API_VERSIONS.at(-1)} (${MIN_SERVER}) or newer.`);
      }
      if (Number(next) < Number(this.version)) this.version = next;
    }
  }

  /** A REST call that must succeed and answer JSON. `repo` names the repository the call is about, for the error. */
  async json(repo: string, method: string, path: string, body?: unknown): Promise<unknown> {
    const p = path.includes("api-version=") || path.includes("/_apis/connectionData") ? path : versioned(path);
    const res = await this.request(method, p, body);
    if (!res.ok || res.status === 203) throw await failure(repo, res, `Azure DevOps ${method} ${path.split("?")[0]}`);
    if (res.status === 204) return null;
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      // A sign-in page instead of JSON: the credential wasn't accepted.
      throw new AzureDevOpsError(401, `Azure DevOps ${method} ${path.split("?")[0]} answered a web page instead of JSON: the credential wasn't accepted.`);
    }
  }

  /** The `value` list of a listing, following `x-ms-continuationtoken` for at most `maxPages` pages. */
  async list<T>(repo: string, path: string, maxPages = 10): Promise<T[]> {
    const out: T[] = [];
    let token: string | null = null;
    for (let page = 0; page < maxPages; page++) {
      const p = versioned(token ? `${path}${path.includes("?") ? "&" : "?"}continuationToken=${enc(token)}` : path);
      const res = await this.request("GET", p);
      if (!res.ok || res.status === 203) throw await failure(repo, res, `Azure DevOps GET ${path.split("?")[0]}`);
      out.push(...(((await res.json()) as { value?: T[] }).value ?? []));
      token = res.headers.get("x-ms-continuationtoken");
      if (!token) break;
    }
    return out;
  }
}

/** Azure DevOps' answer for a repository or project the credential can't see, or that doesn't exist. */
const UNREACHABLE = /TF401019|TF200016|TF401027|TF400813|VS800075/;

export async function failure(repo: string, res: Response, what: string): Promise<Error> {
  const text = (await res.text().catch(() => "")).slice(0, 800);
  let message = text;
  try {
    message = (JSON.parse(text) as { message?: string }).message ?? text;
  } catch {
    // not JSON
  }
  if (repo && (res.status === 404 || res.status === 403) && UNREACHABLE.test(message)) {
    return new RepoUnreachable(repo, `${what} failed: ${res.status}. Gustwork's Azure DevOps identity can't reach ${repo}: the repository or project is gone, or the identity isn't a member of it.`);
  }
  if (res.status === 401 || res.status === 203 || (res.status >= 300 && res.status < 400)) {
    return new AzureDevOpsError(401, `${what} failed: Azure DevOps didn't accept the credential (${res.status}). It may have expired or been revoked: replace it under Admin → Setup.`);
  }
  return new AzureDevOpsError(res.status, `${what} failed: ${res.status} ${message.slice(0, 500)}`);
}
