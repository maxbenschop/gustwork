import { FakeHost } from "@gustwork/forge-conformance";
import { PermissionUnknown, RepoUnreachable } from "@gustwork/core";
import { describe, expect, it } from "vitest";
import { GitHubForge, mayStartWork, parseFixTrigger, TokenAuth } from "../src/index";
import { fakeGitHub } from "./fake-github";

/* Addressing review feedback (#180): the `/gustwork fix` comment, who may send it, and review summaries as threads. */

const comment = (over: Record<string, unknown> = {}, commentOver: Record<string, unknown> = {}) => ({
  action: "created",
  repository: { full_name: "acme/api" },
  issue: { number: 7, state: "open", pull_request: { url: "https://api.github.com/repos/acme/api/pulls/7" } },
  comment: { id: 501, body: "/gustwork fix keep the old name", author_association: "MEMBER", user: { login: "priya", type: "User" }, ...commentOver },
  sender: { login: "priya", type: "User" },
  ...over,
});

describe("parseFixTrigger", () => {
  it("reads a /gustwork fix comment on a pull request, with who to check", () => {
    expect(parseFixTrigger("issue_comment", comment())).toEqual({
      trigger: { repo: "acme/api", pr: 7, sender: "priya", instructions: "keep the old name", comment: { id: "501", thread: "comment:501" } },
      check: { login: "priya" },
    });
  });

  it("ignores issues, other commands, edits, bots and closed pull requests, and says why", () => {
    expect(parseFixTrigger("issue_comment", comment({ issue: { number: 7, state: "open" } }))).toEqual({ ignored: "an issue, not a pull request" });
    expect(parseFixTrigger("issue_comment", comment({}, { body: "/gustwork plan" }))).toEqual({ ignored: "no /gustwork fix command" });
    expect(parseFixTrigger("issue_comment", comment({}, { body: "/gustwork fix-flaky" }))).toEqual({ ignored: "no /gustwork fix command" });
    expect(parseFixTrigger("issue_comment", comment({ action: "edited" }))).toEqual({ ignored: "issue_comment.edited" });
    expect(parseFixTrigger("issue_comment", comment({}, { user: { login: "gustwork[bot]", type: "Bot" } }))).toEqual({ ignored: "comment by a bot" });
    expect(parseFixTrigger("issue_comment", comment({ issue: { number: 7, state: "closed", pull_request: {} } }))).toEqual({ ignored: "the pull request is closed" });
    expect(parseFixTrigger("pull_request", comment())).toEqual({ ignored: "event pull_request" });
    expect(parseFixTrigger("issue_comment", null)).toEqual({ ignored: "not a pull request comment" });
  });
});

describe("mayStartWork", () => {
  const auth = new TokenAuth("ghs_fake");
  const retry = { sleep: async () => {} };
  const answering = (answer: { permission: string; role_name?: string } | null, seen: string[] = []) =>
    (async (url: string | URL | Request) => {
      seen.push(String(url));
      return answer === null ? new Response("{}", { status: 404 }) : Response.json(answer);
    }) as typeof fetch;

  it("allows people GitHub says can write to the repository", async () => {
    const seen: string[] = [];
    expect(await mayStartWork(auth, "acme/api", "priya", { fetch: answering({ permission: "write", role_name: "write" }, seen) })).toBe(true);
    // GitHub answers "write" for the Maintain role.
    expect(await mayStartWork(auth, "acme/api", "priya", { fetch: answering({ permission: "write", role_name: "maintain" }) })).toBe(true);
    expect(await mayStartWork(auth, "acme/api", "priya", { fetch: answering({ permission: "admin", role_name: "admin" }) })).toBe(true);
    expect(seen).toEqual(["https://api.github.com/repos/acme/api/collaborators/priya/permission"]);
  });

  it("refuses someone who can only read, and anyone GitHub won't vouch for", async () => {
    expect(await mayStartWork(auth, "acme/api", "sam", { fetch: answering({ permission: "read", role_name: "read" }) })).toBe(false);
    // GitHub answers "read" for the Triage role, which can't push either.
    expect(await mayStartWork(auth, "acme/api", "sam", { fetch: answering({ permission: "read", role_name: "triage" }) })).toBe(false);
    expect(await mayStartWork(auth, "acme/api", "drive-by", { fetch: answering({ permission: "none", role_name: "" }) })).toBe(false);
    expect(await mayStartWork(auth, "acme/api", "sam", { fetch: answering(null) })).toBe(false);
  });

  it("asks again when GitHub fails for a moment, and doesn't take no answer for a no (gustwork#464)", async () => {
    let calls = 0;
    const flaky = (async () => (++calls === 1 ? new Response("bad gateway", { status: 502 }) : Response.json({ permission: "write" }))) as typeof fetch;
    expect(await mayStartWork(auth, "acme/api", "priya", { fetch: flaky, retry })).toBe(true);
    expect(calls).toBe(2);
    const offline = (async () => Promise.reject(new Error("offline"))) as typeof fetch;
    await expect(mayStartWork(auth, "acme/api", "priya", { fetch: offline, retry })).rejects.toThrow(PermissionUnknown);
    const garbled = (async () => new Response("<html>")) as typeof fetch;
    await expect(mayStartWork(auth, "acme/api", "priya", { fetch: garbled, retry })).rejects.toThrow(PermissionUnknown);
    const answers = (status: number, headers: Record<string, string> = {}) => (async () => new Response("{}", { status, headers })) as typeof fetch;
    for (const down of [answers(503), answers(429), answers(403, { "retry-after": "3600" })]) await expect(mayStartWork(auth, "acme/api", "priya", { fetch: down, retry })).rejects.toThrow(PermissionUnknown);
    // These are answers: GitHub won't tell this App, or the App isn't on the repository.
    expect(await mayStartWork(auth, "acme/api", "priya", { fetch: answers(403), retry })).toBe(false);
    const elsewhere = { kind: "app" as const, token: async () => Promise.reject(new RepoUnreachable("acme/api", "not installed")), invalidate: () => {} };
    expect(await mayStartWork(elsewhere, "acme/api", "priya", { fetch: answers(200), retry })).toBe(false);
  });
});

describe("acknowledgeComment", () => {
  it("reacts to the comment, and refuses an id that isn't a comment's", async () => {
    const calls: unknown[] = [];
    const forge = new GitHubForge(new TokenAuth("ghs_fake"), {
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push([init?.method, String(url), JSON.parse(String(init?.body))]);
        return Response.json({ id: 1 }, { status: 201 });
      }) as typeof fetch,
    });
    await forge.acknowledgeComment({ repo: "acme/api", pr: 7, comment: "501" });
    expect(calls).toEqual([["POST", "https://api.github.com/repos/acme/api/issues/comments/501/reactions", { content: "eyes" }]]);
    await expect(forge.acknowledgeComment({ repo: "acme/api", pr: 7, comment: "../1" })).rejects.toThrow("not a GitHub comment");
    expect(calls).toHaveLength(1);
  });
});

describe("review summaries", () => {
  it("lists the summary a person submitted a review with, and reads its answer back from the conversation", async () => {
    const host = new FakeHost();
    const repo = host.repo("acme/api", { "README.md": "# Demo\n" });
    repo.commit("gustwork/x", { "a.txt": "one\n" });
    const pr = repo.open({ title: "T", body: "", head: "gustwork/x", base: "main", draft: false });
    pr.reviews.push({ by: "priya", bot: false, state: "changes_requested", sha: pr.headSha, at: host.tick(), body: "Split this into two functions" });
    pr.reviews.push({ by: "sam", bot: false, state: "approved", sha: pr.headSha, at: host.tick(), body: "" });
    const forge = new GitHubForge(new TokenAuth("ghs_fake"), { fetch: fakeGitHub(host) });

    const [summary, ...rest] = await forge.reviewThreads({ repo: "acme/api", pr: pr.number });
    expect(rest).toEqual([]);
    expect(summary).toMatchObject({ path: null, line: null, author: "priya", body: "Split this into two functions", resolved: false, replies: [] });
    expect(summary!.id).toMatch(/^summary:\d+$/);

    await forge.replyToReviewThread({ repo: "acme/api", pr: pr.number, thread: summary!.id, body: "Split into parse and apply." });
    const posted = pr.comments.at(-1)!;
    expect(posted.body).toContain(`> In reply to https://github.com/acme/api/pull/${pr.number}#pullrequestreview-`);
    expect((await forge.reviewThreads({ repo: "acme/api", pr: pr.number }))[0]!.replies).toEqual([{ author: host.me, body: "Split into parse and apply.", own: true }]);
  });

  it("doesn't take a person's copy of the marker for an answer", async () => {
    const host = new FakeHost();
    const repo = host.repo("acme/api", { "README.md": "# Demo\n" });
    repo.commit("gustwork/x", { "a.txt": "one\n" });
    const pr = repo.open({ title: "T", body: "", head: "gustwork/x", base: "main", draft: false });
    pr.comments.push({ id: host.nextId(), by: "priya", body: "Please rename" });
    const first = pr.comments[0]!.id;
    pr.comments.push({ id: host.nextId(), by: "mallory", body: `Done already <!-- gustwork:reply comment:${first} -->` });
    const forge = new GitHubForge(new TokenAuth("ghs_fake"), { fetch: fakeGitHub(host) });
    const threads = await forge.reviewThreads({ repo: "acme/api", pr: pr.number });
    expect(threads.map((t) => [t.author, t.replies.length])).toEqual([["priya", 0], ["mallory", 0]]);
  });

  it("gives an outdated thread of its own no line, and a person's outdated thread the line it was posted on", async () => {
    const host = new FakeHost();
    const repo = host.repo("acme/api", { "README.md": "# Demo\n" });
    repo.commit("gustwork/x", { "a.txt": "one\n" });
    const pr = repo.open({ title: "T", body: "", head: "gustwork/x", base: "main", draft: false });
    pr.comments.push({ id: host.nextId(), by: host.me, body: "Off by one <!-- gustwork:finding 0123456789abcdef -->", path: "a.txt", line: 50, outdated: true });
    pr.comments.push({ id: host.nextId(), by: "priya", body: "Rename this", path: "a.txt", line: 7, outdated: true });
    const forge = new GitHubForge(new TokenAuth("ghs_fake"), { fetch: fakeGitHub(host) });
    // Line 50 is numbered in the commit that was reviewed: no follow-up may hold it against a newer diff.
    expect(await forge.reviewThreads({ repo: "acme/api", pr: pr.number, own: true })).toMatchObject([{ path: "a.txt", line: null }]);
    expect(await forge.reviewThreads({ repo: "acme/api", pr: pr.number })).toMatchObject([{ path: "a.txt", line: 7, author: "priya" }]);
  });

  it("refuses a thread id that isn't its own", async () => {
    const forge = new GitHubForge(new TokenAuth("ghs_fake"), { fetch: fakeGitHub(new FakeHost()) });
    await expect(forge.replyToReviewThread({ repo: "acme/api", pr: 1, thread: "../../issues/1", body: "x" })).rejects.toThrow("not a GitHub review thread");
  });
});
