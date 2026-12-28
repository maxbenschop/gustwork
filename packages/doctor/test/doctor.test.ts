import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { describe, expect, it } from "vitest";
import { openSandboxNetwork } from "@gustwork/core";
import { WrongSecretKeyError, type SecretsStatus } from "@gustwork/db";
import { askCaddy, CHECKS, formatReport, runDoctor, summarize, systemContext, type DoctorContext, type SystemCheck } from "../src/index";

const GB = 1024 ** 3;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
/** What to do about a secret saved with another GUSTWORK_SECRET_KEY, the same everywhere (gustwork#410). */
const ROTATE = /Set the old GUSTWORK_SECRET_KEY as GUSTWORK_SECRET_KEY_PREVIOUS, .*docs\/security\.md, "Rotating keys"/;

/** Stored secrets on an install whose keys were never rotated and need nothing. */
const SECRETS: SecretsStatus = {
  masterKey: { id: "local:0123456789ab", label: "GUSTWORK_SECRET_KEY (0123456789ab)", external: false },
  dataKeys: true,
  secrets: 3,
  current: 3,
  olderVersion: 0,
  secretKeyOnly: 0,
  previousSecretKey: 0,
  unreadable: 0,
  otherMasterKeys: {},
  missingMasterKeys: [],
  lastRotation: null,
};

/** A healthy production install; each test breaks one thing. */
function healthy(over: Partial<DoctorContext> = {}, env: Record<string, string | undefined> = {}): DoctorContext {
  return {
    env: {
      NODE_ENV: "production",
      GUSTWORK_SECRET_KEY: Buffer.alloc(32, 7).toString("base64"),
      GUSTWORK_SANDBOX_IMAGE: "ghcr.io/acme/sandbox:1",
      ...env,
    },
    schema: async () => ({ applied: ["0000_a", "0001_b", "0002_c"], pending: [], unknown: [] }),
    github: async () => ({ kind: "app", source: "database", api: "https://api.github.com/", jwt: () => "jwt" }),
    webhookSecret: async () => true,
    publicUrl: async () => "https://gustwork.example.com",
    query: async <T>(sql: string) => {
      if (sql.includes("from sandbox_workers")) return [{ worker_id: "worker-1:7:ab12cd34", provider: env.GUSTWORK_SANDBOX_PROVIDER ?? "docker", detail: "gVisor (RuntimeClass runsc)", concurrency: 4, age: 5 }] as T[];
      if (sql.includes("from providers")) return [{ id: "p1", kind: "api", name: "Anthropic", protocol: "anthropic", base_url: "https://api.anthropic.com/", api_key_enc: "enc" }] as T[];
      return [{ v: "17.2 (Debian 17.2-1)" }] as T[];
    },
    exec: async (_bin, args) => {
      if (args[0] === "version") return { exitCode: 0, stdout: "28.3.2\n", stderr: "" };
      if (args[0] === "network") return { exitCode: 0, stdout: "true\n", stderr: "" };
      if (args[0] === "info") return { exitCode: 0, stdout: "8\n", stderr: "" };
      return { exitCode: 0, stdout: "sha256:abc\n", stderr: "" };
    },
    fetch: (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/app")) return json({ slug: "gustwork-acme", html_url: "https://github.com/apps/gustwork-acme" });
      if (url.includes("/app/installations")) return json([{ id: 1 }]);
      return json({ ok: true });
    }) as typeof fetch,
    disk: async () => ({ free: 80 * GB, total: 160 * GB }),
    reachable: async () => true,
    decrypt: async () => "sk-test",
    secrets: async () => SECRETS,
    ...over,
  };
}

const byId = (checks: SystemCheck[], id: string) => checks.find((c) => c.id === id)!;
const one = async (id: string, ctx: DoctorContext) => byId(await runDoctor(ctx), id);

/** The legal settings a hosted sign-up needs (HALL-55); without them the hosted check warns. */
const TERMS = { GUSTWORK_TERMS_URL: "https://gustwork.example/terms", GUSTWORK_PRIVACY_URL: "https://gustwork.example/privacy", GUSTWORK_TERMS_VERSION: "2027-01-15" };

describe("gustwork doctor on GitLab", () => {
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  const gitlab = (self: unknown, userStatus = 200) =>
    healthy({
      github: async () => ({ kind: "gitlab", source: "database", web: "https://gitlab.acme.com", token: "glpat-x" }),
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://gitlab.acme.com/api/v4/user") return json({ username: "group_7_bot" }, userStatus);
        if (url.endsWith("/personal_access_tokens/self")) return json(self);
        return json({ ok: true });
      }) as typeof fetch,
    });

  it("passes with a working token and says when it expires", async () => {
    const c = await one("github", gitlab({ scopes: ["api", "write_repository"], expires_at: day(200) }));
    expect(c).toMatchObject({ status: "ok", title: "Code host" });
    expect(c.detail).toContain("Connected to GitLab at https://gitlab.acme.com as group_7_bot");
  });
  it("warns before the token runs out, and fails when GitLab rejects it or it lacks the api scope", async () => {
    expect((await one("github", gitlab({ scopes: ["api"], expires_at: day(5) }))).status).toBe("warn");
    expect((await one("github", gitlab({ scopes: ["read_api"], expires_at: day(200) }))).status).toBe("fail");
    expect((await one("github", gitlab({}, 401))).status).toBe("fail");
  });
  it("falls back to the stored expiry when GitLab won't say", async () => {
    const stored = healthy({
      github: async () => ({ kind: "gitlab", source: "database", web: "https://gitlab.acme.com", token: "glpat-x", expiresAt: day(2) }),
      fetch: (async (input: string | URL | Request) => (String(input).endsWith("/user") ? json({ username: "group_7_bot" }) : json({}, 404))) as typeof fetch,
    });
    expect((await one("github", stored)).status).toBe("warn");
  });
  it("names GitLab's webhook address", async () => {
    expect((await one("webhooks", gitlab({}))).detail).toContain("/api/webhooks/gitlab");
  });
});

describe("gustwork doctor on Bitbucket", () => {
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  const dc = (status = 200, user: string | null = "svc_gustwork", expiresAt?: string) =>
    healthy({
      github: async () => ({ kind: "bitbucket-dc", source: "env", web: "https://git.acme.com/bitbucket", token: "bbt", expiresAt }),
      fetch: (async (input: string | URL | Request) => {
        if (String(input) === "https://git.acme.com/bitbucket/rest/api/latest/application-properties") return new Response(JSON.stringify({ version: "9.4.0", displayName: "Bitbucket" }), { status, headers: user ? { "x-ausername": user } : {} });
        return json({ ok: true });
      }) as typeof fetch,
    });
  const cloud = (userStatus: number, reposStatus = 200, expiresAt?: string | null, workspace = "acme") =>
    healthy({
      github: async () => ({ kind: "bitbucket", source: "database", web: "https://bitbucket.org", token: "bbt", workspace, expiresAt }),
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://api.bitbucket.org/2.0/user") return json({ nickname: "gustwork-bot" }, userStatus);
        if (url === "https://api.bitbucket.org/2.0/repositories/acme?pagelen=1") return json({ values: [] }, reposStatus);
        // Bitbucket Cloud lists repositories by workspace only: the listing across workspaces is gone.
        if (url.startsWith("https://api.bitbucket.org/")) return json({ type: "error" }, 404);
        return json({ ok: true });
      }) as typeof fetch,
    });

  it("passes on Data Center with a working token and names its account and version", async () => {
    const c = await one("github", dc());
    expect(c).toMatchObject({ status: "ok", detail: "Connected to Bitbucket at https://git.acme.com/bitbucket (Data Center 9.4.0) as svc_gustwork." });
    expect((await one("github", dc(401))).status).toBe("fail");
    expect((await one("github", dc(200, null))).status).toBe("fail");
  });
  it("passes on Cloud, also with a token that may not read its own account (gustwork#392)", async () => {
    expect((await one("github", cloud(200))).detail).toBe("Connected to Bitbucket Cloud as gustwork-bot.");
    expect(await one("github", cloud(403))).toMatchObject({ status: "ok", detail: "Connected to Bitbucket Cloud." });
    // Connected before Gustwork asked for the workspace: Bitbucket knew the token, which is all there is to check.
    expect((await one("github", cloud(403, 404, null, ""))).status).toBe("ok");
    expect((await one("github", cloud(401))).status).toBe("fail");
    expect((await one("github", cloud(404))).status).toBe("fail");
  });
  it("fails on Cloud when the token can't list the workspace it was connected for", async () => {
    for (const user of [200, 403]) expect(await one("github", cloud(user, 404))).toMatchObject({ status: "fail", detail: "Bitbucket Cloud doesn't show the repositories of the workspace acme to this access token (404).", fix: expect.stringContaining("reconnects Bitbucket") });
  });
  it("warns before a token with a known expiry runs out (gustwork#209)", async () => {
    const soon = await one("github", cloud(200, 200, day(5)));
    expect(soon).toMatchObject({ status: "warn", detail: `Connected to Bitbucket Cloud as gustwork-bot, but the access token expires in 5 days (${day(5)}).`, fix: expect.stringContaining("reconnects Bitbucket") });
    expect(await one("github", cloud(200, 200, day(90)))).toMatchObject({ status: "ok", detail: `Connected to Bitbucket Cloud as gustwork-bot. The access token expires on ${day(90)}.` });
    expect((await one("github", cloud(200, 200, null))).status).toBe("ok");
    const env = await one("github", dc(200, "svc_gustwork", day(1)));
    expect(env).toMatchObject({ status: "warn", detail: expect.stringContaining("expires tomorrow"), fix: expect.stringContaining("BITBUCKET_TOKEN_EXPIRES_AT") });
  });
  it("names Bitbucket's webhook address", async () => {
    expect((await one("webhooks", dc())).detail).toContain("/api/webhooks/bitbucket");
  });
});

describe("gustwork doctor on Azure DevOps", () => {
  const azure = (check: () => Promise<{ username: string; repositories: number }>, expiresAt?: string) =>
    healthy({ github: async () => ({ kind: "azure-devops", source: "env", web: "https://dev.azure.com", organization: "acme", check, expiresAt }) });
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

  it("passes when the credential signs in and reaches repositories", async () => {
    const c = await one("github", azure(async () => ({ username: "Gustwork", repositories: 12 })));
    expect(c).toMatchObject({ status: "ok", detail: "Connected to Azure DevOps at https://dev.azure.com/acme as Gustwork; it can read 12 repositories." });
  });
  it("warns when it reaches no repository, and fails when it can't sign in", async () => {
    expect((await one("github", azure(async () => ({ username: "Gustwork", repositories: 0 })))).status).toBe("warn");
    const failed = await one("github", azure(async () => Promise.reject(new Error("Microsoft Entra refused"))));
    expect(failed).toMatchObject({ status: "fail", fix: expect.stringContaining("AZURE_DEVOPS_") });
  });
  it("warns before a personal access token or client secret with a known expiry runs out (gustwork#209)", async () => {
    const works = async () => ({ username: "Gustwork", repositories: 12 });
    expect(await one("github", azure(works, day(3)))).toMatchObject({ status: "warn", detail: `Connected to Azure DevOps at https://dev.azure.com/acme as Gustwork; it can read 12 repositories, but the credential expires in 3 days (${day(3)}).`, fix: expect.stringContaining("AZURE_DEVOPS_SECRET_EXPIRES_AT") });
    expect((await one("github", azure(works, day(-2)))).detail).toContain("ran out 2 days ago");
    expect((await one("github", azure(works, day(60)))).status).toBe("ok");
  });
  it("names the service hook address", async () => {
    expect((await one("webhooks", azure(async () => ({ username: "x", repositories: 1 })))).detail).toContain("/api/webhooks/azure-devops");
  });
});

describe("gustwork doctor", () => {
  it("passes on a healthy install, skipping only what is optional", async () => {
    const checks = await runDoctor(healthy());
    expect(checks.map((c) => c.id)).toEqual(CHECKS.map((c) => c.id));
    expect(checks.filter((c) => c.status !== "ok").map((c) => c.id)).toEqual(["hosted", "smtp"]);
    expect(summarize(checks)).toEqual({ status: "ok", failed: 0, warnings: 0 });
  });

  it("follows a key rotation from start to finish", async () => {
    const K = Buffer.alloc(32, 9).toString("base64");
    const check = (status: Partial<SecretsStatus>, env: Record<string, string> = {}) => one("stored_secrets", healthy({ secrets: async () => ({ ...SECRETS, ...status }) }, env));
    expect(await check({})).toMatchObject({ status: "ok", detail: "3 stored secrets, protected by GUSTWORK_SECRET_KEY (0123456789ab)." });
    expect(await check({}, { GUSTWORK_SECRET_KEY_NEXT: K })).toMatchObject({ status: "warn", fix: expect.stringContaining("GUSTWORK_SECRET_KEY_PREVIOUS") });
    expect(await check({ otherMasterKeys: { "local:aaaaaaaaaaaa": 2 } }, { GUSTWORK_SECRET_KEY_PREVIOUS: K })).toMatchObject({
      status: "warn",
      detail: "A key rotation is not finished: 2 data keys are still wrapped by local:aaaaaaaaaaaa.",
      fix: expect.stringContaining("gustwork secrets rotate"),
    });
    expect(await check({ lastRotation: new Date("2026-12-03T10:00:00Z") }, { GUSTWORK_SECRET_KEY_PREVIOUS: K })).toMatchObject({ status: "warn", detail: expect.stringContaining("Nothing depends on the previous key") });
    expect(await check({ lastRotation: new Date("2026-12-03T10:00:00Z") })).toMatchObject({ status: "ok", detail: expect.stringContaining("Keys last rotated 2026-12-03.") });
    // The old key was dropped before the rotation ran.
    const fix = expect.stringMatching(ROTATE);
    expect(await check({ unreadable: 1 })).toMatchObject({ status: "fail", detail: "1 stored secret can't be decrypted with this install's GUSTWORK_SECRET_KEY.", fix });
    expect(await check({ unreadable: 3 })).toMatchObject({ status: "fail", detail: "3 stored secrets can't be decrypted with this install's GUSTWORK_SECRET_KEY.", fix });
    expect(await check({ otherMasterKeys: { "local:aaaaaaaaaaaa": 2 }, missingMasterKeys: ["local:aaaaaaaaaaaa"] })).toMatchObject({
      status: "fail",
      detail: "Stored secrets can't be decrypted with this install's GUSTWORK_SECRET_KEY: another one wrapped their data keys (local:aaaaaaaaaaaa).",
      fix,
    });
    // A key management service that is gone has a setting of its own.
    expect(await check({ otherMasterKeys: { "aws-kms:alias/old": 2 }, missingMasterKeys: ["aws-kms:alias/old"] })).toMatchObject({ status: "fail", detail: expect.stringContaining("no longer has (aws-kms:alias/old)"), fix: expect.stringContaining("GUSTWORK_KMS_URL_PREVIOUS") });
    expect(await one("secret_key", healthy({}, { GUSTWORK_SECRET_KEY_PREVIOUS: "c2hvcnQ=" }))).toMatchObject({ status: "fail", detail: "GUSTWORK_SECRET_KEY_PREVIOUS is not 32 bytes of base64." });
  });

  it("warns while a secret is still readable without the key management service", async () => {
    const kms = { id: "aws-kms:alias/gustwork", label: "AWS KMS key alias/gustwork", external: true };
    expect(await one("stored_secrets", healthy({ secrets: async () => ({ ...SECRETS, masterKey: kms, secretKeyOnly: 2 }) }))).toMatchObject({
      status: "warn",
      detail: "2 stored secrets are still readable with GUSTWORK_SECRET_KEY alone, without the key management service.",
    });
    expect(await one("stored_secrets", healthy({ secrets: async () => ({ ...SECRETS, masterKey: kms }) }))).toMatchObject({ status: "ok", detail: "3 stored secrets, protected by AWS KMS key alias/gustwork." });
    const down = await one("stored_secrets", healthy({ secrets: async () => Promise.reject(new Error("AWS KMS answered 400: AccessDeniedException")) }));
    expect(down).toMatchObject({ status: "fail", detail: expect.stringContaining("AccessDeniedException") });
  });

  it("gives a fix with every result that is not ok", async () => {
    const down = async () => {
      throw new Error("connect ECONNREFUSED");
    };
    const broken = healthy(
      {
        query: down,
        schema: down,
        secrets: down,
        github: async () => null,
        exec: async () => ({ exitCode: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" }),
        fetch: (async () => {
          throw new TypeError("fetch failed");
        }) as typeof fetch,
        reachable: async () => false,
        disk: async () => ({ free: 1 * GB, total: 40 * GB }),
      },
      { GUSTWORK_SECRET_KEY: "short", GUSTWORK_SMTP_URL: "smtp://mail.example.com", GUSTWORK_HOSTED: "1", GUSTWORK_ALLOW_ACT_AS: "1", GUSTWORK_SANDBOX_CPUS: "all" },
    );
    const checks = await runDoctor(broken);
    expect(checks.filter((c) => c.status !== "fail").map((c) => c.id)).toEqual([]);
    for (const c of checks) expect(c.fix, c.id).toBeTruthy();
    expect(summarize(checks).status).toBe("fail");
  });

  it("warns about the database password older compose files had built in", async () => {
    const old = await one("database", healthy({}, { DATABASE_URL: "postgres://gustwork:gustwork@postgres:5432/gustwork" }));
    expect(old.status).toBe("warn");
    expect(old.detail).toContain("Connected to PostgreSQL 17.2.");
    expect(old.fix).toContain("docs/upgrading.md");
    expect(await one("database", healthy({}, { DATABASE_URL: "postgres://gustwork:3f9a@postgres:5432/gustwork" }))).toMatchObject({ status: "ok" });
    // A checkout's development database keeps the default: it is this machine's only.
    expect(await one("database", healthy({}, { NODE_ENV: "development", DATABASE_URL: "postgres://gustwork:gustwork@localhost:5432/gustwork" }))).toMatchObject({ status: "ok" });
  });

  it("reports migrations that have not run, and a database a newer release migrated", async () => {
    const behind = await one("migrations", healthy({ schema: async () => ({ applied: ["0000_a"], pending: ["0001_b", "0002_c"], unknown: [] }) }));
    expect(behind).toMatchObject({ status: "fail", detail: "2 of 3 migrations not applied (0001_b, 0002_c)." });
    expect(behind.fix).toContain("gustwork upgrade");
    const ahead = await one("migrations", healthy({ schema: async () => ({ applied: ["0000_a"], pending: [], unknown: ["0009_z"] }) }));
    expect(ahead.status).toBe("warn");
  });

  it("fails when no worker has reported lately", async () => {
    const none: DoctorContext["query"] = async <T>(sql: string) => (sql.includes("from sandbox_workers") ? [] : [{ v: "17.2" }]) as T[];
    expect(await one("worker", healthy({ query: none }))).toMatchObject({ status: "fail", detail: expect.stringContaining("No worker has reported") });
    expect(await one("worker", healthy())).toMatchObject({ status: "ok", detail: "1 running, 4 runs at a time." });
  });

  it("doesn't count workers that crashed within the last two minutes as running", async () => {
    // A crash loop: each start reports once under a new ID, then dies without deleting its row.
    const rows = (...ages: number[]) => ages.map((age, i) => ({ worker_id: `box:${100 + i}:id${i}`, provider: "docker", detail: null, concurrency: 6, age }));
    const query = (r: object[]): DoctorContext["query"] => async <T>(sql: string) => (sql.includes("from sandbox_workers") ? r : [{ v: "17.2" }]) as T[];
    const crashed = await one("worker", healthy({ query: query(rows(70, 100)) }));
    expect(crashed).toMatchObject({ status: "fail", detail: expect.stringContaining("No worker is up: the newest report is 70 seconds old") });
    expect(crashed.detail).not.toContain("2 running");
    // One is up now, after two that went quiet on the same host.
    expect(await one("worker", healthy({ query: query(rows(3, 70, 100)) }))).toMatchObject({
      status: "warn",
      detail: "1 running, 6 runs at a time, but 3 worker IDs from box reported in the last two minutes and 2 went quiet: a worker there may be restarting in a loop.",
    });
    // Two healthy workers on one host are fine.
    expect(await one("worker", healthy({ query: query(rows(3, 20)) }))).toMatchObject({ status: "ok", detail: "2 running, 12 runs at a time." });
  });

  it("checks Kubernetes and Firecracker through the worker that started them, not through Docker", async () => {
    const exec: DoctorContext["exec"] = async () => {
      throw new Error("docker must not be called");
    };
    const k8s = await runDoctor(healthy({ exec }, { GUSTWORK_SANDBOX_PROVIDER: "kubernetes" }));
    expect(byId(k8s, "sandboxes")).toMatchObject({ status: "ok", detail: "A worker is running Kubernetes sandboxes: gVisor (RuntimeClass runsc)." });
    expect(byId(k8s, "sandbox_image").status).toBe("skip");
    expect(byId(k8s, "sandbox_cpus").status).toBe("skip");
    expect(byId(k8s, "egress").status).toBe("ok");

    const dockerOnly: DoctorContext["query"] = async <T>(sql: string) => (sql.includes("from sandbox_workers") ? [{ worker_id: "worker-1:7:ab12cd34", provider: "docker", detail: null, concurrency: 2, age: 5 }] : []) as T[];
    expect((await one("sandboxes", healthy({ exec, query: dockerOnly }, { GUSTWORK_SANDBOX_PROVIDER: "firecracker" }))).status).toBe("fail");
  });

  it("fails when each sandbox asks for more CPUs than the Docker host has (gustwork#369)", async () => {
    const on = (host: number, env: Record<string, string> = {}) =>
      one("sandbox_cpus", healthy({ exec: async (_b, args) => ({ exitCode: 0, stdout: args[0] === "info" ? `${host}\n` : "x\n", stderr: "" }) }, env));
    // Without the setting a sandbox asks for no more than there is.
    expect(await on(2)).toMatchObject({ status: "ok", detail: "Each sandbox can use 2 of the Docker host's 2 CPUs." });
    expect(await on(16)).toMatchObject({ status: "ok", detail: "Each sandbox can use 4 of the Docker host's 16 CPUs." });
    expect(await on(2, { GUSTWORK_SANDBOX_CPUS: "1.5" })).toMatchObject({ status: "ok", detail: "Each sandbox can use 1.5 of the Docker host's 2 CPUs." });
    expect(await on(2, { GUSTWORK_SANDBOX_CPUS: "8" })).toMatchObject({
      status: "fail",
      detail: "Each sandbox asks for 8 CPUs (GUSTWORK_SANDBOX_CPUS), but the Docker host has 2, so Docker refuses to start any.",
      fix: "Set GUSTWORK_SANDBOX_CPUS to 2 or less and restart the worker.",
    });
    expect(await on(2, { GUSTWORK_SANDBOX_CPUS: "all" })).toMatchObject({ status: "fail", detail: expect.stringContaining('GUSTWORK_SANDBOX_CPUS is "all"') });
    // Runs may still start then, and "Sandbox access" fails when Docker is not there at all.
    const silent = await one("sandbox_cpus", healthy({ exec: async () => ({ exitCode: 1, stdout: "0\n", stderr: "Error response from daemon: Forbidden" }) }));
    expect(silent).toMatchObject({ status: "warn", detail: expect.stringMatching(/doesn't say how many CPUs .* the 4 per sandbox may be too many: .*Forbidden/) });
  });

  it("fails when the sandbox network could reach the internet", async () => {
    const exec: DoctorContext["exec"] = async (_b, args) => ({ exitCode: 0, stdout: args[0] === "network" ? "false\n" : "x\n", stderr: "" });
    const own = await one("egress", healthy({ exec }));
    expect(own).toMatchObject({ status: "fail", detail: expect.stringContaining("not internal") });
    // Gustwork's own network: the worker recreates it with --internal once it is gone.
    expect(own.fix).toContain("docker network rm gustwork-sandbox");
    expect(own.fix).toContain("start the worker again");
  });

  it("does not tell you to remove a network the operator named, such as Docker's bridge", async () => {
    const exec: DoctorContext["exec"] = async (_b, args) => ({ exitCode: 0, stdout: args[0] === "network" ? "false\n" : "x\n", stderr: "" });
    const named = await one("egress", healthy({ exec }, { GUSTWORK_SANDBOX_NETWORK: "bridge" }));
    expect(named).toMatchObject({ status: "fail", detail: expect.stringContaining('"bridge" is not internal') });
    expect(named.fix).toContain("Unset GUSTWORK_SANDBOX_NETWORK");
    expect(named.fix).toContain("--internal");
    expect(named.fix).not.toContain("docker network rm");
    // The worker refuses to start with the same words (packages/sandbox/src/egress.ts).
    const { problem, fix } = openSandboxNetwork("bridge");
    expect([named.detail, named.fix]).toEqual([problem, fix]);
  });

  it("on hosted, fails with the settings a hosted process refuses to start with", async () => {
    const hosted = { GUSTWORK_HOSTED: "1", GUSTWORK_HOSTED_DOMAIN: "gustwork.example", GUSTWORK_KMS_URL: "https://vault.test/v1/transit", GUSTWORK_KMS_TOKEN: "t", GUSTWORK_TRUSTED_PROXIES: "1", ...TERMS };
    expect((await one("hosted", healthy({}, hosted))).status).toBe("ok");
    const actAs = await one("hosted", healthy({}, { ...hosted, GUSTWORK_ALLOW_ACT_AS: "1" }));
    expect(actAs).toMatchObject({ status: "fail", detail: expect.stringContaining("GUSTWORK_ALLOW_ACT_AS") });
    const open = await one("hosted", healthy({}, { ...hosted, GUSTWORK_SANDBOX_EGRESS: "open" }));
    expect(open).toMatchObject({ status: "fail", detail: expect.stringContaining("GUSTWORK_SANDBOX_EGRESS=open") });
    expect((await one("hosted", healthy({}, { ...hosted, GUSTWORK_TRUSTED_PROXIES: undefined }))).status).toBe("warn");
    const noTerms = await one("hosted", healthy({}, { ...hosted, GUSTWORK_TERMS_URL: undefined }));
    expect(noTerms).toMatchObject({ status: "warn", detail: expect.stringContaining("GUSTWORK_TERMS_URL is not set"), fix: expect.stringContaining("docs/legal/README.md") });
    // Neither setting: both warnings show, the security one first.
    const neither = await one("hosted", healthy({}, { ...hosted, GUSTWORK_TRUSTED_PROXIES: undefined, GUSTWORK_TERMS_URL: undefined }));
    expect(neither.status).toBe("warn");
    expect(neither.detail).toMatch(/^GUSTWORK_TRUSTED_PROXIES is not set.*GUSTWORK_TERMS_URL is not set/s);
    expect(neither.fix).toMatch(/docs\/security\.md.*docs\/legal\/README\.md/s);
    // Self-hosted installs may set both; the egress check still warns about open egress.
    expect((await one("hosted", healthy({}, { GUSTWORK_ALLOW_ACT_AS: "1" }))).status).toBe("skip");
  });

  it("on hosted, fails with the install-wide Slack and tracker variables", async () => {
    const hosted = { GUSTWORK_HOSTED: "1", GUSTWORK_HOSTED_DOMAIN: "gustwork.example", GUSTWORK_KMS_URL: "https://vault.test/v1/transit", GUSTWORK_KMS_TOKEN: "t", GUSTWORK_TRUSTED_PROXIES: "1", ...TERMS };
    const slack = await one("hosted", healthy({}, { ...hosted, GUSTWORK_SLACK_BOT_TOKEN: "xoxb-1" }));
    expect(slack).toMatchObject({ status: "fail", detail: expect.stringContaining("GUSTWORK_SLACK_BOT_TOKEN"), fix: expect.stringContaining("GUSTWORK_SLACK_*") });
    expect((await one("hosted", healthy({}, { ...hosted, GUSTWORK_JIRA_URL: "https://jira.example" }))).status).toBe("fail");
    expect((await one("hosted", healthy({}, { GUSTWORK_SLACK_BOT_TOKEN: "xoxb-1" }))).status).toBe("skip");
  });

  it("on hosted, where the worker runs, fails with sandboxes that share a kernel", async () => {
    const hosted = { GUSTWORK_HOSTED: "1", GUSTWORK_HOSTED_DOMAIN: "gustwork.example", GUSTWORK_KMS_URL: "https://vault.test/v1/transit", GUSTWORK_KMS_TOKEN: "t", GUSTWORK_TRUSTED_PROXIES: "1", ...TERMS };
    const worker = (env: Record<string, string>) => one("hosted", { ...healthy({}, { ...hosted, ...env }), worker: true });
    expect(await worker({})).toMatchObject({ status: "fail", detail: expect.stringContaining("which means docker"), fix: expect.stringContaining("GUSTWORK_FIRECRACKER_JAILER") });
    expect(await worker({ GUSTWORK_SANDBOX_PROVIDER: "docker" })).toMatchObject({ status: "fail", detail: expect.stringContaining("The worker refuses to start") });
    expect((await worker({ GUSTWORK_SANDBOX_PROVIDER: "firecracker" })).status).toBe("fail");
    expect((await worker({ GUSTWORK_SANDBOX_PROVIDER: "firecracker", GUSTWORK_FIRECRACKER_JAILER: "jailer" })).status).toBe("ok");
    expect((await worker({ GUSTWORK_SANDBOX_PROVIDER: "kubernetes" })).status).toBe("fail");
    expect((await worker({ GUSTWORK_SANDBOX_PROVIDER: "kubernetes", GUSTWORK_K8S_RUNTIME_CLASS: "gvisor" })).status).toBe("ok");
    // Elsewhere (the web app's environment) the sandbox settings are not this process's to judge.
    expect((await one("hosted", healthy({}, hosted))).status).toBe("ok");
  });

  it("warns when egress is open and when GitHub uses a personal token", async () => {
    expect((await one("egress", healthy({}, { GUSTWORK_SANDBOX_EGRESS: "open" }))).status).toBe("warn");
    expect((await one("github", healthy({ github: async () => ({ kind: "token", api: "https://api.github.com", token: "ghp_x" }) }))).status).toBe("warn");
  });

  it("warns when the GitHub App is installed nowhere, and fails when GitHub rejects it or its key is unusable", async () => {
    const none = (async (input: string | URL | Request) => (String(input).includes("/installations") ? json([]) : json({ slug: "gustwork-acme", html_url: "https://github.com/apps/gustwork-acme" }))) as typeof fetch;
    const c = await one("github", healthy({ fetch: none }));
    expect(c.status).toBe("warn");
    expect(c.fix).toContain("https://github.com/apps/gustwork-acme/installations/new");
    const rejected = (async () => json({ message: "bad" }, 401)) as typeof fetch;
    expect((await one("github", healthy({ fetch: rejected }))).status).toBe("fail");
    expect(await one("github", healthy({ github: async () => null }))).toMatchObject({ status: "fail", fix: expect.stringContaining("Admin → Setup") });
    const badKey = await one("github", healthy({ github: async () => Promise.reject(new Error("GITHUB_APP_ID is set but GITHUB_APP_PRIVATE_KEY and GITHUB_APP_PRIVATE_KEY_PATH are not")) }));
    expect(badKey).toMatchObject({ status: "fail", detail: expect.stringContaining("GITHUB_APP_PRIVATE_KEY") });
  });

  it("fails when an organization's IP allow list keeps this server out, which GitHub only says to an installation token", async () => {
    const message = "Although you appear to have the correct authorization credentials, the `acme` organization has an IP allow list enabled, and your IP address is not permitted to access this resource.";
    const asked: string[] = [];
    const github = (refuse: (token: string) => Response) =>
      healthy({
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          if (url.startsWith("https://api.github.com/")) asked.push(`${init?.method ?? "GET"} ${url.slice("https://api.github.com".length)}`);
          if (url.endsWith("/app")) return json({ slug: "gustwork-acme", html_url: "https://github.com/apps/gustwork-acme" });
          if (url.includes("/app/installations?")) return json([{ id: 1 }, { id: 2 }]);
          const minted = /\/app\/installations\/(\d+)\/access_tokens$/.exec(url);
          if (minted) return json({ token: `t${minted[1]}` }, 201);
          if (url.includes("/installation/repositories")) return refuse(new Headers(init?.headers).get("authorization")!.replace("Bearer ", ""));
          return json({ ok: true });
        }) as typeof fetch,
      });
    const c = await one("github", github((token) => (token === "t2" ? json({ message }, 403) : json({ total_count: 1, repositories: [] }))));
    expect(c).toMatchObject({ status: "fail", detail: "gustwork-acme is installed on 2 accounts, but GitHub turns this server away from one of them." });
    expect(c.fix).toMatch(/the acme organization has an IP allow list.*adds the public IP address/);
    expect(asked).toContain("GET /installation/repositories?per_page=1");
    // Any other answer says nothing about an allow list, and the check stays what it was.
    expect(await one("github", github(() => json({ message: "Server Error" }, 500)))).toMatchObject({ status: "ok", detail: "gustwork-acme is installed on 2 accounts." });
    expect((await one("github", github(() => json({ total_count: 1, repositories: [] })))).status).toBe("ok");
  });

  it("names the provider whose key was rejected, without printing the key", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).startsWith("https://api.anthropic.com")) return json({ slug: "a" });
      seen.push({ url: String(input), headers: init?.headers as Record<string, string> });
      return json({}, 401);
    }) as typeof fetch;
    const c = await one("models", healthy({ fetch: fetchImpl }));
    expect(c).toMatchObject({ status: "fail", detail: "Anthropic: the API key was rejected (401)", failedProviders: [{ id: "p1", problem: "the API key was rejected (401)" }] });
    expect(seen[0]).toMatchObject({ url: "https://api.anthropic.com/v1/models", headers: { "x-api-key": "sk-test" } });
    expect(JSON.stringify(c)).not.toContain("sk-test");
    const noProviders: DoctorContext["query"] = async <T>() => [] as T[];
    expect((await one("models", healthy({ query: noProviders }))).status).toBe("warn");
  });

  describe("what a provider's key is used for (gustwork#408)", () => {
    const HOW = 'Use "Test connection" under Admin → Models.';
    const CLOUD = `not checked, because this check doesn't sign in to a cloud. ${HOW}`;
    type Row = { id: string; kind: string; name: string; protocol: string; base_url: string; api_key_enc: string | null; organization_id: string };
    const provider = (over: Partial<Row>): Row => ({ id: over.name!, kind: "api", name: "", protocol: "openai", base_url: "https://models.test/v1", api_key_enc: "enc", organization_id: "o", ...over });
    /** The models check on these providers, and every request it sent to one. */
    const check = async (rows: Row[], answer: () => Response, secret = "sk-test") => {
      const sent: string[] = [];
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        if (!String(input).startsWith("https://models.test")) return json({ slug: "a" });
        sent.push(`${String(input)} ${JSON.stringify(init?.headers)}`);
        return answer();
      }) as typeof fetch;
      return { ...(await one("models", healthy({ fetch: fetchImpl, query: async <T>() => rows as T[], decrypt: async () => secret }))), sent };
    };

    it("never sends a cloud's secret, and says that it checked nothing", async () => {
      const clouds = [provider({ kind: "bedrock", name: "AWS", protocol: "anthropic" }), provider({ kind: "vertex", name: "Google" }), provider({ kind: "azure_openai", name: "Azure" })];
      const c = await check(clouds, () => json({}, 404), "the-secret-access-key");
      expect(c).toMatchObject({ status: "skip", detail: `AWS, Google, Azure: ${CLOUD}`, sent: [] });
      // Next to a provider that can be checked, that one decides.
      const both = await check([provider({ name: "OpenAI" }), clouds[0]!], () => json({ data: [] }));
      expect(both).toMatchObject({ status: "ok", detail: `OpenAI: reachable with the saved key. AWS: ${CLOUD}` });
      expect(both.sent).toHaveLength(1);
      // A secret that can't be read stops runs on a cloud as well.
      const query = async <T>() => clouds.slice(0, 1) as T[];
      expect(await one("models", healthy({ query, decrypt: async () => Promise.reject(new Error("no such key")) }))).toMatchObject({ status: "fail", failedProviders: [{ id: "AWS", problem: "no such key" }] });
    });

    it("doesn't take any answer for an accepted key", async () => {
      expect(await check([provider({ name: "Local" })], () => json({}, 404))).toMatchObject({ status: "ok", detail: `Local (404): answers, but not with a list of models, so this can't tell whether the key works. ${HOW}` });
      // Runs don't follow a redirect, so this provider can't serve one.
      expect(await check([provider({ name: "Moved" })], () => new Response(null, { status: 308, headers: { location: "https://elsewhere.test" } }))).toMatchObject({ status: "fail", detail: "Moved: it redirects to another address (308)" });
    });

    it("says when a key was saved with another GUSTWORK_SECRET_KEY, in the words a run uses (gustwork#410)", async () => {
      const rows = [provider({ name: "Anthropic", api_key_enc: "old" }), provider({ name: "OpenAI" })];
      const context = (status: number) =>
        healthy({
          query: async <T>() => rows as T[],
          fetch: (async () => json({ data: [] }, status)) as typeof fetch,
          decrypt: async (payload) => (payload === "old" ? Promise.reject(new WrongSecretKeyError()) : "sk-test"),
        });
      const problem = "its saved key can't be decrypted with this install's GUSTWORK_SECRET_KEY";
      const only = await one("models", context(200));
      expect(only).toMatchObject({ status: "fail", detail: `Anthropic: ${problem}`, fix: expect.stringMatching(new RegExp(`^${ROTATE.source}`)), failedProviders: [{ id: "Anthropic", problem }] });
      // Next to a provider with a problem of its own, there is something to do for both.
      expect(await one("models", context(401))).toMatchObject({ detail: `Anthropic: ${problem}; OpenAI: the API key was rejected (401)`, fix: expect.stringMatching(new RegExp(`^Fix the base URL or API key under Admin → Models\\. .*${ROTATE.source}`)) });
    });

    it("never prints a key that can't be sent, as Node's own error does", async () => {
      const c = await check([provider({ name: "OpenAI" })], () => json({ data: [] }), "sk-first-line\n# second line");
      expect(c).toMatchObject({ status: "fail", detail: "OpenAI: its API key has a line break or another character in it that a request can't carry", sent: [] });
    });
  });

  it("checks the public address: skipped on localhost, failing when it does not answer, a warning without a webhook secret", async () => {
    expect((await one("webhooks", healthy({ publicUrl: async () => "http://localhost:3000" }))).status).toBe("skip");
    const down = (async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    }) as typeof fetch;
    const c = await one("webhooks", healthy({ fetch: down }));
    expect(c).toMatchObject({ status: "fail", detail: "Can't reach https://gustwork.example.com: fetch failed: ENOTFOUND" });
    expect(c.fix).toContain("gustwork.example.com");
    expect((await one("webhooks", healthy({ webhookSecret: async () => false }, { GUSTWORK_GITHUB_POLL_MINUTES: "off" }))).status).toBe("warn");
    expect((await one("webhooks", healthy())).detail).toContain("https://gustwork.example.com/api/webhooks/github");
  });

  it("says GitHub is asked for events when the App from setup has no webhook, unless that is turned off", async () => {
    const app = { webhookSecret: async () => false, github: async () => ({ kind: "app" as const, source: "database" as const, api: "https://api.github.com", jwt: () => "jwt" }) };
    expect(await one("webhooks", healthy(app))).toMatchObject({ status: "ok", detail: expect.stringContaining("asks GitHub for new events every few minutes") });
    expect((await one("webhooks", healthy(app, { GUSTWORK_GITHUB_POLL_MINUTES: "off" }))).status).toBe("warn");
  });

  // Behind NAT, or with a name only other machines know, everybody but the server can open it (gustwork#420).
  it("warns, and doesn't fail, when only this server can't open an address that answers on it", async () => {
    const broken = (code: string) =>
      (async () => {
        throw Object.assign(new TypeError("fetch failed"), { cause: { code } });
      }) as typeof fetch;
    const asked: string[] = [];
    const here = (code: string, over: Partial<DoctorContext> = {}, env = {}) =>
      one("webhooks", healthy({ fetch: broken(code), answersHere: async (url) => (asked.push(url), true), ...over }, env));

    const c = await here("ETIMEDOUT");
    expect(c).toMatchObject({ status: "warn", detail: "https://gustwork.example.com answers when this server asks itself, but can't be opened by its name from here: fetch failed: ETIMEDOUT" });
    expect(c.fix).toMatch(/^If people can open it, nothing is wrong: .+ If they can't, check that DNS for gustwork\.example\.com points at this server/);
    expect(asked).toEqual(["https://gustwork.example.com"]);
    // What has to be done comes first.
    expect((await here("ETIMEDOUT", { webhookSecret: async () => false }, { GUSTWORK_GITHUB_POLL_MINUTES: "off" })).detail).toBe("https://gustwork.example.com answers when this server asks itself, but no webhook secret is set, so GitHub events are refused.");
    expect((await here("ETIMEDOUT", { answersHere: async () => false })).status).toBe("fail");
    expect((await here("ETIMEDOUT", { answersHere: async () => Promise.reject(new Error("no caddy")) })).status).toBe("fail");

    // The installer's --tls internal and --tls-cert: an authority that browsers trust, and Gustwork's containers don't.
    expect(await here("SELF_SIGNED_CERT_IN_CHAIN", {}, { GUSTWORK_TLS: "internal" })).toMatchObject({
      status: "ok",
      detail: "https://gustwork.example.com is reachable, with a certificate from your own authority; GitHub delivers webhooks to https://gustwork.example.com/api/webhooks/github.",
    });
    // Without one of those it is not expected, for example from a proxy that opens HTTPS.
    expect((await here("SELF_SIGNED_CERT_IN_CHAIN")).status).toBe("warn");
    expect((await here("CERT_HAS_EXPIRED", { answersHere: async () => false }, { GUSTWORK_TLS: "files" })).status).toBe("fail");
  });

  it.skipIf(spawnSync("openssl", ["version"]).status !== 0)("asks this server's Caddy for the address by name, and trusts an authority of your own only when there is one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gustwork-doctor-"));
    const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=gustwork.corp.internal", "-keyout", key, "-out", cert], { stdio: "ignore" });
    const seen: unknown[] = [];
    let status = 200;
    const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
      seen.push([(req.socket as TLSSocket).servername, req.headers.host, req.url]);
      res.writeHead(status).end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const at = { host: "127.0.0.1", port: (server.address() as AddressInfo).port };
    try {
      expect(await askCaddy("https://gustwork.corp.internal", true, at)).toBe(true);
      expect(seen).toEqual([["gustwork.corp.internal", "gustwork.corp.internal", "/api/health"]]);
      expect(await askCaddy("https://gustwork.corp.internal", false, at)).toBe(false);
      status = 502;
      expect(await askCaddy("https://gustwork.corp.internal", true, at)).toBe(false);
    } finally {
      server.close();
      rmSync(dir, { recursive: true });
    }
    // Nothing listens there any more.
    expect(await askCaddy("https://gustwork.corp.internal", true, at)).toBe(false);

    // Only where the installer put Caddy in front of this address.
    const context = (env: Record<string, string>) => systemContext({} as Parameters<typeof systemContext>[0], env).answersHere!;
    expect(await context({})("https://gustwork.corp.internal")).toBe(false);
    expect(await context({ GUSTWORK_DOMAIN: "localhost" })("http://localhost")).toBe(false);
    expect(await context({ GUSTWORK_DOMAIN: "gustwork.corp.internal" })("https://words-words.trycloudflare.com")).toBe(false);
    expect(await context({ GUSTWORK_DOMAIN: "gustwork.corp.internal", KUBERNETES_SERVICE_HOST: "10.96.0.1" })("https://gustwork.corp.internal")).toBe(false);
  });

  it("checks every code host's webhook secret when there are several (gustwork#212)", async () => {
    const both = (gitlab: boolean) => healthy({ webhookSecrets: async () => [{ kind: "app", ok: true }, { kind: "gitlab", ok: gitlab }] });
    const missing = await one("webhooks", both(false));
    expect(missing).toMatchObject({ status: "warn", detail: expect.stringContaining("no webhook secret is set for GitLab") });
    expect(missing.fix).toContain("GITLAB_WEBHOOK_SECRET");
    const fine = await one("webhooks", both(true));
    expect(fine.status).toBe("ok");
    expect(fine.detail).toContain("GitHub delivers to https://gustwork.example.com/api/webhooks/github");
    expect(fine.detail).toContain("GitLab delivers to https://gustwork.example.com/api/webhooks/gitlab");
    // One host: the single secret decides, as before.
    expect((await one("webhooks", healthy({ webhookSecrets: async () => [{ kind: "gitlab", ok: true }], webhookSecret: async () => false }, { GUSTWORK_GITHUB_POLL_MINUTES: "off" }))).status).toBe("warn");
  });

  it("warns below 10 GB of free disk", async () => {
    expect(await one("disk", healthy({ disk: async () => ({ free: 6 * GB, total: 40 * GB }) }))).toMatchObject({ status: "warn", detail: "6.0 GB free of 40 GB." });
  });

  it("in a Pod, gives fixes for the Helm chart instead of a Docker Compose server", async () => {
    // What the kubelet sets in every container, and the chart on its workers.
    const pod = { KUBERNETES_SERVICE_HOST: "10.96.0.1", GUSTWORK_SANDBOX_PROVIDER: "kubernetes" };
    const down = (async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    }) as typeof fetch;
    const none: DoctorContext["query"] = async <T>(sql: string) => (sql.includes("from sandbox_workers") ? [] : [{ v: "17.2" }]) as T[];
    const broken: [string, DoctorContext, RegExp][] = [
      ["webhooks", healthy({ publicUrl: async () => "http://gustwork.internal" }, pod), /ingress\.tls/],
      ["webhooks", healthy({ fetch: down }, pod), /Ingress or Gateway/],
      ["webhooks", healthy({ publicUrl: async () => null }, pod), /`host` in the chart's values/],
      ["webhooks", healthy({ publicUrl: async () => "http://localhost:3000" }, pod), /`ingress` or `httpRoute`/],
      ["smtp", healthy({}, pod), /chart's Secret/],
      ["smtp", healthy({ reachable: async () => false }, { ...pod, GUSTWORK_SMTP_URL: "smtp://mail.internal" }), /NetworkPolicies/],
      ["disk", healthy({ disk: async () => ({ free: 1 * GB, total: 40 * GB }) }, pod), /worker Pod's own filesystem/],
      ["secret_key", healthy({}, { ...pod, GUSTWORK_SECRET_KEY: undefined }), /chart's Secret/],
      ["database", healthy({ query: async () => Promise.reject(new Error("ECONNREFUSED")) }, pod), /chart's Secret/],
      ["migrations", healthy({ schema: async () => ({ applied: [], pending: ["0000_a"], unknown: [] }) }, pod), /helm upgrade/],
      ["worker", healthy({ query: none }, pod), /kubectl logs/],
      ["egress", healthy({}, { ...pod, GUSTWORK_SANDBOX_EGRESS: "open" }), /sandbox\.egress/],
      ["egress", healthy({ reachable: async () => false }, pod), /kubectl exec/],
      ["github", healthy({ github: async () => ({ kind: "token", api: "https://api.github.com", token: "t" }) }, pod), /chart's Secret/],
    ];
    for (const [id, ctx, expected] of broken) {
      const c = await one(id, ctx);
      expect(c.status, id).not.toBe("ok");
      expect(c.fix, id).toMatch(expected);
      // Nothing of a one-server install: no .env, Docker, Compose, installer or Caddy, and no "open to the internet".
      expect(c.fix, id).not.toMatch(/\.env|docker|compose|gustwork install|caddy|open to the internet/i);
    }
  });

  it("keeps the Docker Compose fixes outside a Pod, also with sandboxes on a cluster", async () => {
    const env = { GUSTWORK_SANDBOX_PROVIDER: "kubernetes" };
    expect((await one("smtp", healthy({}, env))).fix).toContain("in .env");
    expect((await one("disk", healthy({ disk: async () => ({ free: 1 * GB, total: 40 * GB }) }, env))).fix).toContain("docker system prune");
    expect((await one("webhooks", healthy({ publicUrl: async () => "http://gustwork.internal" }, env))).fix).toContain("gustwork install");
  });

  it("turns a check that throws into a failed check", async () => {
    const checks = await runDoctor(healthy(), [{ id: "x", title: "X", run: async () => Promise.reject(new Error("boom")) }]);
    expect(checks[0]).toMatchObject({ status: "fail", detail: "The check itself failed: boom" });
  });

  it("prints fixes under the checks that need them", () => {
    const text = formatReport([
      { id: "a", title: "Database", status: "ok", detail: "Connected." },
      { id: "b", title: "Docker", status: "fail", detail: "No answer.", fix: "Start Docker." },
    ]);
    expect(text).toBe("ok    Database  Connected.\nFAIL  Docker    No answer.\n                Fix: Start Docker.\n\n1 failed.");
  });
});

describe("gustwork doctor with more than one code host (gustwork#212)", () => {
  const both = (gitlabStatus: number, extra: Partial<DoctorContext> = {}) =>
    healthy({
      otherCodeHosts: async () => [{ kind: "gitlab", source: "database", web: "https://gitlab.acme.com", token: "glpat-x" }],
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/app")) return json({ slug: "gustwork-acme", html_url: "https://github.com/apps/gustwork-acme" });
        if (url.includes("/app/installations")) return json([{ id: 1 }]);
        if (url === "https://gitlab.acme.com/api/v4/user") return json({ username: "group_7_bot" }, gitlabStatus);
        if (url.endsWith("/personal_access_tokens/self")) return json({ scopes: ["api", "write_repository"] });
        return json({ ok: true });
      }) as typeof fetch,
      ...extra,
    });

  it("checks every connection and names each host", async () => {
    const c = await one("github", both(200));
    expect(c.status).toBe("ok");
    expect(c.detail).toMatch(/^GitHub: gustwork-acme is installed on 1 account\. GitLab: Connected to GitLab/);
  });
  it("fails when one host fails, even with the default one working", async () => {
    const c = await one("github", both(401));
    expect(c.status).toBe("fail");
    expect(c.fix).toMatch(/^GitLab: /);
  });
  it("reports a host whose settings can't be used", async () => {
    const c = await one("github", healthy({ otherCodeHosts: async () => [{ kind: "azure-devops", error: "no organization" }] }));
    expect(c.status).toBe("fail");
    expect(c.detail).toContain("Azure DevOps: The settings can't be used: no organization");
  });
});
