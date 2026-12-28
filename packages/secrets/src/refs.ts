/**
 * References to secrets kept in an external store, used in place of a stored value:
 *
 *   vault://<path as in Vault's HTTP API>#<field>      vault://secret/data/gustwork/anthropic#api_key
 *   aws-sm://<secret name or ARN>[#<JSON field>]       aws-sm://gustwork/anthropic#api_key
 *   gcp-sm://projects/<p>/secrets/<name>[/versions/<v>][#<JSON field>]
 *
 * A reference is read with the server's own identity, so whoever may type one can read whatever
 * that identity can. The operator therefore lists the prefixes references may start with; with
 * none listed, references are off.
 */
import { arnRegion, awsJson, awsRegion } from "./aws";
import { gcpJson } from "./gcp";
import { type Deps, request, SecretStoreError, str } from "./http";

export const REF_SCHEMES = ["vault", "aws-sm", "gcp-sm"] as const;
export type RefScheme = (typeof REF_SCHEMES)[number];

export interface SecretRef {
  scheme: RefScheme;
  /** What comes after `scheme://`, without the field. */
  path: string;
  field?: string;
}

const SHAPE = /^(vault|aws-sm|gcp-sm):\/\/(.*)$/s;

/** Whether a value is a reference rather than a secret. No real key or token starts with one of these schemes. */
export const isSecretRef = (value: string): boolean => SHAPE.test(value.trim());

/** Parses a reference. Throws a SecretStoreError that says what is wrong with it. */
export function parseSecretRef(value: string): SecretRef {
  const m = SHAPE.exec(value.trim());
  if (!m) throw new SecretStoreError("A secret reference starts with vault://, aws-sm:// or gcp-sm://.");
  const scheme = m[1] as RefScheme;
  const hash = m[2]!.indexOf("#");
  const path = hash < 0 ? m[2]! : m[2]!.slice(0, hash);
  const field = hash < 0 ? undefined : m[2]!.slice(hash + 1);
  // Nothing that could step outside an allowed prefix or change the request.
  if (!path || !/^[A-Za-z0-9_\-./:@+=]+$/.test(path) || path.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new SecretStoreError(`"${scheme}://${path}" is not a usable path: letters, digits and _ - . / : @ + = only, without empty or ".." parts.`);
  }
  if (field !== undefined && !/^[A-Za-z0-9_\-.]+$/.test(field)) throw new SecretStoreError("The field after # may hold letters, digits, _ - and . only.");
  if (scheme === "vault" && !field) throw new SecretStoreError("A Vault reference names a field: vault://<path>#<field>.");
  if (scheme === "gcp-sm" && !/^projects\/[^/]+\/secrets\/[^/]+(\/versions\/[^/]+)?$/.test(path)) {
    throw new SecretStoreError("A Google Secret Manager reference is gcp-sm://projects/<project>/secrets/<name>, optionally with /versions/<version>.");
  }
  return { scheme, path, field };
}

export const formatSecretRef = (ref: SecretRef) => `${ref.scheme}://${ref.path}${ref.field ? `#${ref.field}` : ""}`;

/** The prefixes references may start with, from a comma- or space-separated setting. */
export function allowedPrefixes(setting: string | undefined): string[] {
  return (setting ?? "")
    .split(/[\s,]+/)
    .map((p) => p.trim())
    .filter((p) => SHAPE.test(p));
}

/** Null when the reference is well-formed and under an allowed prefix; otherwise why not. */
export function secretRefProblem(value: string, allowed: readonly string[]): string | null {
  let ref: SecretRef;
  try {
    ref = parseSecretRef(value);
  } catch (e) {
    return (e as Error).message;
  }
  if (!allowed.length) return "References to an external secret store are not switched on for this install (GUSTWORK_EXTERNAL_SECRETS).";
  const whole = `${ref.scheme}://${ref.path}`;
  // A prefix ends at a "/": vault://secret/data/gustwork does not also allow …/gustwork-other.
  if (!allowed.some((p) => whole === p || whole.startsWith(p.endsWith("/") ? p : `${p}/`))) return `References must start with ${allowed.length === 1 ? allowed[0] : `one of ${allowed.join(", ")}`}.`;
  return null;
}

function pick(what: string, value: string, field: string | undefined): string {
  if (!field) return value;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new SecretStoreError(`${what} is not JSON, so it has no field "${field}".`);
  }
  const v = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>)[field] : undefined;
  if (typeof v !== "string" || !v) throw new SecretStoreError(`${what} has no field "${field}".`);
  return v;
}

async function readVault(deps: Deps, ref: SecretRef): Promise<string> {
  const addr = deps.env.VAULT_ADDR?.replace(/\/+$/, "");
  if (!addr) throw new SecretStoreError("VAULT_ADDR is not set.");
  const token = deps.env.VAULT_TOKEN_FILE ? (await deps.readFile(deps.env.VAULT_TOKEN_FILE)).trim() : deps.env.VAULT_TOKEN;
  if (!token) throw new SecretStoreError("VAULT_TOKEN (or VAULT_TOKEN_FILE) is not set.");
  const headers: Record<string, string> = { "x-vault-token": token };
  if (deps.env.VAULT_NAMESPACE) headers["x-vault-namespace"] = deps.env.VAULT_NAMESPACE;
  const res = (await request(deps, "Vault", `${addr}/v1/${ref.path}`, { headers })) as { data?: Record<string, unknown> } | null;
  // KV version 2 nests the values one level down, next to their metadata.
  const outer = res?.data ?? {};
  const data = outer.data && typeof outer.data === "object" && "metadata" in outer ? (outer.data as Record<string, unknown>) : outer;
  const v = data[ref.field!];
  if (typeof v !== "string" || !v) throw new SecretStoreError(`The Vault secret ${ref.path} has no field "${ref.field}".`);
  return v;
}

async function readAws(deps: Deps, ref: SecretRef): Promise<string> {
  const res = await awsJson(deps, { service: "secretsmanager", region: awsRegion(deps, arnRegion(ref.path)), target: "secretsmanager.GetSecretValue", what: "AWS Secrets Manager" }, { SecretId: ref.path });
  if (typeof res.SecretString !== "string") throw new SecretStoreError(`The AWS secret ${ref.path} is binary; Gustwork reads text secrets.`);
  return pick(`The AWS secret ${ref.path}`, res.SecretString, ref.field);
}

async function readGcp(deps: Deps, ref: SecretRef): Promise<string> {
  const name = ref.path.includes("/versions/") ? ref.path : `${ref.path}/versions/latest`;
  const res = await gcpJson(deps, "Google Secret Manager", `https://secretmanager.googleapis.com/v1/${name}:access`);
  const data = str((res.payload as { data?: unknown } | undefined)?.data, "payload.data");
  return pick(`The Google secret ${ref.path}`, Buffer.from(data, "base64").toString("utf8"), ref.field);
}

export interface SecretResolver {
  /** The secret a reference names, read from its store or from the brief cache. */
  resolve(reference: string): Promise<string>;
  /** Forgets cached values (after a secret was changed in its store and must be picked up now). */
  clear(): void;
}

export interface ResolverOptions {
  /** Prefixes references may start with (`allowedPrefixes`). Empty: every reference is refused. */
  allowed: readonly string[];
  /** How long a read value is reused. Default one minute. */
  ttlMs?: number;
  /** How long the last good value stands in while the store can't be reached or fails on its side (never after it refused). Default ten minutes. */
  staleMs?: number;
}

export function secretResolver(deps: Deps, opts: ResolverOptions): SecretResolver {
  const ttl = opts.ttlMs ?? 60_000;
  const stale = opts.staleMs ?? 10 * 60_000;
  const cache = new Map<string, { value: string; at: number }>();
  const pending = new Map<string, Promise<string>>();
  const read = (ref: SecretRef) => (ref.scheme === "vault" ? readVault(deps, ref) : ref.scheme === "aws-sm" ? readAws(deps, ref) : readGcp(deps, ref));
  return {
    async resolve(reference) {
      const problem = secretRefProblem(reference, opts.allowed);
      if (problem) throw new SecretStoreError(problem);
      const ref = parseSecretRef(reference);
      const key = formatSecretRef(ref);
      const hit = cache.get(key);
      if (hit && deps.now() - hit.at < ttl) return hit.value;
      // One read per reference at a time, however many runs ask for it.
      let p = pending.get(key);
      if (!p) {
        p = read(ref)
          .then((value) => {
            cache.set(key, { value, at: deps.now() });
            return value;
          })
          .finally(() => pending.delete(key));
        pending.set(key, p);
      }
      try {
        return await p;
      } catch (e) {
        // A store that is briefly down must not fail the runs that depend on it. An answer that
        // stands (denied, deleted, no such field) is not that: the last value goes with it.
        const transient = e instanceof SecretStoreError && e.transient;
        if (transient && hit && deps.now() - hit.at < ttl + stale) return hit.value;
        if (!transient) cache.delete(key);
        throw new SecretStoreError(`Could not read ${key}: ${(e as Error).message}`, { transient });
      }
    },
    clear: () => cache.clear(),
  };
}
