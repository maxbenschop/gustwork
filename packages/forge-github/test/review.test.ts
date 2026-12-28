import { describe, expect, it } from "vitest";
import { GitHubForge, TokenAuth } from "../src/index";

/** A fake GitHub API that records calls and answers with a chosen status per call. */
function fake(respond: (method: string, path: string, body: unknown) => [number, unknown]) {
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://api.github.com", "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method!, path, body });
    const [status, data] = respond(init.method!, path, body);
    return new Response(JSON.stringify(data), { status });
  }) as typeof fetch;
  return { forge: new GitHubForge(new TokenAuth("ghp_x"), { fetch: fetchImpl }), calls };
}

describe("GitHubForge reviews", () => {
  it("posts line comments on the new side of the diff, with ranges", async () => {
    const gh = fake(() => [200, {}]);
    await gh.forge.postReview({
      repo: "acme/api",
      pr: 5,
      body: "summary",
      event: "REQUEST_CHANGES",
      commitId: "abc",
      comments: [
        { path: "a.ts", line: 3, body: "one" },
        { path: "a.ts", line: 9, startLine: 7, body: "range" },
      ],
    });
    expect(gh.calls).toEqual([
      {
        method: "POST",
        path: "/repos/acme/api/pulls/5/reviews",
        body: {
          body: "summary",
          event: "REQUEST_CHANGES",
          commit_id: "abc",
          comments: [
            { path: "a.ts", line: 3, side: "RIGHT", body: "one" },
            { path: "a.ts", line: 9, side: "RIGHT", start_line: 7, start_side: "RIGHT", body: "range" },
          ],
        },
      },
    ]);
  });

  it("comments instead when GitHub refuses to request changes", async () => {
    const gh = fake((_m, _p, body) => [(body as { event: string }).event === "REQUEST_CHANGES" ? 422 : 200, {}]);
    await gh.forge.postReview({ repo: "acme/api", pr: 5, body: "s", event: "REQUEST_CHANGES" });
    expect(gh.calls.map((c) => c.body?.event)).toEqual(["REQUEST_CHANGES", "COMMENT"]);
  });

  it("does not retry other failures", async () => {
    const gh = fake(() => [422, { message: "line must be part of the diff" }]);
    await expect(gh.forge.postReview({ repo: "acme/api", pr: 5, body: "s", comments: [{ path: "a", line: 1, body: "x" }] })).rejects.toThrow(/422/);
    expect(gh.calls).toHaveLength(1);
  });

  it("reads earlier review comments and reviews, page by page", async () => {
    const me = { login: "gustwork-dev" };
    const gh = fake((_m, path) => {
      if (path === "/user") return [200, me];
      if (path.includes("/comments?") && path.endsWith("page=1")) return [200, Array.from({ length: 100 }, (_, i) => ({ body: `c${i}`, user: me }))];
      if (path.includes("/comments?")) return [200, [{ body: "last", user: me }]];
      return [200, [{ body: "review", user: me }, { body: null, user: me }]];
    });
    const bodies = await gh.forge.reviewHistory({ repo: "acme/api", pr: 5 });
    expect(bodies).toHaveLength(102);
    expect(bodies.slice(-2)).toEqual(["last", "review"]);
    expect(gh.calls.map((c) => c.path)).toEqual([
      "/user",
      "/repos/acme/api/pulls/5/comments?per_page=100&page=1",
      "/repos/acme/api/pulls/5/comments?per_page=100&page=2",
      "/repos/acme/api/pulls/5/reviews?per_page=100&page=1",
    ]);
  });

  it("ignores markers anyone but Gustwork wrote", async () => {
    const marker = "<!-- gustwork:finding 0123456789abcdef -->";
    const gh = fake((_m, path) => {
      if (path === "/user") return [200, { login: "gustwork-dev" }];
      if (path.includes("/comments?"))
        return [200, [{ body: marker, user: { login: "pr-author" } }, { body: `ours ${marker}`, user: { login: "gustwork-dev" } }, { body: marker, user: null }]];
      return [200, [{ body: marker, user: { login: "gustwork-dev[bot]" } }]];
    });
    expect(await gh.forge.reviewHistory({ repo: "acme/api", pr: 5 })).toEqual([`ours ${marker}`]);
  });

  it("matches an App's own bot login", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      const body = url.includes("/comments?") ? [{ body: "mine", user: { login: "gustwork[bot]" } }, { body: "theirs", user: { login: "gustwork" } }] : [];
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    const auth = { kind: "app" as const, token: async () => "ghs_x", invalidate() {}, botLogin: async () => "gustwork[bot]" };
    const forge = new GitHubForge(auth, { fetch: fetchImpl });
    expect(await forge.reviewHistory({ repo: "acme/api", pr: 5 })).toEqual(["mine"]);
    expect(calls.some((u) => u.endsWith("/user"))).toBe(false);
  });

  it("names the App's bot account as the commit author, with its no-reply address", async () => {
    const fetchImpl = (async (url: string) => new Response(JSON.stringify(url.endsWith("/users/gustwork%5Bbot%5D") ? { id: 41 } : {}), { status: 200 })) as typeof fetch;
    const auth = { kind: "app" as const, token: async () => "ghs_x", invalidate() {}, botLogin: async () => "gustwork[bot]" };
    expect(await new GitHubForge(auth, { fetch: fetchImpl }).commitAuthor("acme/api")).toEqual({ name: "gustwork[bot]", email: "41+gustwork[bot]@users.noreply.github.com" });
    // A personal access token has no bot account: commits keep the workspace's or the default identity.
    expect(await new GitHubForge({ kind: "token", token: async () => "x", invalidate() {} }, { fetch: fetchImpl }).commitAuthor("acme/api")).toBeUndefined();
  });
});
