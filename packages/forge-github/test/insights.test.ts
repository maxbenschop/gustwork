import { describe, expect, it } from "vitest";
import { GitHubForge, TokenAuth } from "../src/index";

const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });

describe("GitHubForge insights", () => {
  it("lists every file on a ref from one recursive tree request", async () => {
    const paths: string[] = [];
    const forge = new GitHubForge(new TokenAuth("t"), {
      fetch: (async (url: string) => {
        paths.push(url.replace("https://api.github.com", ""));
        return json({ tree: [{ path: "src", type: "tree" }, { path: "src/a.ts", type: "blob" }, { path: "AGENTS.md", type: "blob" }] });
      }) as typeof fetch,
    });
    expect(await forge.listFiles({ repo: "acme/api", ref: "release/1.0" })).toEqual(["src/a.ts", "AGENTS.md"]);
    expect(paths).toEqual(["/repos/acme/api/git/trees/release%2F1.0?recursive=1"]);
  });

  it("reads one file's text from the contents API", async () => {
    const forge = new GitHubForge(new TokenAuth("t"), {
      fetch: (async (url: string) => {
        expect(url).toBe("https://api.github.com/repos/acme/api/contents/.github/workflows/ci.yml?ref=main");
        return json({ encoding: "base64", content: Buffer.from("run: pnpm typecheck").toString("base64") });
      }) as typeof fetch,
    });
    expect(await forge.readFile({ repo: "acme/api", ref: "main", path: ".github/workflows/ci.yml" })).toBe("run: pnpm typecheck");
  });

  it("reads recent commits and every check run on each, re-runs included", async () => {
    const paths: string[] = [];
    const forge = new GitHubForge(new TokenAuth("t"), {
      fetch: (async (url: string) => {
        const path = url.replace("https://api.github.com", "");
        paths.push(path);
        if (path.startsWith("/repos/acme/api/commits?")) return json([{ sha: "a1" }, { sha: "b2" }]);
        const sha = /commits\/(\w+)\/check-runs/.exec(path)![1];
        return json({
          check_runs:
            sha === "a1"
              ? [
                  { name: "test", conclusion: "failure", started_at: "2026-12-01T10:00:00Z", completed_at: "2026-12-01T10:05:00Z" },
                  { name: "test", conclusion: "success", started_at: "2026-12-01T10:10:00Z", completed_at: "2026-12-01T10:15:00Z" },
                ]
              : [],
        });
      }) as typeof fetch,
    });
    const history = await forge.checkHistory({ repo: "acme/api", branch: "main", limit: 2 });
    expect(paths).toEqual(["/repos/acme/api/commits?sha=main&per_page=2", "/repos/acme/api/commits/a1/check-runs?filter=all&per_page=100", "/repos/acme/api/commits/b2/check-runs?filter=all&per_page=100"]);
    expect(history).toEqual([
      {
        sha: "a1",
        checks: [
          { name: "test", conclusion: "failure", startedAt: "2026-12-01T10:00:00Z", completedAt: "2026-12-01T10:05:00Z" },
          { name: "test", conclusion: "success", startedAt: "2026-12-01T10:10:00Z", completedAt: "2026-12-01T10:15:00Z" },
        ],
      },
      { sha: "b2", checks: [] },
    ]);
  });
});
