import { generateKeyPairSync } from "node:crypto";
import { isPageLevelError, readAllDocs } from "@gustwork/core";
import { describe, expect, it } from "vitest";
import { docTitle, GitHubApp, GitHubDocsConnector, READ_ONLY_PERMISSIONS, TokenAuth, type GitHubAuth } from "../src/index";

const b64 = (s: string) => Buffer.from(s).toString("base64");

/** A fake GitHub API serving one repository tree and its blobs. */
function fakeRepo(files: Record<string, string>, opts: { status?: number; sizes?: Record<string, number>; truncated?: boolean } = {}) {
  const calls: { path: string; auth: string }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://api.github.com", "");
    calls.push({ path, auth: String((init.headers as Record<string, string>).authorization) });
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
    if (opts.status) return json(opts.status, { message: "nope" });
    if (path === "/repos/acme/handbook/git/trees/main?recursive=1") {
      return json(200, {
        truncated: opts.truncated ?? false,
        tree: [
          { path: "docs", type: "tree", sha: "t1" },
          ...Object.keys(files).map((p) => ({ path: p, type: "blob", sha: `sha-${p}`, size: opts.sizes?.[p] ?? files[p]!.length })),
        ],
      });
    }
    const blob = /^\/repos\/acme\/handbook\/git\/blobs\/sha-(.+)$/.exec(path);
    if (blob) return json(200, { content: b64(files[blob[1]!]!), encoding: "base64" });
    return json(404, {});
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const collect = async (c: GitHubDocsConnector) => (await readAllDocs(c)).map(({ version: _, ...p }) => p);

describe("GitHubDocsConnector", () => {
  it("reads the Markdown and text files under the folder, with titles and links people can open", async () => {
    const gh = fakeRepo({
      "docs/adr/0001-queues.md": "# Use pg-boss for queues\n\nWe chose pg-boss.",
      "docs/runbooks/deploy.txt": "Deploy on Tuesdays.",
      "docs/logo.png": "binary",
      "src/index.ts": "code",
      "README.md": "# Outside the folder",
    });
    const c = new GitHubDocsConnector({ repo: "acme/handbook", path: "docs", ref: "main", auth: new TokenAuth("t"), fetch: gh.fetchImpl });
    const pages = await collect(c);
    expect(pages).toEqual([
      { uri: "docs/adr/0001-queues.md", title: "Use pg-boss for queues", url: "https://github.com/acme/handbook/blob/main/docs/adr/0001-queues.md", content: "# Use pg-boss for queues\n\nWe chose pg-boss." },
      { uri: "docs/runbooks/deploy.txt", title: "deploy", url: "https://github.com/acme/handbook/blob/main/docs/runbooks/deploy.txt", content: "Deploy on Tuesdays." },
    ]);
    expect(gh.calls.every((c) => c.auth === "Bearer t")).toBe(true);
  });

  it("versions each file by its blob sha, so an unchanged file needs no second fetch", async () => {
    const gh = fakeRepo({ "docs/a.md": "# A" });
    const c = new GitHubDocsConnector({ repo: "acme/handbook", path: "docs", ref: "main", auth: new TokenAuth("t"), fetch: gh.fetchImpl });
    const stubs = [];
    for await (const s of c.list()) stubs.push(s);
    expect(stubs).toEqual([{ uri: "docs/a.md", title: "a", url: "https://github.com/acme/handbook/blob/main/docs/a.md", version: "sha-docs/a.md" }]);
    expect(gh.calls.map((x) => x.path)).toEqual(["/repos/acme/handbook/git/trees/main?recursive=1"]);
  });

  it("calls an expired token an auth failure and a missing permission a permission failure", async () => {
    for (const [status, kind] of [[401, "auth"], [403, "permission"], [429, "rate_limit"]] as const) {
      const c = new GitHubDocsConnector({ repo: "acme/handbook", path: "", ref: "main", auth: new TokenAuth("t"), fetch: fakeRepo({}, { status }).fetchImpl });
      await expect(collect(c)).rejects.toMatchObject({ kind });
    }
  });

  it("doesn't blame the account when an IP allow list refused the server", async () => {
    const message = "Although you appear to have the correct authorization credentials, the `acme` organization has an IP allow list enabled, and your IP address is not permitted to access this resource.";
    const fetchImpl = (async () => Response.json({ message }, { status: 403 })) as unknown as typeof fetch;
    const c = new GitHubDocsConnector({ repo: "acme/handbook", path: "", ref: "main", auth: new TokenAuth("t"), fetch: fetchImpl });
    const err = await collect(c).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "other", message: expect.stringMatching(/^GitHub turned Gustwork away: the acme organization has an IP allow list/) });
    // A page an account can't read is skipped. Here every page would be, and dropped from the index although it's still there.
    expect(isPageLevelError(err)).toBe(false);
  });

  it("does not match a sibling folder that shares the prefix", async () => {
    const gh = fakeRepo({ "docs/a.md": "a", "docs-old/b.md": "b" });
    const c = new GitHubDocsConnector({ repo: "acme/handbook", path: "docs", ref: "main", auth: new TokenAuth("t"), fetch: gh.fetchImpl });
    expect((await collect(c)).map((p) => p.uri)).toEqual(["docs/a.md"]);
  });

  it("skips files too big to be docs", async () => {
    const gh = fakeRepo({ "a.md": "a", "dump.txt": "x" }, { sizes: { "dump.txt": 50_000_000 } });
    const c = new GitHubDocsConnector({ repo: "acme/handbook", path: "", ref: "main", auth: new TokenAuth("t"), fetch: gh.fetchImpl });
    expect((await collect(c)).map((p) => p.uri)).toEqual(["a.md"]);
  });

  it("says so when a large repository was only partly indexed", async () => {
    const files = Object.fromEntries(Array.from({ length: 1003 }, (_, i) => [`docs/p${i}.md`, `page ${i}`]));
    const gh = fakeRepo({ ...files, "docs/huge.md": "x" }, { truncated: true, sizes: { "docs/huge.md": 5_000_000 } });
    const c = new GitHubDocsConnector({ repo: "acme/handbook", path: "docs", ref: "main", auth: new TokenAuth("t"), fetch: gh.fetchImpl });
    expect(await collect(c)).toHaveLength(1000);
    expect(c.scope).toContain("Partly indexed: the repository is too large for GitHub to list in full.");
    expect(c.scope).toContain("Partly indexed: only the first 1000 of 1003 files.");
    expect(c.scope).toContain("Skipped 1 file over 1 MB.");
  });

  it("adds nothing to the scope when everything fit", async () => {
    const gh = fakeRepo({ "docs/a.md": "a" });
    const c = new GitHubDocsConnector({ repo: "acme/handbook", path: "docs", ref: "main", auth: new TokenAuth("t"), fetch: gh.fetchImpl });
    await collect(c);
    expect(c.scope).not.toContain("Partly");
  });

  it("records what it reads and with which credential", () => {
    const app: GitHubAuth = { kind: "app", token: async () => "x", invalidate: () => {} };
    expect(new GitHubDocsConnector({ repo: "acme/handbook", path: "docs/adr", ref: "main", auth: app }).scope).toBe(
      "Markdown and text files in docs/adr/ of acme/handbook at main, read with a read-only token from the Gustwork GitHub App's installation.",
    );
  });

  it("explains a repository the App can't read", async () => {
    const gh = fakeRepo({}, { status: 404 });
    const c = new GitHubDocsConnector({ repo: "acme/handbook", path: "", ref: "main", auth: new TokenAuth("t"), fetch: gh.fetchImpl });
    await expect(collect(c)).rejects.toMatchObject({ kind: "not_found", message: expect.stringMatching(/can't find it.*acme\/handbook at main/) });
  });

  it("refuses a folder outside the repository", () => {
    expect(() => new GitHubDocsConnector({ repo: "acme/handbook", path: "../x", ref: "main", auth: new TokenAuth("t") })).toThrow(/folder/);
  });
});

describe("docTitle", () => {
  it("prefers front matter, then the first heading, then the file name", () => {
    expect(docTitle("a/b.md", '---\ntitle: "Payouts"\n---\n# Other')).toBe("Payouts");
    expect(docTitle("a/b.md", "intro\n\n## Sub\n# Main title #\n")).toBe("Main title");
    expect(docTitle("a/retry-policy.md", "no heading\n\n---\ntitle: not front matter\n---")).toBe("retry-policy");
  });
});

describe("read-only installation tokens", () => {
  it("asks GitHub for contents:read only", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const bodies: unknown[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      if (url.endsWith("/installation")) return new Response(JSON.stringify({ id: 1 }));
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ token: "ghs_ro", expires_at: new Date(Date.now() + 3600_000).toISOString() }), { status: 201 });
    }) as typeof fetch;
    const app = new GitHubApp({ appId: "1", privateKey: privateKey.export({ type: "pkcs1", format: "pem" }).toString(), fetch: fetchImpl });
    expect(await app.session(READ_ONLY_PERMISSIONS).token("acme/handbook")).toBe("ghs_ro");
    expect(bodies).toEqual([{ repositories: ["handbook"], permissions: { contents: "read", metadata: "read" } }]);
  });
});
