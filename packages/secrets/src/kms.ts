/**
 * Cloud key management services as the key that wraps data keys (envelope encryption). The
 * service keeps the key; Gustwork sends it a 32-byte data key to wrap or unwrap and never sees
 * the key itself. Rotating the key is done in the service: it keeps old versions for unwrapping.
 *
 *   aws-kms://<key ARN, key id or alias/name>[?region=eu-west-1]
 *   gcp-kms://projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>
 *   azure-kv://<vault>.vault.azure.net/keys/<name>[?alg=RSA-OAEP-256]
 */
import { arnRegion, awsJson, awsRegion } from "./aws";
import { azureToken } from "./azure";
import { gcpJson } from "./gcp";
import { b64url, type Deps, request, SecretStoreError, str } from "./http";

export interface KeyService {
  /** Stable name of the key, recorded with everything it wraps. Not a secret. */
  readonly id: string;
  /** For people: "AWS KMS key alias/gustwork". */
  readonly label: string;
  /** `context` binds the wrapped key to its owner where the service can (AWS, Google Cloud). */
  wrap(context: string, dataKey: Buffer): Promise<string>;
  unwrap(context: string, wrapped: string): Promise<Buffer>;
}

export const KMS_SCHEMES = ["aws-kms", "gcp-kms", "azure-kv"] as const;

function awsKms(deps: Deps, rest: string): KeyService {
  const [keyId = "", query = ""] = rest.split("?");
  if (!keyId) throw new SecretStoreError("aws-kms:// needs a key: aws-kms://<key ARN, key id or alias/name>.");
  const call = (target: string, payload: Record<string, unknown>) =>
    awsJson(deps, { service: "kms", region: awsRegion(deps, new URLSearchParams(query).get("region") ?? arnRegion(keyId)), target: `TrentService.${target}`, what: "AWS KMS" }, payload);
  const ctx = (context: string) => ({ gustwork: context });
  return {
    id: `aws-kms:${keyId}`,
    label: `AWS KMS key ${keyId}`,
    async wrap(context, dataKey) {
      const res = await call("Encrypt", { KeyId: keyId, Plaintext: dataKey.toString("base64"), EncryptionContext: ctx(context) });
      return str(res.CiphertextBlob, "CiphertextBlob");
    },
    async unwrap(context, wrapped) {
      const res = await call("Decrypt", { KeyId: keyId, CiphertextBlob: wrapped, EncryptionContext: ctx(context) });
      return Buffer.from(str(res.Plaintext, "Plaintext"), "base64");
    },
  };
}

function gcpKms(deps: Deps, name: string): KeyService {
  if (!/^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/?#]+$/.test(name)) {
    throw new SecretStoreError("gcp-kms:// needs a key's full name: gcp-kms://projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>.");
  }
  const base = `https://cloudkms.googleapis.com/v1/${name}`;
  const aad = (context: string) => Buffer.from(context, "utf8").toString("base64");
  return {
    id: `gcp-kms:${name}`,
    label: `Google Cloud KMS key ${name.split("/").at(-1)}`,
    async wrap(context, dataKey) {
      const res = await gcpJson(deps, "Google Cloud KMS", `${base}:encrypt`, { plaintext: dataKey.toString("base64"), additionalAuthenticatedData: aad(context) });
      return str(res.ciphertext, "ciphertext");
    },
    async unwrap(context, wrapped) {
      const res = await gcpJson(deps, "Google Cloud KMS", `${base}:decrypt`, { ciphertext: wrapped, additionalAuthenticatedData: aad(context) });
      return Buffer.from(str(res.plaintext, "plaintext"), "base64");
    },
  };
}

function azureKeyVault(deps: Deps, rest: string): KeyService {
  const m = /^([a-z0-9-]+\.[a-z0-9.-]+)\/keys\/([A-Za-z0-9-]+)\/?(?:\?(.*))?$/.exec(rest);
  if (!m) throw new SecretStoreError("azure-kv:// needs a vault and a key: azure-kv://<vault>.vault.azure.net/keys/<name>.");
  const host = m[1]!;
  const name = m[2]!;
  const query = m[3] ?? "";
  const alg = new URLSearchParams(query).get("alg") || "RSA-OAEP-256";
  const key = `https://${host}/keys/${name}`;
  const call = async (url: string, value: string) => {
    const res = (await request(deps, "Azure Key Vault", `${url}?api-version=7.4`, {
      method: "POST",
      headers: { authorization: `Bearer ${await azureToken(deps)}`, "content-type": "application/json" },
      body: JSON.stringify({ alg, value }),
    })) as { kid?: unknown; value?: unknown } | null;
    return { kid: str(res?.kid, "kid"), value: str(res?.value, "value") };
  };
  return {
    id: `azure-kv:${host}/keys/${name}`,
    label: `Azure Key Vault key ${name} in ${host.split(".")[0]}`,
    // Key Vault has no context to bind to. The wrapped value records the key version that wrapped
    // it ("<version>:<value>"), since unwrapping needs it once the key has been rotated.
    async wrap(_context, dataKey) {
      const res = await call(`${key}/wrapkey`, b64url(dataKey));
      const version = res.kid.startsWith(`${key}/`) ? res.kid.slice(key.length + 1) : "";
      if (!/^[A-Za-z0-9]+$/.test(version)) throw new SecretStoreError("Azure Key Vault answered with an unexpected key id.");
      return `${version}:${res.value}`;
    },
    async unwrap(_context, wrapped) {
      const m = /^([A-Za-z0-9]+):([A-Za-z0-9_-]+)$/.exec(wrapped);
      if (!m) throw new SecretStoreError("This data key was not wrapped by Azure Key Vault.");
      return Buffer.from((await call(`${key}/${m[1]}/unwrapkey`, m[2]!)).value, "base64url");
    },
  };
}

/** Whether `url` names a cloud key management service (rather than a Vault transit engine's https:// address). */
export const isCloudKmsUrl = (url: string) => KMS_SCHEMES.some((s) => url.startsWith(`${s}://`));

/** The key service a `GUSTWORK_KMS_URL` names. Throws for an unknown scheme or a malformed address. */
export function cloudKeyService(url: string, deps: Deps): KeyService {
  const at = url.indexOf("://");
  const scheme = url.slice(0, at);
  const rest = url.slice(at + 3);
  if (scheme === "aws-kms") return awsKms(deps, rest);
  if (scheme === "gcp-kms") return gcpKms(deps, rest);
  if (scheme === "azure-kv") return azureKeyVault(deps, rest);
  throw new SecretStoreError(`Unknown key management service "${scheme}://": use aws-kms://, gcp-kms://, azure-kv://, or the https:// address of a Vault transit engine.`);
}
