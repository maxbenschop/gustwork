import { createHash, createSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ProviderSettings } from "@gustwork/core";
import type { AwsCredentials } from "./aws";

export interface CredentialOptions {
  /**
   * Used for token and metadata requests. Never a fetch that refuses private
   * addresses: the cloud metadata services live on link-local ones.
   */
  fetch?: typeof fetch;
  now?: () => number;
  env?: Record<string, string | undefined>;
  readFile?: (path: string) => Promise<string>;
  /**
   * Whether providers may use the identity of the process itself (an IAM role,
   * Workload Identity, a managed identity). Off where one worker serves several
   * organizations: there it would be the operator's cloud account.
   */
  allowEnvironment?: boolean;
}

/** What `CloudCredentials` needs to know about a provider. */
export interface CredentialSource {
  providerId: string;
  settings?: ProviderSettings;
  /** The stored secret, when `settings.auth` is "key". */
  apiKey: string;
}

interface Cached<T> {
  value: T;
  /** When to fetch again: some time before the credential itself expires. */
  until: number;
}

const TIMEOUT_MS = 5000;
const METADATA_TIMEOUT_MS = 2000;
const MINUTE = 60_000;
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const AZURE_SCOPE = "https://cognitiveservices.azure.com/.default";

/** A credential could not be obtained. The message says where it was looked for; it never contains a secret. */
export class CredentialError extends Error {
  override name = "CredentialError";
}

/**
 * Credentials for the cloud providers, kept in the worker and refreshed before
 * they expire: AWS keys for SigV4, and bearer tokens for Google Cloud and
 * Microsoft Entra ID. With `auth: "environment"` they come from the process's
 * own identity, in the order each cloud's SDK looks for them; with
 * `auth: "key"` from the secret stored with the provider.
 *
 * Written against the documented HTTP flows instead of the three SDKs, so the
 * gateway has no dependencies and every request it makes can be seen in a test.
 */
export class CloudCredentials {
  private cache = new Map<string, Promise<Cached<unknown>>>();
  private fetch: typeof fetch;
  private now: () => number;
  private env: Record<string, string | undefined>;
  private read: (path: string) => Promise<string>;

  constructor(private opts: CredentialOptions = {}) {
    this.fetch = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
    this.env = opts.env ?? process.env;
    this.read = opts.readFile ?? ((path) => readFile(path, "utf8"));
  }

  async aws(source: CredentialSource): Promise<AwsCredentials> {
    const s = source.settings ?? {};
    if (s.auth === "key") {
      if (!s.accessKeyId || !source.apiKey) throw new CredentialError("this provider has no AWS access key stored");
      return { accessKeyId: s.accessKeyId, secretAccessKey: source.apiKey };
    }
    this.environmentAllowed("AWS");
    return this.cached("aws", () => this.awsFromEnvironment(s.region));
  }

  /** A Google Cloud access token. */
  async google(source: CredentialSource): Promise<string> {
    if (source.settings?.auth === "key") {
      if (!source.apiKey) throw new CredentialError("this provider has no service account key stored");
      return this.cached(`google:${source.providerId}:${digest(source.apiKey)}`, () => this.googleFromKey(source.apiKey));
    }
    this.environmentAllowed("Google Cloud");
    return this.cached("google", () => this.googleFromEnvironment());
  }

  /** A Microsoft Entra ID token for Azure OpenAI. Only for providers that use the worker's identity; keyed ones send `api-key`. */
  async azure(_source: CredentialSource): Promise<string> {
    this.environmentAllowed("Azure");
    return this.cached("azure", () => this.azureFromEnvironment());
  }

  private environmentAllowed(cloud: string) {
    if (this.opts.allowEnvironment === false) throw new CredentialError(`this install does not let providers use the worker's own ${cloud} identity; store credentials with the provider instead`);
  }

  /** One fetch at a time per key; a failure is not remembered. */
  private async cached<T>(key: string, load: () => Promise<Cached<T>>): Promise<T> {
    const hit = this.cache.get(key) as Promise<Cached<T>> | undefined;
    if (hit) {
      const c = await hit.catch(() => undefined);
      if (c && c.until > this.now()) return c.value;
      if (this.cache.get(key) === hit) this.cache.delete(key);
    }
    const again = this.cache.get(key) as Promise<Cached<T>> | undefined;
    if (again) return (await again).value;
    const p = load();
    this.cache.set(key, p);
    try {
      return (await p).value;
    } catch (err) {
      if (this.cache.get(key) === p) this.cache.delete(key);
      throw err;
    }
  }

  /** Refresh five minutes early, or halfway for credentials that live shorter than ten. */
  private keep<T>(value: T, expiresAt: number | undefined): Cached<T> {
    const now = this.now();
    if (expiresAt === undefined || !Number.isFinite(expiresAt)) return { value, until: now + 10 * MINUTE };
    const life = expiresAt - now;
    return { value, until: now + Math.max(0, life > 10 * MINUTE ? life - 5 * MINUTE : life / 2) };
  }

  private async request(what: string, url: string, init: RequestInit = {}, timeout = TIMEOUT_MS): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetch(url, { ...init, signal: AbortSignal.timeout(timeout), redirect: "error" });
    } catch (err) {
      throw new CredentialError(`${what}: could not reach ${new URL(url).host} (${err instanceof Error ? err.message : String(err)})`);
    }
    if (!res.ok) throw new CredentialError(`${what}: ${new URL(url).host} answered ${res.status}${await errorDetail(res)}`);
    return res;
  }

  // ── AWS ────────────────────────────────────────────────────────────────────

  private async awsFromEnvironment(region: string | undefined): Promise<Cached<AwsCredentials>> {
    const env = this.env;
    if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
      return this.keep({ accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, sessionToken: env.AWS_SESSION_TOKEN || undefined }, this.now() + MINUTE);
    }
    // IAM roles for service accounts (EKS), and any other OIDC federation.
    if (env.AWS_WEB_IDENTITY_TOKEN_FILE && env.AWS_ROLE_ARN) {
      const token = (await this.read(env.AWS_WEB_IDENTITY_TOKEN_FILE).catch(() => "")).trim();
      if (!token) throw new CredentialError(`AWS web identity: could not read ${env.AWS_WEB_IDENTITY_TOKEN_FILE}`);
      const stsRegion = env.AWS_REGION || env.AWS_DEFAULT_REGION || region || "us-east-1";
      const host = `sts.${stsRegion}.${stsRegion.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com"}`;
      const body = new URLSearchParams({ Action: "AssumeRoleWithWebIdentity", Version: "2011-06-15", RoleArn: env.AWS_ROLE_ARN, RoleSessionName: env.AWS_ROLE_SESSION_NAME || "gustwork", WebIdentityToken: token });
      const res = await this.request("AWS web identity", `https://${host}/`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString() });
      const xml = await res.text();
      const tag = (name: string) => new RegExp(`<${name}>([^<]+)</${name}>`).exec(xml)?.[1];
      return this.awsKeys("AWS web identity", { AccessKeyId: tag("AccessKeyId"), SecretAccessKey: tag("SecretAccessKey"), Token: tag("SessionToken"), Expiration: tag("Expiration") });
    }
    // ECS task roles and EKS Pod Identity.
    const relative = env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
    const full = env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
    if (relative || full) {
      const file = env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE;
      const authorization = file ? (await this.read(file).catch(() => "")).trim() : env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
      const res = await this.request("AWS container credentials", relative ? `http://169.254.170.2${relative}` : full!, { headers: authorization ? { authorization } : {} });
      return this.awsKeys("AWS container credentials", await json(res));
    }
    // The instance's role (EC2, and EKS nodes without a role per pod).
    if (env.AWS_EC2_METADATA_DISABLED !== "true") {
      const base = (env.AWS_EC2_METADATA_SERVICE_ENDPOINT || "http://169.254.169.254").replace(/\/+$/, "");
      try {
        const token = await (await this.request("AWS instance role", `${base}/latest/api/token`, { method: "PUT", headers: { "x-aws-ec2-metadata-token-ttl-seconds": "21600" } }, METADATA_TIMEOUT_MS)).text();
        const headers = { "x-aws-ec2-metadata-token": token };
        const role = (await (await this.request("AWS instance role", `${base}/latest/meta-data/iam/security-credentials/`, { headers }, METADATA_TIMEOUT_MS)).text()).trim().split("\n")[0];
        if (role) return this.awsKeys("AWS instance role", await json(await this.request("AWS instance role", `${base}/latest/meta-data/iam/security-credentials/${encodeURIComponent(role)}`, { headers }, METADATA_TIMEOUT_MS)));
      } catch (err) {
        throw new CredentialError(`no AWS credentials in the worker's environment. Looked for AWS_ACCESS_KEY_ID, a web identity token (IRSA), container credentials (ECS, EKS Pod Identity) and an instance role; the last said: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    throw new CredentialError("no AWS credentials in the worker's environment. Looked for AWS_ACCESS_KEY_ID, a web identity token (IRSA), container credentials (ECS, EKS Pod Identity) and an instance role");
  }

  private awsKeys(what: string, r: Record<string, unknown>): Cached<AwsCredentials> {
    const { AccessKeyId, SecretAccessKey, Token, Expiration } = r as Record<string, string | undefined>;
    if (!AccessKeyId || !SecretAccessKey) throw new CredentialError(`${what}: the answer had no credentials in it`);
    return this.keep({ accessKeyId: AccessKeyId, secretAccessKey: SecretAccessKey, sessionToken: Token || undefined }, Expiration ? Date.parse(Expiration) : undefined);
  }

  // ── Google Cloud ───────────────────────────────────────────────────────────

  private async googleFromEnvironment(): Promise<Cached<string>> {
    const file = this.env.GOOGLE_APPLICATION_CREDENTIALS;
    if (file) {
      const text = await this.read(file).catch(() => "");
      if (!text) throw new CredentialError(`Google Cloud: could not read GOOGLE_APPLICATION_CREDENTIALS (${file})`);
      return this.googleFromKey(text);
    }
    // GKE Workload Identity, and the service account of a Compute Engine VM or Cloud Run service.
    const host = this.env.GCE_METADATA_HOST || "metadata.google.internal";
    let res: Response;
    try {
      res = await this.request("Google Cloud metadata server", `http://${host}/computeMetadata/v1/instance/service-accounts/default/token`, { headers: { "metadata-flavor": "Google" } }, METADATA_TIMEOUT_MS);
    } catch (err) {
      throw new CredentialError(`no Google Cloud credentials in the worker's environment. Looked for GOOGLE_APPLICATION_CREDENTIALS and the metadata server (Workload Identity); it said: ${err instanceof Error ? err.message : String(err)}`);
    }
    return this.bearer("Google Cloud metadata server", await json(res));
  }

  /** A service account key (the JSON file) exchanged for an access token with a signed JWT. */
  private async googleFromKey(keyJson: string): Promise<Cached<string>> {
    let key: { type?: string; client_email?: string; private_key?: string; private_key_id?: string };
    try {
      key = JSON.parse(keyJson);
    } catch {
      throw new CredentialError("the service account key is not JSON: paste the whole key file");
    }
    if (key.type !== "service_account" || !key.client_email || !key.private_key) {
      throw new CredentialError(`only service account keys are supported${key.type ? `, and this is a "${key.type}" credential` : ""}`);
    }
    const iat = Math.floor(this.now() / 1000);
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    // The audience is fixed: the key file's own `token_uri` is not trusted to say where the assertion goes.
    const unsigned = `${b64({ alg: "RS256", typ: "JWT", ...(key.private_key_id ? { kid: key.private_key_id } : {}) })}.${b64({ iss: key.client_email, scope: GOOGLE_SCOPE, aud: GOOGLE_TOKEN_URL, iat, exp: iat + 3600 })}`;
    let signature: string;
    try {
      signature = createSign("RSA-SHA256").update(unsigned).sign(key.private_key, "base64url");
    } catch {
      throw new CredentialError("the service account key's private key could not be read");
    }
    const body = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${signature}` });
    const res = await this.request("Google Cloud service account", GOOGLE_TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString() });
    return this.bearer("Google Cloud service account", await json(res));
  }

  // ── Microsoft Entra ID ─────────────────────────────────────────────────────

  private async azureFromEnvironment(): Promise<Cached<string>> {
    const env = this.env;
    const authority = (env.AZURE_AUTHORITY_HOST || "https://login.microsoftonline.com").replace(/\/+$/, "");
    const tokenUrl = `${authority}/${encodeURIComponent(env.AZURE_TENANT_ID ?? "")}/oauth2/v2.0/token`;
    const form = (fields: Record<string, string>) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: env.AZURE_CLIENT_ID!, scope: AZURE_SCOPE, grant_type: "client_credentials", ...fields }).toString() });
    // Workload identity (AKS): the pod's service account token is exchanged for an Entra ID token.
    if (env.AZURE_FEDERATED_TOKEN_FILE && env.AZURE_CLIENT_ID && env.AZURE_TENANT_ID) {
      const assertion = (await this.read(env.AZURE_FEDERATED_TOKEN_FILE).catch(() => "")).trim();
      if (!assertion) throw new CredentialError(`Azure workload identity: could not read ${env.AZURE_FEDERATED_TOKEN_FILE}`);
      const res = await this.request("Azure workload identity", tokenUrl, form({ client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: assertion }));
      return this.bearer("Azure workload identity", await json(res));
    }
    if (env.AZURE_CLIENT_SECRET && env.AZURE_CLIENT_ID && env.AZURE_TENANT_ID) {
      return this.bearer("Azure service principal", await json(await this.request("Azure service principal", tokenUrl, form({ client_secret: env.AZURE_CLIENT_SECRET }))));
    }
    // A managed identity (VM, VM scale set, AKS node).
    const query = new URLSearchParams({ "api-version": "2018-02-01", resource: AZURE_SCOPE.replace(/\.default$/, ""), ...(env.AZURE_CLIENT_ID ? { client_id: env.AZURE_CLIENT_ID } : {}) });
    let res: Response;
    try {
      res = await this.request("Azure managed identity", `http://169.254.169.254/metadata/identity/oauth2/token?${query}`, { headers: { metadata: "true" } }, METADATA_TIMEOUT_MS);
    } catch (err) {
      throw new CredentialError(`no Azure credentials in the worker's environment. Looked for workload identity (AZURE_FEDERATED_TOKEN_FILE), a service principal (AZURE_CLIENT_SECRET) and a managed identity; it said: ${err instanceof Error ? err.message : String(err)}`);
    }
    return this.bearer("Azure managed identity", await json(res));
  }

  private bearer(what: string, r: Record<string, unknown>): Cached<string> {
    if (typeof r.access_token !== "string" || !r.access_token) throw new CredentialError(`${what}: the answer had no access token in it`);
    const seconds = Number(r.expires_in);
    return this.keep(r.access_token, Number.isFinite(seconds) && seconds > 0 ? this.now() + seconds * 1000 : undefined);
  }
}

const digest = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

async function json(res: Response): Promise<Record<string, unknown>> {
  const v: unknown = await res.json().catch(() => null);
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

/** The provider's own words for a refused token request: an error code and description, never the request. */
async function errorDetail(res: Response): Promise<string> {
  const text = (await res.text().catch(() => "")).slice(0, 2000);
  let said: string | undefined;
  try {
    const j = JSON.parse(text) as { error?: unknown; error_description?: unknown; message?: unknown };
    said = [j.error, j.error_description ?? j.message].filter((x): x is string => typeof x === "string").join(": ");
  } catch {
    said = /<Message>([^<]+)<\/Message>/.exec(text)?.[1];
  }
  return said ? `: ${said.slice(0, 300)}` : "";
}
