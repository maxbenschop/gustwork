/**
 * HALL-67: cloud key management services and external secret stores, against stand-ins that
 * answer as the real HTTP APIs do.
 */
import { createHash, createHmac, createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signingKey } from "../src/aws";
import { allowedPrefixes, cloudKeyService, isSecretRef, parseSecretRef, secretRefProblem, secretResolver, SecretStoreError, type Deps } from "../src/index";

type Handler = (url: URL, init: Omit<RequestInit, "headers"> & { headers: Record<string, string> }) => Response | Promise<Response>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function deps(env: Record<string, string>, handler: Handler, files: Record<string, string> = {}) {
  const calls: string[] = [];
  const clock = { now: Date.parse("2026-12-03T12:00:00Z") };
  const d: Deps = {
    env,
    now: () => clock.now,
    readFile: async (path) => {
      if (!(path in files)) throw new Error(`ENOENT: ${path}`);
      return files[path]!;
    },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push(`${init?.method ?? "GET"} ${url.host}${url.pathname}`);
      return handler(url, { ...init, headers: (init?.headers ?? {}) as Record<string, string> });
    }) as typeof fetch,
  };
  return { d, calls, clock };
}

const dataKey = Buffer.alloc(32, 7);
const AWS_ENV = { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", AWS_REGION: "eu-west-1" };

describe("AWS", () => {
  it("derives the signing key as AWS documents it", () => {
    // The worked example in the AWS General Reference ("Deriving a signing key").
    expect(signingKey("wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", "20120215", "us-east-1", "iam").toString("hex")).toBe("f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d");
  });

  /** KMS as far as Gustwork uses it; checks the signature the way AWS does. */
  function kms(secret = AWS_ENV.AWS_SECRET_ACCESS_KEY): Handler {
    return async (url, init) => {
      const h = init.headers;
      const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(h.authorization ?? "");
      if (!m) return json({ __type: "MissingAuthenticationTokenException" }, 400);
      const [, , date, region, service, signed, signature] = m;
      const all: Record<string, string> = { ...h, host: url.host };
      const canonical = ["POST", "/", "", ...signed!.split(";").map((n) => `${n}:${all[n]}`), "", signed, createHash("sha256").update(String(init.body)).digest("hex")].join("\n");
      const toSign = ["AWS4-HMAC-SHA256", h["x-amz-date"], `${date}/${region}/${service}/aws4_request`, createHash("sha256").update(canonical).digest("hex")].join("\n");
      if (createHmac("sha256", signingKey(secret, date!, region!, service!)).update(toSign).digest("hex") !== signature) return json({ __type: "InvalidSignatureException" }, 403);
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      const ctx = JSON.stringify(body.EncryptionContext);
      if (h["x-amz-target"] === "TrentService.Encrypt") return json({ CiphertextBlob: Buffer.from(`${ctx}|${body.Plaintext}`).toString("base64"), KeyId: body.KeyId });
      if (h["x-amz-target"] === "TrentService.Decrypt") {
        const [sealedCtx, plain] = Buffer.from(String(body.CiphertextBlob), "base64").toString().split("|");
        if (sealedCtx !== ctx) return json({ __type: "InvalidCiphertextException" }, 400);
        return json({ Plaintext: plain });
      }
      if (h["x-amz-target"] === "secretsmanager.GetSecretValue") {
        if (body.SecretId !== "gustwork/anthropic") return json({ __type: "ResourceNotFoundException", Message: "Secrets Manager can't find the specified secret." }, 400);
        return json({ SecretString: JSON.stringify({ api_key: "sk-from-aws" }) });
      }
      return json({}, 404);
    };
  }

  it("wraps and unwraps a data key with KMS, bound to its organization", async () => {
    const { d, calls } = deps(AWS_ENV, kms());
    const key = cloudKeyService("aws-kms://arn:aws:kms:us-east-2:111122223333:key/1234abcd", d);
    expect(key.id).toBe("aws-kms:arn:aws:kms:us-east-2:111122223333:key/1234abcd");
    const wrapped = await key.wrap("org:a", dataKey);
    expect(wrapped).not.toContain(dataKey.toString("base64"));
    expect((await key.unwrap("org:a", wrapped)).equals(dataKey)).toBe(true);
    await expect(key.unwrap("org:b", wrapped)).rejects.toThrow(/AWS KMS answered 400: InvalidCiphertextException/);
    // The region comes from the ARN.
    expect(calls[0]).toBe("POST kms.us-east-2.amazonaws.com/");
  });

  it("takes a role's credentials from a web identity token (EKS) and reuses them", async () => {
    const real = kms("role-secret");
    const { d, calls } = deps(
      { AWS_REGION: "eu-west-1", AWS_ROLE_ARN: "arn:aws:iam::1:role/gustwork", AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/token" },
      (url, init) => {
        if (url.host === "sts.eu-west-1.amazonaws.com") {
          expect(url.searchParams.get("WebIdentityToken")).toBe("jwt");
          return json({ AssumeRoleWithWebIdentityResponse: { AssumeRoleWithWebIdentityResult: { Credentials: { AccessKeyId: "ASIA", SecretAccessKey: "role-secret", SessionToken: "session", Expiration: 1796300000 } } } });
        }
        expect(init.headers["x-amz-security-token"]).toBe("session");
        return real(url, init);
      },
      { "/var/run/token": "jwt\n" },
    );
    const key = cloudKeyService("aws-kms://alias/gustwork", d);
    await key.unwrap("org:a", await key.wrap("org:a", dataKey));
    expect(calls.filter((c) => c.includes("sts."))).toHaveLength(1);
  });

  it("says which credentials are missing", async () => {
    const { d } = deps({ AWS_REGION: "eu-west-1" }, () => {
      throw new Error("connect ETIMEDOUT");
    });
    await expect(cloudKeyService("aws-kms://alias/gustwork", d).wrap("org:a", dataKey)).rejects.toThrow(/no AWS credentials were found in the environment/);
  });

  it("reads a field of a Secrets Manager secret", async () => {
    const { d } = deps(AWS_ENV, kms());
    const r = secretResolver(d, { allowed: ["aws-sm://gustwork/"] });
    expect(await r.resolve("aws-sm://gustwork/anthropic#api_key")).toBe("sk-from-aws");
    await expect(r.resolve("aws-sm://gustwork/anthropic#nope")).rejects.toThrow(/has no field "nope"/);
    await expect(r.resolve("aws-sm://gustwork/missing")).rejects.toThrow(/Could not read aws-sm:\/\/gustwork\/missing: AWS Secrets Manager answered 400/);
  });
});

describe("Google Cloud", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const account = JSON.stringify({ type: "service_account", client_email: "gustwork@p.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }), token_uri: "https://oauth2.googleapis.com/token" });
  const NAME = "projects/p/locations/europe/keyRings/r/cryptoKeys/gustwork";
  const google: Handler = (url, init) => {
    if (url.host === "oauth2.googleapis.com") {
      const [head, claims, sig] = new URLSearchParams(String(init.body)).get("assertion")!.split(".");
      if (!createVerify("RSA-SHA256").update(`${head}.${claims}`).verify(publicKey, sig!, "base64url")) return json({ error: "invalid_grant" }, 400);
      expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toMatchObject({ iss: "gustwork@p.iam.gserviceaccount.com", scope: "https://www.googleapis.com/auth/cloud-platform" });
      return json({ access_token: "ya29.sa", expires_in: 3600 });
    }
    if (url.host === "metadata.google.internal") return init.headers["metadata-flavor"] === "Google" ? json({ access_token: "ya29.meta", expires_in: 3600 }) : json({}, 403);
    if (!/^Bearer ya29\./.test(init.headers.authorization ?? "")) return json({ error: { message: "unauthenticated" } }, 401);
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, string>) : {};
    if (url.pathname === `/v1/${NAME}:encrypt`) return json({ ciphertext: Buffer.from(`${body.additionalAuthenticatedData}|${body.plaintext}`).toString("base64") });
    if (url.pathname === `/v1/${NAME}:decrypt`) {
      const [aad, plain] = Buffer.from(body.ciphertext!, "base64").toString().split("|");
      return aad === body.additionalAuthenticatedData ? json({ plaintext: plain }) : json({ error: { message: "Decryption failed: the ciphertext is invalid." } }, 400);
    }
    if (url.pathname === "/v1/projects/p/secrets/anthropic/versions/latest:access") return json({ payload: { data: Buffer.from("sk-from-gcp").toString("base64") } });
    return json({ error: { message: "not found" } }, 404);
  };

  it("wraps and unwraps with Cloud KMS as a service account", async () => {
    const { d, calls } = deps({ GOOGLE_APPLICATION_CREDENTIALS: "/sa.json" }, google, { "/sa.json": account });
    const key = cloudKeyService(`gcp-kms://${NAME}`, d);
    const wrapped = await key.wrap("org:a", dataKey);
    expect((await key.unwrap("org:a", wrapped)).equals(dataKey)).toBe(true);
    await expect(key.unwrap("org:b", wrapped)).rejects.toThrow(/Google Cloud KMS answered 400: Decryption failed/);
    expect(calls.filter((c) => c.includes("oauth2"))).toHaveLength(1);
  });

  it("uses the metadata server without a key file, and reads Secret Manager", async () => {
    const { d } = deps({}, google);
    expect(await secretResolver(d, { allowed: ["gcp-sm://projects/p/"] }).resolve("gcp-sm://projects/p/secrets/anthropic")).toBe("sk-from-gcp");
  });

  it("refuses a key name that is not one", () => {
    expect(() => cloudKeyService("gcp-kms://gustwork", deps({}, google).d)).toThrow(/needs a key's full name/);
  });
});

describe("Azure Key Vault", () => {
  const KEY = "https://acme.vault.azure.net/keys/gustwork";
  const azure: Handler = (url, init) => {
    if (url.host === "login.microsoftonline.com") {
      const form = new URLSearchParams(String(init.body));
      return form.get("client_secret") === "s3cret" && url.pathname === "/tenant/oauth2/v2.0/token" ? json({ access_token: "entra", expires_in: 3600 }) : json({ error_description: "AADSTS7000215: Invalid client secret" }, 401);
    }
    if (init.headers.authorization !== "Bearer entra") return json({ error: { message: "Unauthorized" } }, 401);
    const body = JSON.parse(String(init.body)) as { alg: string; value: string };
    if (url.pathname === "/keys/gustwork/wrapkey") return json({ kid: `${KEY}/v2`, value: Buffer.from(`v2|${body.value}`).toString("base64url") });
    const m = /^\/keys\/gustwork\/(\w+)\/unwrapkey$/.exec(url.pathname);
    if (m) {
      const [version, value] = Buffer.from(body.value, "base64url").toString().split("|");
      return version === m[1] ? json({ kid: `${KEY}/${version}`, value }) : json({ error: { message: "Key version mismatch" } }, 400);
    }
    return json({ error: { message: "not found" } }, 404);
  };
  const env = { AZURE_TENANT_ID: "tenant", AZURE_CLIENT_ID: "client", AZURE_CLIENT_SECRET: "s3cret" };

  it("wraps with the newest key version and unwraps with the version that wrapped", async () => {
    const { d, calls } = deps(env, azure);
    const key = cloudKeyService("azure-kv://acme.vault.azure.net/keys/gustwork", d);
    const wrapped = await key.wrap("org:a", dataKey);
    expect(wrapped.startsWith("v2:")).toBe(true);
    expect((await key.unwrap("org:a", wrapped)).equals(dataKey)).toBe(true);
    expect(calls.at(-1)).toBe("POST acme.vault.azure.net/keys/gustwork/v2/unwrapkey");
    // A stored value can't send the token to another vault or path.
    await expect(key.unwrap("org:a", "../../x:abc")).rejects.toThrow(/not wrapped by Azure Key Vault/);
  });

  it("reports a refused sign-in in Entra's words", async () => {
    const { d } = deps({ ...env, AZURE_CLIENT_SECRET: "wrong" }, azure);
    await expect(cloudKeyService("azure-kv://acme.vault.azure.net/keys/gustwork", d).wrap("org:a", dataKey)).rejects.toThrow(/Microsoft Entra's token endpoint answered 401: AADSTS7000215/);
  });
});

describe("references", () => {
  it("tells a reference from a secret", () => {
    expect(isSecretRef("vault://secret/data/gustwork/anthropic#api_key")).toBe(true);
    expect(isSecretRef("an-ordinary-value")).toBe(false);
    expect(isSecretRef("Bearer vault://x")).toBe(false);
    expect(parseSecretRef("aws-sm://arn:aws:secretsmanager:eu-west-1:1:secret:gustwork/x-AbCdEf#key")).toEqual({ scheme: "aws-sm", path: "arn:aws:secretsmanager:eu-west-1:1:secret:gustwork/x-AbCdEf", field: "key" });
  });

  it("refuses references that are malformed or outside the allowed prefixes", () => {
    const allowed = allowedPrefixes("vault://secret/data/gustwork, aws-sm://gustwork/ nonsense");
    expect(allowed).toEqual(["vault://secret/data/gustwork", "aws-sm://gustwork/"]);
    expect(secretRefProblem("vault://secret/data/gustwork/anthropic#api_key", allowed)).toBeNull();
    expect(secretRefProblem("vault://secret/data/gustwork-other/x#k", allowed)).toMatch(/must start with one of/);
    expect(secretRefProblem("vault://secret/data/gustwork/../prod/db#password", allowed)).toMatch(/not a usable path/);
    expect(secretRefProblem("vault://secret/data/gustwork/x?version=1#k", allowed)).toMatch(/not a usable path/);
    expect(secretRefProblem("vault://secret/data/gustwork/anthropic", allowed)).toMatch(/names a field/);
    expect(secretRefProblem("gcp-sm://anthropic", allowed)).toMatch(/gcp-sm:\/\/projects/);
    expect(secretRefProblem("aws-sm://gustwork/x", [])).toMatch(/not switched on/);
  });

  function vault() {
    const state = { value: "sk-1", down: false, revoked: false, reads: 0 };
    const handler: Handler = (url, init) => {
      state.reads++;
      if (state.down) return json({ errors: ["Vault is sealed"] }, 503);
      if (state.revoked || init.headers["x-vault-token"] !== "t") return json({ errors: ["permission denied"] }, 403);
      if (url.pathname === "/v1/secret/data/gustwork/anthropic") return json({ data: { data: { api_key: state.value }, metadata: { version: 3 } } });
      if (url.pathname === "/v1/kv1/gustwork/slack") return json({ data: { webhook: "https://hooks.slack.test/x" } });
      return json({ errors: [] }, 404);
    };
    return { state, handler };
  }
  const allowed = ["vault://secret/data/gustwork/", "vault://kv1/gustwork/"];

  it("reads Vault's KV version 2 and version 1", async () => {
    const v = vault();
    const { d } = deps({ VAULT_ADDR: "https://vault.test/", VAULT_TOKEN_FILE: "/token" }, v.handler, { "/token": "t\n" });
    const r = secretResolver(d, { allowed });
    expect(await r.resolve("vault://secret/data/gustwork/anthropic#api_key")).toBe("sk-1");
    expect(await r.resolve("vault://kv1/gustwork/slack#webhook")).toBe("https://hooks.slack.test/x");
    await expect(r.resolve("vault://secret/data/gustwork/anthropic#other")).rejects.toThrow(/has no field "other"/);
    await expect(r.resolve("vault://secret/data/prod/db#password")).rejects.toThrow(SecretStoreError);
  });

  it("reuses a value for a minute, then picks up a change", async () => {
    const v = vault();
    const { d, clock } = deps({ VAULT_ADDR: "https://vault.test", VAULT_TOKEN: "t" }, v.handler);
    const r = secretResolver(d, { allowed });
    const ref = "vault://secret/data/gustwork/anthropic#api_key";
    expect(await Promise.all([r.resolve(ref), r.resolve(ref)])).toEqual(["sk-1", "sk-1"]);
    expect(v.state.reads).toBe(1);
    v.state.value = "sk-2";
    clock.now += 30_000;
    expect(await r.resolve(ref)).toBe("sk-1");
    clock.now += 31_000;
    expect(await r.resolve(ref)).toBe("sk-2");
    expect(v.state.reads).toBe(2);
  });

  it("keeps the last value while the store is down, for ten minutes", async () => {
    const v = vault();
    const { d, clock } = deps({ VAULT_ADDR: "https://vault.test", VAULT_TOKEN: "t" }, v.handler);
    const r = secretResolver(d, { allowed });
    const ref = "vault://secret/data/gustwork/anthropic#api_key";
    await r.resolve(ref);
    v.state.down = true;
    clock.now += 5 * 60_000;
    expect(await r.resolve(ref)).toBe("sk-1");
    clock.now += 7 * 60_000;
    await expect(r.resolve(ref)).rejects.toThrow(/Could not read vault:\/\/secret\/data\/gustwork\/anthropic#api_key: Vault answered 503: Vault is sealed/);
  });

  it("stops using a secret as soon as the store refuses or no longer has it", async () => {
    const v = vault();
    const { d, clock } = deps({ VAULT_ADDR: "https://vault.test", VAULT_TOKEN: "t" }, v.handler);
    const r = secretResolver(d, { allowed });
    const ref = "vault://secret/data/gustwork/anthropic#api_key";
    await r.resolve(ref);
    v.state.revoked = true;
    // Within the minute the value is not asked for again.
    clock.now += 61_000;
    await expect(r.resolve(ref)).rejects.toThrow(/Vault answered 403: permission denied/);
    // And an outage right after does not bring the old value back.
    v.state.revoked = false;
    v.state.down = true;
    await expect(r.resolve(ref)).rejects.toThrow(/Vault answered 503/);
  });
});
