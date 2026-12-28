/**
 * AWS over its HTTP API: credentials from where a server normally has them, and Signature
 * Version 4. No SDK, so the web app's bundle and the worker stay small.
 *
 * Credentials, first that applies:
 * 1. AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY (+ AWS_SESSION_TOKEN)
 * 2. AWS_WEB_IDENTITY_TOKEN_FILE + AWS_ROLE_ARN (EKS IAM roles for service accounts)
 * 3. AWS_CONTAINER_CREDENTIALS_FULL_URI or _RELATIVE_URI (ECS tasks, EKS Pod Identity)
 * 4. The EC2 instance metadata service (IMDSv2)
 */
import { createHash, createHmac } from "node:crypto";
import { type Deps, request, SecretStoreError, str } from "./http";

interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** Epoch milliseconds; undefined for static keys. */
  expires?: number;
}

/** Refresh this long before they expire. */
const EARLY_MS = 5 * 60_000;

const cached = new WeakMap<Deps, Credentials>();

export function awsRegion(deps: Deps, hint?: string): string {
  const region = hint || deps.env.AWS_REGION || deps.env.AWS_DEFAULT_REGION;
  if (!region) throw new SecretStoreError("No AWS region: set AWS_REGION, or use a full ARN.");
  return region;
}

function fromJson(j: unknown, token: "Token" | "SessionToken"): Credentials {
  const o = (j ?? {}) as Record<string, unknown>;
  const exp = o.Expiration;
  return {
    accessKeyId: str(o.AccessKeyId, "AccessKeyId"),
    secretAccessKey: str(o.SecretAccessKey, "SecretAccessKey"),
    sessionToken: str(o[token], token),
    // STS answers JSON with epoch seconds; the metadata services with an ISO date.
    expires: typeof exp === "number" ? exp * 1000 : typeof exp === "string" ? Date.parse(exp) : undefined,
  };
}

async function load(deps: Deps): Promise<Credentials> {
  const env = deps.env;
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
    return { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, sessionToken: env.AWS_SESSION_TOKEN || undefined };
  }
  if (env.AWS_WEB_IDENTITY_TOKEN_FILE && env.AWS_ROLE_ARN) {
    const token = (await deps.readFile(env.AWS_WEB_IDENTITY_TOKEN_FILE)).trim();
    const q = new URLSearchParams({
      Action: "AssumeRoleWithWebIdentity",
      Version: "2011-06-15",
      RoleArn: env.AWS_ROLE_ARN,
      RoleSessionName: env.AWS_ROLE_SESSION_NAME || "gustwork",
      WebIdentityToken: token,
    });
    const j = (await request(deps, "AWS STS", `https://sts.${awsRegion(deps)}.amazonaws.com/?${q}`, { headers: { accept: "application/json" } })) as {
      AssumeRoleWithWebIdentityResponse?: { AssumeRoleWithWebIdentityResult?: { Credentials?: unknown } };
    };
    return fromJson(j?.AssumeRoleWithWebIdentityResponse?.AssumeRoleWithWebIdentityResult?.Credentials, "SessionToken");
  }
  const container = env.AWS_CONTAINER_CREDENTIALS_FULL_URI || (env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ? `http://169.254.170.2${env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}` : "");
  if (container) {
    const auth = env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE ? (await deps.readFile(env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE)).trim() : env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
    return fromJson(await request(deps, "The AWS container credentials endpoint", container, { headers: auth ? { authorization: auth } : {}, metadata: true }), "Token");
  }
  const imds = "http://169.254.169.254/latest";
  const what = "The EC2 metadata service (no AWS credentials were found in the environment)";
  const session = String(await request(deps, what, `${imds}/api/token`, { method: "PUT", headers: { "x-aws-ec2-metadata-token-ttl-seconds": "300" }, metadata: true }));
  const headers = { "x-aws-ec2-metadata-token": session };
  const role = String(await request(deps, what, `${imds}/meta-data/iam/security-credentials/`, { headers, metadata: true })).split("\n")[0]!.trim();
  if (!role) throw new SecretStoreError("This EC2 instance has no IAM role.");
  return fromJson(await request(deps, what, `${imds}/meta-data/iam/security-credentials/${role}`, { headers, metadata: true }), "Token");
}

async function credentials(deps: Deps): Promise<Credentials> {
  const hit = cached.get(deps);
  if (hit && (hit.expires === undefined || hit.expires - EARLY_MS > deps.now())) return hit;
  const fresh = await load(deps);
  cached.set(deps, fresh);
  return fresh;
}

const sha256 = (data: string) => createHash("sha256").update(data, "utf8").digest("hex");
const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data, "utf8").digest();

/** The Signature Version 4 signing key for a day, region and service. Exported for its test. */
export const signingKey = (secretAccessKey: string, date: string, region: string, service: string): Buffer =>
  hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, date), region), service), "aws4_request");

/** Signature Version 4 headers for a JSON POST to the service's root. Exported for its test. */
export function signV4(opts: { service: string; region: string; host: string; target: string; body: string; credentials: Credentials; now: number }): Record<string, string> {
  const amzDate = new Date(opts.now).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const date = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    "content-type": "application/x-amz-json-1.1",
    host: opts.host,
    "x-amz-date": amzDate,
    "x-amz-target": opts.target,
  };
  if (opts.credentials.sessionToken) headers["x-amz-security-token"] = opts.credentials.sessionToken;
  const names = Object.keys(headers).sort();
  const canonical = ["POST", "/", "", ...names.map((n) => `${n}:${headers[n]}`), "", names.join(";"), sha256(opts.body)].join("\n");
  const scope = `${date}/${opts.region}/${opts.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const key = signingKey(opts.credentials.secretAccessKey, date, opts.region, opts.service);
  const signature = createHmac("sha256", key).update(toSign, "utf8").digest("hex");
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${opts.credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
  delete headers.host; // fetch sets it
  return headers;
}

/** One call to an AWS JSON 1.1 service (KMS: "TrentService.Encrypt"; Secrets Manager: "secretsmanager.GetSecretValue"). */
export async function awsJson(deps: Deps, opts: { service: "kms" | "secretsmanager"; region: string; target: string; what: string }, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const host = `${opts.service}.${opts.region}.amazonaws.com`;
  const body = JSON.stringify(payload);
  const headers = signV4({ ...opts, host, body, credentials: await credentials(deps), now: deps.now() });
  return ((await request(deps, opts.what, `https://${host}/`, { method: "POST", headers, body })) ?? {}) as Record<string, unknown>;
}

/** The region in an ARN (arn:aws:kms:eu-west-1:…), if it is one. */
export const arnRegion = (id: string): string | undefined => /^arn:[^:]+:[^:]+:([a-z0-9-]+):/.exec(id)?.[1];
