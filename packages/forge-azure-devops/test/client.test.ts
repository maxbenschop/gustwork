import { RepoUnreachable } from "@gustwork/core";
import { describe, expect, it } from "vitest";
import { AzureDevOpsClient, fileDiff, readZip, resolveAzureDevOps, writeZip } from "../src/index";

type Call = { url: string; init: RequestInit };
function recorder(answer: (url: string, init: RequestInit) => Response) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return answer(String(input), init);
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const header = (c: Call, name: string) => (c.init.headers as Record<string, string>)[name];

describe("signing in", () => {
  it("sends a personal access token as basic authentication", async () => {
    const { calls, fetch } = recorder(() => json({ authenticatedUser: { id: "ABC", providerDisplayName: "Gustwork" } }));
    const client = new AzureDevOpsClient({ organization: "acme", auth: { kind: "pat", token: "secret" }, fetch });
    expect(await client.identity()).toEqual({ id: "abc", name: "Gustwork" });
    expect(header(calls[0]!, "authorization")).toBe(`Basic ${Buffer.from(":secret").toString("base64")}`);
    expect(header(calls[0]!, "x-tfs-fedauthredirect")).toBe("Suppress");
  });

  it("mints an Entra token for a service principal once, and renews it before it runs out", async () => {
    let now = 1_000_000;
    let minted = 0;
    const { calls, fetch } = recorder((url) => (url.includes("login.microsoftonline.com") ? json({ access_token: `tok${++minted}`, expires_in: 3600 }) : json({ value: [] })));
    const client = new AzureDevOpsClient({ organization: "acme", auth: { kind: "service-principal", tenantId: "t1", clientId: "c1", clientSecret: "s1" }, fetch, now: () => now });
    await Promise.all([client.json("acme/P/r", "GET", "/acme/_apis/projects"), client.json("acme/P/r", "GET", "/acme/_apis/projects")]);
    const token = calls.filter((c) => c.url.includes("login.microsoftonline.com"));
    expect(token).toHaveLength(1);
    expect(token[0]!.url).toBe("https://login.microsoftonline.com/t1/oauth2/v2.0/token");
    const form = new URLSearchParams(String(token[0]!.init.body));
    expect(form.get("grant_type")).toBe("client_credentials");
    expect(form.get("scope")).toBe("499b84ac-1321-427f-aa17-267ca6975798/.default");
    expect(header(calls.at(-1)!, "authorization")).toBe("Bearer tok1");
    now += 56 * 60_000; // within five minutes of expiry
    await client.json("acme/P/r", "GET", "/acme/_apis/projects");
    expect(header(calls.at(-1)!, "authorization")).toBe("Bearer tok2");
  });

  it("asks a managed identity endpoint, or the instance metadata service", async () => {
    const { calls, fetch } = recorder(() => json({ access_token: "mi", expires_on: String(Math.floor(Date.now() / 1000) + 3600) }));
    await new AzureDevOpsClient({ organization: "acme", auth: { kind: "managed-identity", endpoint: { url: "http://localhost:42/msi/token", header: "h" } }, fetch }).authorization();
    expect(calls[0]!.url).toMatch(/^http:\/\/localhost:42\/msi\/token\?api-version=2019-08-01&resource=499b84ac/);
    expect(header(calls[0]!, "x-identity-header")).toBe("h");
    await new AzureDevOpsClient({ organization: "acme", auth: { kind: "managed-identity", clientId: "uami" }, fetch }).authorization();
    expect(calls[1]!.url).toMatch(/^http:\/\/169\.254\.169\.254\/metadata\/identity\/oauth2\/token\?.*client_id=uami/);
    expect(header(calls[1]!, "metadata")).toBe("true");
  });

  it("says why Entra refused", async () => {
    const { fetch } = recorder(() => json({ error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret provided.\nTrace ID: x" }, 401));
    const client = new AzureDevOpsClient({ organization: "acme", auth: { kind: "service-principal", tenantId: "t", clientId: "c", clientSecret: "bad" }, fetch });
    await expect(client.authorization()).rejects.toThrow(/service principal\): AADSTS7000215: Invalid client secret provided\.$/);
  });

  it("treats a sign-in page as a refused credential", async () => {
    const { fetch } = recorder(() => new Response("<html>Sign in</html>", { status: 203, headers: { "content-type": "text/html" } }));
    const client = new AzureDevOpsClient({ organization: "acme", auth: { kind: "pat", token: "x" }, fetch });
    await expect(client.json("acme/P/r", "GET", "/acme/_apis/projects")).rejects.toMatchObject({ status: 401 });
  });

  it("answers RepoUnreachable for a repository it can't see", async () => {
    const { fetch } = recorder(() => json({ message: "TF401019: The Git repository with name or identifier nope does not exist or you do not have permissions." }, 404));
    const client = new AzureDevOpsClient({ organization: "acme", auth: { kind: "pat", token: "x" }, fetch });
    await expect(client.json("acme/P/nope", "GET", "/acme/P/_apis/git/repositories/nope")).rejects.toBeInstanceOf(RepoUnreachable);
  });

  it("never sends the credential to another host", async () => {
    const { calls, fetch } = recorder(() => json({}));
    const client = new AzureDevOpsClient({ organization: "acme", auth: { kind: "pat", token: "x" }, fetch });
    await expect(client.request("GET", "https://evil.example/acme/_apis")).rejects.toThrow(/refusing/);
    await expect(client.request("GET", "https://dev.azure.com.evil.example/acme")).rejects.toThrow(/refusing/);
    await client.request("GET", "https://vssps.dev.azure.com/acme/_apis/identities");
    expect(calls).toHaveLength(1);
  });
});

describe("resolveAzureDevOps", () => {
  it("prefers the environment, and keeps one client per connection", () => {
    const cache = new Map();
    const env = { AZURE_DEVOPS_ORG: "https://dev.azure.com/acme/", AZURE_DEVOPS_TOKEN: "pat" };
    const a = resolveAzureDevOps(env, { webUrl: "https://dev.azure.com", organization: "other", authKind: "pat", tenantId: null, clientId: null, secret: "y" }, cache);
    expect(a).toMatchObject({ source: "env", web: "https://dev.azure.com", organization: "acme" });
    expect(resolveAzureDevOps(env, null, cache)!.client).toBe(a!.client);
    expect(resolveAzureDevOps({}, null)).toBeNull();
    expect(resolveAzureDevOps({}, { webUrl: "https://ado.acme.com/tfs/", organization: "DefaultCollection", authKind: "pat", tenantId: null, clientId: null, secret: "y" })).toMatchObject({ source: "database", web: "https://ado.acme.com/tfs" });
  });
});

describe("fileDiff", () => {
  it("writes git's unified diff with counts", () => {
    const d = fileDiff("a.ts", "one\ntwo\nthree\n", "one\nTWO\nthree\nfour\n");
    expect(d).toMatchObject({ additions: 2, deletions: 1 });
    expect(d.text).toBe(["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1,3 +1,4 @@", " one", "-two", "+TWO", " three", "+four", ""].join("\n"));
  });
  it("handles added, removed, renamed and binary files", () => {
    expect(fileDiff("n.ts", undefined, "x\n").text).toContain("new file mode 100644\n--- /dev/null\n+++ b/n.ts\n@@ -0,0 +1 @@\n+x");
    expect(fileDiff("o.ts", "x\n", undefined)).toMatchObject({ deletions: 1, additions: 0 });
    expect(fileDiff("b.ts", "x\n", "x\n", "a.ts").text).toContain("rename from a.ts\nrename to b.ts");
    expect(fileDiff("i.png", "a\0b", "a\0c").text).toContain("Binary files a/i.png and b/i.png differ");
    expect(fileDiff("same.ts", "x\n", "x\n").text).toBe("");
  });
});

describe("zip", () => {
  it("reads what it writes, leaving out files over the limit", () => {
    const zip = writeZip({ "README.md": "hello", "src/big.ts": "x".repeat(5000) });
    const entries = [...readZip(zip, { maxFileBytes: 1000 })];
    expect(entries.map((e) => [e.path, e.size])).toEqual([
      ["README.md", 5],
      ["src/big.ts", 5000],
    ]);
    expect(new TextDecoder().decode(entries[0]!.bytes)).toBe("hello");
    expect(entries[1]!.bytes).toBeUndefined();
  });
});
