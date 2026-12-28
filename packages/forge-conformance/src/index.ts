import { changeRef, changeRefIsMerge, PullRequestExists, repoGitPath, RepoUnreachable, type CodeHost, type CodeHostKind, type Forge, type ForgeInsights } from "@gustwork/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

export * from "./model";
export * from "./world";

/**
 * The behaviour every `Forge` adapter must have, as one vitest suite: what the
 * engine, the stack sync and the review inbox rely on, checked through the port
 * only. A case a host can't pass is skipped by name (`skip`), with the reason in
 * docs/code-hosts.md. Each forge package runs it against a stand-in for its host's API, and
 * (where there is a host to run against) the real thing: see docs/code-hosts.md.
 */

/** What the suite needs to arrange on the host, outside the port. */
export interface ForgeWorld {
  forge: Forge & Partial<ForgeInsights>;
  codeHost?: CodeHost;
  /** A repository whose `base` branch holds README.md ("# Demo\n") and docs/guide.md, docs/notes.txt. */
  repo: string;
  base: string;
  /** A repository path that does not exist, or that the credential can't see. */
  missingRepo: string;
  /** Commits `files` to `branch`, creating it from `from` (default: `base`) when new. Resolves with the new head commit. */
  push(branch: string, files: Record<string, string>, from?: string): Promise<string>;
  /**
   * A fork of `repo` the credential can push to, and a way to commit to a branch of it. Left out
   * where there is none to arrange; the fork case is then skipped ("fork-head").
   */
  fork?: { repo: string; push(branch: string, files: Record<string, string>, from?: string): Promise<string> };
  /** Makes one CI check on `sha` report `state`; a failed check's output holds `log`. */
  ci(sha: string, name: string, state: "running" | "passed" | "failed", log?: string): Promise<void>;
  /**
   * Makes `branch` require exactly the checks named before a change merges into it (none: no
   * check is required). Left out where the host has no such rule to set, or it can't be set from here;
   * the required-checks case is then skipped.
   */
  requireChecks?(branch: string, names: string[]): Promise<void>;
  /**
   * Makes CI outside the host's own checks (Jenkins, CircleCI, Buildkite) report `state` for
   * `context` on `sha`. Only hosts with a separate commit status API (GitHub) need it; the
   * external-status case is skipped without it.
   */
  status?(sha: string, context: string, state: "pending" | "success" | "failure", description?: string): Promise<void>;
  /** Somebody else (a person, never the account the forge posts as) reviews. Resolves with their name as the host shows it. */
  review(pr: number, verdict: "approve" | "request_changes"): Promise<string>;
  /**
   * Somebody else comments on the change: on line `on.line` of the new version of `on.path`, or on the
   * change as a whole. Resolves with their name as the host shows it.
   */
  comment(pr: number, body: string, on?: { path: string; line: number }): Promise<string>;
  /** Somebody resolves the thread whose first comment is `body`. */
  resolveThread(pr: number, body: string): Promise<void>;
  merge(pr: number): Promise<void>;
  /** Whether the host itself holds the change as a draft, read outside the port. */
  isDraft?(pr: number): Promise<boolean>;
  /** The labels the host holds on the change, read outside the port. Left out where they can't be read; the label case is then skipped. */
  labels?(pr: number): Promise<string[]>;
  /**
   * Who the host has asked to review the change, read outside the port, named as `person` is.
   * Left out (with `person`) where there is nobody to ask; the reviewer cases are then skipped.
   */
  reviewers?(pr: number): Promise<string[]>;
  /** Somebody with an account on the host, not the one the forge posts as, named as `requestReviewers` takes them. */
  person?: string;
  /** Somebody opens a closed change again. Left out where the host has no such thing; the case is then skipped ("reopen"). */
  reopen?(pr: number): Promise<void>;
  /**
   * The host answers its next `times` requests with 429 and `Retry-After: <retryAfterSeconds>`.
   * `refused` is how many it has refused since, `waited` how long the adapter waited after each,
   * in milliseconds. Only a stand-in can do this (`rateLimited`); against a real host the case is skipped.
   */
  rateLimit?(times: number, retryAfterSeconds: number): { refused(): number; waited(): number[] };
  deleteBranch(branch: string): Promise<void>;
  /** The commit `ref` (any ref the host serves over git) points at, or undefined. */
  resolveRef(ref: string): Promise<string | undefined>;
  /** The parents of a commit the host serves, first parent first. Needed only where `changeRef` is a merge (`changeRefIsMerge`). */
  parents?(sha: string): Promise<string[]>;
  close?(): Promise<void>;
}

export interface ForgeConformanceOptions {
  kind: CodeHostKind;
  setup(): Promise<ForgeWorld>;
  /** Checks this host is known not to pass; say why in docs/code-hosts.md. */
  skip?: ("request-changes" | "check-history" | "change-ref" | "draft" | "draft-state" | "reopen" | "labels" | "required-checks" | "resolve-thread" | "fork-head")[];
  /** A real host answers slowly; a stand-in doesn't need this. */
  timeoutMs?: number;
  /** How long to wait for the host to catch up after a change (a real host computes diffs and pipelines in the background). */
  settleMs?: number;
}

export function forgeConformance(name: string, opts: ForgeConformanceOptions): void {
  const timeout = opts.timeoutMs ?? 10_000;
  const skipped = new Set(opts.skip ?? []);

  describe(`forge conformance: ${name}`, { timeout }, () => {
    let w: ForgeWorld;
    let n = 0;
    /** A fresh work branch name per test, under the prefix runs may push to. */
    const branch = () => `gustwork/conformance-${Date.now().toString(36)}-${++n}`;

    /** Asks again until `done` holds, for hosts that settle in the background. */
    async function eventually<T>(read: () => Promise<T>, done: (v: T) => boolean): Promise<T> {
      const deadline = Date.now() + (opts.settleMs ?? 0);
      for (;;) {
        const v = await read();
        if (done(v) || Date.now() >= deadline) return v;
        await new Promise((r) => setTimeout(r, 500));
      }
    }

    beforeAll(async () => {
      w = await opts.setup();
    }, 120_000);
    afterAll(async () => {
      await w?.close?.();
    });

    const open = async (files: Record<string, string> = { "src/a.txt": "one\ntwo\nthree\n" }, draft = true) => {
      const head = branch();
      const sha = await w.push(head, files);
      const pr = await w.forge.openPullRequest({ repo: w.repo, head, base: w.base, title: `Conformance ${head}`, body: "Opened by the conformance suite.", draft });
      return { head, sha, ...pr };
    };

    it("says which host it is", () => {
      expect(w.forge.kind ?? "github").toBe(opts.kind);
    });

    it("says whether it opens changes from a fork", () => {
      expect(w.forge.forks === true).toBe(!skipped.has("fork-head"));
    });

    // gustwork#213, "push to fork": the branch is in the fork, the change in the repository it was forked from.
    it.skipIf(skipped.has("fork-head"))("opens a change from a branch in a fork, and finds it again by that fork", async (ctx) => {
      if (!w.fork) return ctx.skip();
      const head = branch();
      const sha = await w.fork.push(head, { "src/fork.txt": "from the fork\n" });
      const pr = await w.forge.openPullRequest({ repo: w.repo, head, headRepo: w.fork.repo, base: w.base, title: `Conformance ${head}`, body: "Opened from a fork by the conformance suite.", draft: true });
      expect(pr.number).toBeGreaterThan(0);
      // The repository itself never got the branch: only the fork has it.
      expect(await w.resolveRef(`refs/heads/${head}`)).toBeUndefined();
      // The change is in the repository, against its base, at the fork's commit.
      const status = await eventually(() => w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number }), (s) => s.headSha === sha);
      expect(status).toMatchObject({ state: "open", base: w.base, headSha: sha });
      expect(await w.forge.findPullRequest({ repo: w.repo, head, headRepo: w.fork.repo })).toEqual({ number: pr.number, url: pr.url, base: w.base });
      // A branch of that name in the repository itself would be another change.
      expect(await w.forge.findPullRequest({ repo: w.repo, head })).toBeUndefined();
      // It follows the fork's branch, and a second one from the same branch is refused as for any other.
      const next = await w.fork.push(head, { "src/fork.txt": "from the fork, again\n" });
      expect((await eventually(() => w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number }), (s) => s.headSha === next)).headSha).toBe(next);
      await expect(w.forge.openPullRequest({ repo: w.repo, head, headRepo: w.fork.repo, base: w.base, title: "Again", body: "" })).rejects.toBeInstanceOf(PullRequestExists);
    });

    it("gives the worker a git remote with a credential", async () => {
      const remote = await w.forge.gitRemote(w.repo);
      expect(remote.url).toMatch(/^https?:\/\//);
      expect(remote.url.toLowerCase()).toContain(`/${repoGitPath(opts.kind, w.repo).toLowerCase()}`);
      expect(new URL(remote.url).username).toBe("");
      expect(remote.headers.authorization).toMatch(/^(Basic|Bearer) \S+/);
    });

    it("opens a draft change and finds it again by its branch", async () => {
      const pr = await open();
      expect(pr.number).toBeGreaterThan(0);
      expect(pr.url).toMatch(/^https?:\/\//);
      expect(await w.forge.findPullRequest({ repo: w.repo, head: pr.head })).toEqual({ number: pr.number, url: pr.url, base: w.base });
      expect(await w.forge.findPullRequest({ repo: w.repo, head: `${pr.head}-none` })).toBeUndefined();
    });

    it.skipIf(skipped.has("draft"))("opens a draft as a draft on the host, and a ready change as ready", async (ctx) => {
      if (!w.isDraft) return ctx.skip();
      const draft = await open();
      expect(await w.isDraft(draft.number)).toBe(true);
      const ready = await open(undefined, false);
      expect(await w.isDraft(ready.number)).toBe(false);
      // The port says so too: reviewers are asked once a change is no longer a draft.
      expect((await w.forge.pullRequestStatus({ repo: w.repo, pr: draft.number })).draft).toBe(true);
      expect((await w.forge.pullRequestStatus({ repo: w.repo, pr: ready.number })).draft).toBe(false);
    });

    // The "draft-state" check: what "Mark ready for review" does (#204).
    it.skipIf(skipped.has("draft") || skipped.has("draft-state"))("marks a draft ready for review, and leaves the other drafts as they are", async (ctx) => {
      if (!w.isDraft) return ctx.skip();
      const lower = await open();
      const upper = await open({ "src/b.txt": "one\n" });
      await w.forge.setDraft({ repo: w.repo, pr: lower.number, draft: false });
      const status = await eventually(
        () => w.forge.pullRequestStatus({ repo: w.repo, pr: lower.number }),
        (s) => s.draft === false,
      );
      // Still the same open change, under the title it was opened with: only its draft state changed.
      expect(status).toMatchObject({ state: "open", draft: false, headSha: lower.sha, base: w.base });
      expect(await w.isDraft(lower.number)).toBe(false);
      expect((await w.forge.pullRequest({ repo: w.repo, number: lower.number })).title).toBe(`Conformance ${lower.head}`);
      expect(await w.forge.findPullRequest({ repo: w.repo, head: lower.head })).toEqual({ number: lower.number, url: lower.url, base: w.base });
      expect(await w.isDraft(upper.number)).toBe(true);
      // Asked twice (two people, or a retry), it is ready once and nothing fails.
      await w.forge.setDraft({ repo: w.repo, pr: lower.number, draft: false });
      expect(await w.isDraft(lower.number)).toBe(false);
    });

    it.skipIf(skipped.has("draft") || skipped.has("draft-state"))("makes a ready change a draft again", async (ctx) => {
      if (!w.isDraft) return ctx.skip();
      const pr = await open(undefined, false);
      await w.forge.setDraft({ repo: w.repo, pr: pr.number, draft: true });
      expect(await w.isDraft(pr.number)).toBe(true);
      const status = await eventually(
        () => w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number }),
        (s) => s.draft === true,
      );
      expect(status).toMatchObject({ state: "open", draft: true });
      // Where the title carries the draft state (GitLab's "Draft:"), the rest of it is kept.
      expect((await w.forge.pullRequest({ repo: w.repo, number: pr.number })).title).toContain(`Conformance ${pr.head}`);
    });

    it("refuses to change the draft state of a change in a repository it can't reach", async () => {
      await expect(w.forge.setDraft({ repo: w.missingRepo, pr: 1, draft: false })).rejects.toBeInstanceOf(RepoUnreachable);
    });

    describe("labels and reviewers", () => {
      const openWith = async (extra: { labels?: string[]; reviewers?: string[] }, draft = false) => {
        const head = branch();
        await w.push(head, { "src/a.txt": "one\n" });
        return w.forge.openPullRequest({ repo: w.repo, head, base: w.base, title: `Conformance ${head}`, body: "Opened by the conformance suite.", draft, ...extra });
      };

      it.skipIf(skipped.has("labels"))("opens a change with labels", async (ctx) => {
        if (!w.labels) return ctx.skip();
        const pr = await openWith({ labels: ["gustwork", "needs review"] });
        expect(pr.problems ?? []).toEqual([]);
        expect((await w.labels(pr.number)).sort()).toEqual(["gustwork", "needs review"]);
      });

      it("asks for reviewers as it opens a change", async (ctx) => {
        if (!w.reviewers || !w.person) return ctx.skip();
        const pr = await openWith({ reviewers: [`@${w.person}`] });
        expect(pr.problems ?? []).toEqual([]);
        expect(pr.requested).toEqual([w.person]);
        expect(await w.reviewers(pr.number)).toEqual([w.person]);
      });

      it("opens the change all the same when a reviewer can't be asked, and says who", async (ctx) => {
        if (!w.reviewers || !w.person) return ctx.skip();
        const pr = await openWith({ reviewers: ["nobody-by-this-name-zz", w.person] });
        expect(pr.number).toBeGreaterThan(0);
        expect(pr.problems).toEqual([expect.stringContaining("nobody-by-this-name-zz")]);
        // Who the host took, so nobody is said to have been asked who wasn't.
        expect(pr.requested).toEqual([w.person]);
        expect(await w.reviewers(pr.number)).toEqual([w.person]);
      });

      it("asks for reviewers on an open change, once however often it is asked", async (ctx) => {
        if (!w.reviewers || !w.person) return ctx.skip();
        const pr = await openWith({}, true);
        expect(await w.reviewers(pr.number)).toEqual([]);
        expect(await w.forge.requestReviewers({ repo: w.repo, pr: pr.number, reviewers: [w.person, `@${w.person}`] })).toEqual({ requested: [w.person], problems: [] });
        const again = await w.forge.requestReviewers({ repo: w.repo, pr: pr.number, reviewers: [w.person, "nobody-by-this-name-zz"] });
        expect(again.requested).toEqual([w.person]);
        expect(again.problems).toEqual([expect.stringContaining("nobody-by-this-name-zz")]);
        expect(await w.reviewers(pr.number)).toEqual([w.person]);
        // Asking for a review is not a review.
        expect((await w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number })).review).toEqual({ state: "none", by: [] });
      });
    });

    it("refuses a second open change for the same branches as PullRequestExists, and leaves the first as it was", async () => {
      const pr = await open();
      const again = w.forge.openPullRequest({ repo: w.repo, head: pr.head, base: w.base, title: "A second one", body: "Opened again by the conformance suite." });
      await expect(again).rejects.toBeInstanceOf(PullRequestExists);
      // The first is still the one a continued run finds, under its own title.
      expect(await w.forge.findPullRequest({ repo: w.repo, head: pr.head })).toEqual({ number: pr.number, url: pr.url, base: w.base });
      expect((await w.forge.pullRequest({ repo: w.repo, number: pr.number })).title).toContain("Conformance");
    });

    it("reports an open change: base, head commit, size, no review yet", async () => {
      const pr = await open({ "src/a.txt": "one\ntwo\nthree\n", "README.md": "# Demo\n\nMore.\n" });
      const status = await eventually(
        () => w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number }),
        (s) => s.additions > 0,
      );
      expect(status).toMatchObject({ state: "open", base: w.base, headSha: pr.sha, additions: 5, deletions: 0, review: { state: "none", by: [] } });
      expect(status.mergedAt ?? null).toBeNull();
      expect(status.closedAt ?? null).toBeNull();
      expect(status.firstReviewedAt ?? null).toBeNull();
    });

    it("follows the head commit when the branch is pushed to again", async () => {
      const pr = await open();
      const next = await w.push(pr.head, { "src/b.txt": "more\n" });
      const status = await eventually(
        () => w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number }),
        (s) => s.headSha === next,
      );
      expect(status.headSha).toBe(next);
    });

    it("reads a change's diff as it stands at its head", async () => {
      const pr = await open({ "src/a.txt": "one\ntwo\n" });
      const snap = await eventually(
        () => w.forge.pullRequest({ repo: w.repo, number: pr.number }),
        (s) => s.diff.includes("+two"),
      );
      expect(snap).toMatchObject({ number: pr.number, url: pr.url, headSha: pr.sha, merged: false });
      expect(snap.title).toContain("Conformance");
      expect(snap.diff).toContain("diff --git a/src/a.txt b/src/a.txt");
      expect(snap.diff).toContain("+++ b/src/a.txt");
      expect(snap.diff).toContain("+one\n+two");
    });

    describe("CI", () => {
      it("is pending before anything reports, and while a check runs", async () => {
        const sha = await w.push(branch(), { "ci.txt": "1\n" });
        // "Nothing reported" is told apart, so a repository without CI isn't waited on for the whole timeout.
        expect(await w.forge.ciStatus({ repo: w.repo, ref: sha })).toMatchObject({ state: "pending", none: true });
        await w.ci(sha, "unit", "running");
        expect(await w.forge.ciStatus({ repo: w.repo, ref: sha })).toMatchObject({ state: "pending" });
        expect((await w.forge.ciStatus({ repo: w.repo, ref: sha })).none).toBeUndefined();
        await w.ci(sha, "lint", "passed");
        expect(await w.forge.ciStatus({ repo: w.repo, ref: sha })).toMatchObject({ state: "pending" });
      });

      it("succeeds when every check passed, and counts them", async () => {
        const sha = await w.push(branch(), { "ci.txt": "2\n" });
        await w.ci(sha, "unit", "passed");
        await w.ci(sha, "lint", "passed");
        const status = await w.forge.ciStatus({ repo: w.repo, ref: sha });
        expect(status).toMatchObject({ state: "success", failures: "", checks: { passed: 2, total: 2 } });
        // Every check is listed by name, and nothing was left out of the verdict.
        expect(status.list?.map((c) => `${c.name} ${c.state}`).sort()).toEqual(["lint passed", "unit passed"]);
        expect(status.ignored).toBeUndefined();
      });

      it("fails with the failing check's name and output, for the agent to fix", async () => {
        const sha = await w.push(branch(), { "ci.txt": "3\n" });
        await w.ci(sha, "unit", "failed", "AssertionError: expected 2 to be 3");
        await w.ci(sha, "lint", "passed");
        const status = await w.forge.ciStatus({ repo: w.repo, ref: sha });
        expect(status).toMatchObject({ state: "failure", checks: { passed: 1, total: 2 } });
        expect(status.failures).toContain("unit");
        expect(status.failures).toContain("AssertionError: expected 2 to be 3");
        expect(status.failures).not.toContain("lint");
      });

      it(
        "counts every check of a commit with more of them than one page holds",
        async () => {
          const sha = await w.push(branch(), { "ci.txt": "5\n" });
          const name = (i: number) => `check-${String(i).padStart(3, "0")}`;
          // The one failure is past the first hundred: an adapter that reads one page calls this a success.
          for (let i = 1; i <= 130; i++) await w.ci(sha, name(i), i === 117 ? "failed" : "passed", i === 117 ? "boom on 117" : undefined);
          const status = await eventually(
            () => w.forge.ciStatus({ repo: w.repo, ref: sha }),
            (s) => s.checks?.total === 130,
          );
          expect(status).toMatchObject({ state: "failure", checks: { passed: 129, total: 130 } });
          expect(status.failures).toContain(name(117));
          expect(status.failures).not.toContain(name(116));
        },
        timeout * 6,
      );

      it("counts external CI's commit statuses with the checks", async (ctx) => {
        if (!w.status) return ctx.skip();
        const sha = await w.push(branch(), { "ci.txt": "4\n" });
        await w.status(sha, "ci/jenkins", "pending");
        expect(await w.forge.ciStatus({ repo: w.repo, ref: sha })).toMatchObject({ state: "pending" });
        await w.status(sha, "ci/jenkins", "success");
        // Status-only CI reaches a verdict without waiting for checks that never come.
        expect(await w.forge.ciStatus({ repo: w.repo, ref: sha })).toMatchObject({ state: "success", failures: "", checks: { passed: 1, total: 1 } });
        await w.ci(sha, "unit", "passed");
        await w.status(sha, "ci/jenkins", "failure", "Build #812 failed: 3 tests");
        const status = await w.forge.ciStatus({ repo: w.repo, ref: sha });
        expect(status).toMatchObject({ state: "failure", checks: { passed: 1, total: 2 } });
        expect(status.failures).toContain("ci/jenkins");
        expect(status.failures).toContain("Build #812 failed: 3 tests");
      });

      it("leaves checks on the ignore list out of the verdict, failed or still running", async () => {
        const sha = await w.push(branch(), { "ci.txt": "6\n" });
        await w.ci(sha, "coverage/report", "failed", "coverage fell to 71%");
        // The ignored check reported first: that is not all of CI yet.
        expect(await w.forge.ciStatus({ repo: w.repo, ref: sha, ignore: ["coverage/*"] })).toMatchObject({ state: "pending", none: true });
        await w.ci(sha, "unit", "passed");
        await w.ci(sha, "Preview Deploy", "running");
        expect(await w.forge.ciStatus({ repo: w.repo, ref: sha })).toMatchObject({ state: "pending" });
        const status = await w.forge.ciStatus({ repo: w.repo, ref: sha, ignore: ["coverage/*", "preview deploy"] });
        expect(status).toMatchObject({ state: "success", failures: "", checks: { passed: 1, total: 1 } });
        expect([...(status.ignored ?? [])].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
          { name: "coverage/report", state: "failed", why: "ignored" },
          { name: "Preview Deploy", state: "pending", why: "ignored" },
        ]);
        // A failure that counts is still one, and the agent isn't shown the ignored one.
        await w.ci(sha, "unit", "failed", "AssertionError: nope");
        const failed = await w.forge.ciStatus({ repo: w.repo, ref: sha, ignore: ["coverage/*", "preview deploy"] });
        expect(failed).toMatchObject({ state: "failure", checks: { passed: 0, total: 1 } });
        expect(failed.failures).toContain("unit");
        expect(failed.failures).not.toContain("coverage");
      });

      it.skipIf(skipped.has("required-checks"))("judges by the checks the base branch requires, when the host says which", async (ctx) => {
        if (!w.requireChecks) return ctx.skip();
        const sha = await w.push(branch(), { "ci.txt": "7\n" });
        await w.requireChecks(w.base, ["build"]);
        try {
          await w.ci(sha, "coverage", "failed", "coverage fell to 71%");
          await w.ci(sha, "preview", "running");
          // The required check hasn't reported, and optional ones have: it is waited for by name, not taken for "no CI".
          const first = await w.forge.ciStatus({ repo: w.repo, ref: sha, base: w.base });
          expect(first).toMatchObject({ state: "pending" });
          expect(first.awaiting).toHaveLength(1);
          expect(first.none).toBeUndefined();
          await w.ci(sha, "build", "running");
          const running = await w.forge.ciStatus({ repo: w.repo, ref: sha, base: w.base });
          expect(running).toMatchObject({ state: "pending" });
          expect(running.none).toBeUndefined();
          await w.ci(sha, "build", "passed");
          const status = await w.forge.ciStatus({ repo: w.repo, ref: sha, base: w.base });
          // A failing optional check and a pending one neither fail the change nor hold it.
          expect(status).toMatchObject({ state: "success", failures: "", checks: { passed: 1, total: 1 } });
          expect([...(status.list ?? [])].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
            { name: "build", state: "passed", required: true },
            { name: "coverage", state: "failed", required: false },
            { name: "preview", state: "pending", required: false },
          ]);
          expect([...(status.ignored ?? [])].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
            { name: "coverage", state: "failed", why: "optional" },
            { name: "preview", state: "pending", why: "optional" },
          ]);
          // A second required check that nothing reports for is waited for by name, until the caller gives up on it.
          await w.requireChecks(w.base, ["build", "e2e"]);
          const waiting = await w.forge.ciStatus({ repo: w.repo, ref: sha, base: w.base });
          expect(waiting).toMatchObject({ state: "pending", awaiting: ["e2e"] });
          expect(waiting.list).toContainEqual({ name: "e2e", state: "pending", required: true });
          expect(await w.forge.ciStatus({ repo: w.repo, ref: sha, base: w.base, expectMissing: false })).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
          await w.requireChecks(w.base, ["build"]);
          // Without the base branch nobody can say what is required: every check counts.
          const all = await w.forge.ciStatus({ repo: w.repo, ref: sha });
          expect(all).toMatchObject({ state: "pending" });
          expect(all.list?.every((c) => c.required === undefined)).toBe(true);
          await w.ci(sha, "build", "failed", "tsc: 2 errors");
          const failed = await w.forge.ciStatus({ repo: w.repo, ref: sha, base: w.base });
          expect(failed).toMatchObject({ state: "failure", checks: { passed: 0, total: 1 } });
          expect(failed.failures).toContain("tsc: 2 errors");
          expect(failed.failures).not.toContain("coverage");
        } finally {
          await w.requireChecks(w.base, []);
        }
        // A branch that requires nothing: every check counts again.
        const none = await w.forge.ciStatus({ repo: w.repo, ref: sha, base: w.base });
        expect(none.list?.every((c) => c.required === undefined)).toBe(true);
      });
    });

    describe("reviews Gustwork posts", () => {
      it("posts a summary and line comments, and reads back only its own", async () => {
        const pr = await open({ "src/a.txt": "one\ntwo\nthree\nfour\n" });
        await w.comment(pr.number, "<!-- gustwork:finding someone-else -->");
        await w.forge.postReview({
          repo: w.repo,
          pr: pr.number,
          body: "Summary <!-- gustwork:review 1 -->",
          commitId: pr.sha,
          comments: [
            { path: "src/a.txt", line: 2, body: "Finding on one line <!-- gustwork:finding a -->" },
            { path: "src/a.txt", line: 4, startLine: 3, body: "Finding on two lines <!-- gustwork:finding b -->" },
          ],
        });
        const history = await w.forge.reviewHistory({ repo: w.repo, pr: pr.number });
        expect(history.some((b) => b.includes("gustwork:review 1"))).toBe(true);
        expect(history.some((b) => b.includes("gustwork:finding a"))).toBe(true);
        expect(history.some((b) => b.includes("gustwork:finding b"))).toBe(true);
        expect(history.some((b) => b.includes("someone-else"))).toBe(false);
      });

      it("posts a review with no line comments", async () => {
        const pr = await open();
        await w.forge.postReview({ repo: w.repo, pr: pr.number, body: "Nothing to flag <!-- gustwork:review 2 -->" });
        expect(await w.forge.reviewHistory({ repo: w.repo, pr: pr.number })).toEqual([expect.stringContaining("gustwork:review 2")]);
      });

      it("refuses a comment on a file the change doesn't touch, and leaves nothing half posted", async () => {
        const pr = await open();
        await expect(
          w.forge.postReview({
            repo: w.repo,
            pr: pr.number,
            body: "Summary <!-- gustwork:review 3 -->",
            commitId: pr.sha,
            comments: [
              { path: "src/a.txt", line: 1, body: "Fine <!-- gustwork:finding c -->" },
              { path: "docs/guide.md", line: 1, body: "Not in the diff <!-- gustwork:finding d -->" },
            ],
          }),
        ).rejects.toThrow();
        expect(await w.forge.reviewHistory({ repo: w.repo, pr: pr.number })).toEqual([]);
      });

      it("posts a change request on its own change as a comment instead of failing", async () => {
        const pr = await open();
        await w.forge.postReview({ repo: w.repo, pr: pr.number, body: "Blocking <!-- gustwork:review 4 -->", event: "REQUEST_CHANGES" });
        expect(await w.forge.reviewHistory({ repo: w.repo, pr: pr.number })).toEqual([expect.stringContaining("gustwork:review 4")]);
        // Gustwork's own review never counts as a person's.
        const status = await w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number });
        expect(status.review.state).toBe("none");
        expect(status.firstReviewedAt ?? null).toBeNull();
      });
    });

    describe("reviews by people", () => {
      it("reports an approval, who gave it and on which commit", async () => {
        const pr = await open(undefined, false);
        const who = await w.review(pr.number, "approve");
        const status = await eventually(
          () => w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number }),
          (s) => s.review.state === "approved",
        );
        expect(status.review).toEqual({ state: "approved", by: [who] });
        expect(status.approvedSha).toBe(pr.sha);
        expect(status.firstReviewedAt).toBeInstanceOf(Date);
      });

      it.skipIf(skipped.has("request-changes"))("reports a change request, which wins over an approval", async () => {
        const pr = await open(undefined, false);
        const who = await w.review(pr.number, "request_changes");
        const status = await eventually(
          () => w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number }),
          (s) => s.review.state === "changes_requested",
        );
        expect(status.review).toEqual({ state: "changes_requested", by: [who] });
      });
    });

    // The "review-threads" check: what addressing review feedback (#180) reads and answers.
    describe("review threads by people", () => {
      it("lists a comment on a line and a comment on the whole change, and none of its own", async () => {
        const pr = await open({ "src/a.txt": "one\ntwo\nthree\n" });
        await w.forge.postReview({ repo: w.repo, pr: pr.number, body: "Summary <!-- gustwork:review t1 -->", commitId: pr.sha, comments: [{ path: "src/a.txt", line: 1, body: "A finding of its own" }] });
        const who = await w.comment(pr.number, "Rename this to four", { path: "src/a.txt", line: 2 });
        await w.comment(pr.number, "Please add a test for the empty case");
        const threads = await eventually(
          () => w.forge.reviewThreads({ repo: w.repo, pr: pr.number }),
          (t) => t.length >= 2,
        );
        expect(threads).toHaveLength(2);
        const inline = threads.find((t) => t.body === "Rename this to four");
        expect(inline).toMatchObject({ path: "src/a.txt", line: 2, author: who, resolved: false, replies: [] });
        expect(inline!.id).toBeTruthy();
        const general = threads.find((t) => t.body === "Please add a test for the empty case");
        expect(general).toMatchObject({ path: null, line: null, author: who, resolved: false, replies: [] });
        expect(general!.id).not.toBe(inline!.id);
      });

      it("has none on a change nobody commented on", async () => {
        const pr = await open();
        expect(await w.forge.reviewThreads({ repo: w.repo, pr: pr.number })).toEqual([]);
      });

      it("answers a thread in place, as itself, and leaves it unresolved", async () => {
        const pr = await open({ "src/a.txt": "one\ntwo\nthree\n" });
        await w.comment(pr.number, "Rename this to four", { path: "src/a.txt", line: 2 });
        await w.comment(pr.number, "Please add a test for the empty case");
        const before = await eventually(
          () => w.forge.reviewThreads({ repo: w.repo, pr: pr.number }),
          (t) => t.length >= 2,
        );
        for (const t of before) await w.forge.replyToReviewThread({ repo: w.repo, pr: pr.number, thread: t.id, body: `Done: ${t.body}` });
        const after = await eventually(
          () => w.forge.reviewThreads({ repo: w.repo, pr: pr.number }),
          (t) => t.every((x) => x.replies.length > 0),
        );
        // Its answers are replies on the two threads, not threads of their own.
        expect(after.map((t) => t.id).sort()).toEqual(before.map((t) => t.id).sort());
        for (const t of after) {
          expect(t.replies).toHaveLength(1);
          expect(t.replies[0]).toMatchObject({ own: true });
          expect(t.replies[0]!.body).toContain(`Done: ${t.body}`);
          expect(t.resolved).toBe(false);
        }
      });

      it("reports a thread a person resolved", async () => {
        const pr = await open({ "src/a.txt": "one\ntwo\nthree\n" });
        const who = await w.comment(pr.number, "Rename this to four", { path: "src/a.txt", line: 2 });
        await w.resolveThread(pr.number, "Rename this to four");
        const threads = await eventually(
          () => w.forge.reviewThreads({ repo: w.repo, pr: pr.number }),
          (t) => t.some((x) => x.resolved),
        );
        expect(threads).toHaveLength(1);
        expect(threads[0]).toMatchObject({ author: who, body: "Rename this to four", resolved: true });
      });
    });

    // The "resolve-thread" check: following up on Gustwork's own findings once a later push fixed them (#211).
    describe("its own findings", () => {
      const finding = "Off by one <!-- gustwork:finding 0123456789abcdef -->";
      const posted = async () => {
        const pr = await open({ "src/a.txt": "one\ntwo\nthree\n" });
        await w.forge.postReview({ repo: w.repo, pr: pr.number, body: "Summary <!-- gustwork:review o1 -->", commitId: pr.sha, comments: [{ path: "src/a.txt", line: 2, body: finding }] });
        await w.comment(pr.number, "Rename this to four", { path: "src/a.txt", line: 3 });
        await w.comment(pr.number, "Please add a test for the empty case");
        const own = await eventually(
          () => w.forge.reviewThreads({ repo: w.repo, pr: pr.number, own: true }),
          (t) => t.length >= 1,
        );
        return { pr, own };
      };

      it("lists the line threads it started, and none a person started", async () => {
        const { pr, own } = await posted();
        expect(own).toHaveLength(1);
        expect(own[0]).toMatchObject({ path: "src/a.txt", line: 2, resolved: false, replies: [] });
        expect(own[0]!.body).toContain("gustwork:finding 0123456789abcdef");
        // And the other way round: its own finding is not among the threads people started.
        const people = await eventually(
          () => w.forge.reviewThreads({ repo: w.repo, pr: pr.number }),
          (t) => t.length >= 2,
        );
        expect(people.map((t) => t.id)).not.toContain(own[0]!.id);
      });

      it("answers a thread it started", async () => {
        const { pr, own } = await posted();
        await w.forge.replyToReviewThread({ repo: w.repo, pr: pr.number, thread: own[0]!.id, body: "Fixed in `abc1234`." });
        const after = await eventually(
          () => w.forge.reviewThreads({ repo: w.repo, pr: pr.number, own: true }),
          (t) => t.some((x) => x.replies.length > 0),
        );
        expect(after).toHaveLength(1);
        expect(after[0]!.replies).toEqual([expect.objectContaining({ own: true, body: expect.stringContaining("Fixed in") })]);
      });

      it("says whether it can resolve a thread", () => {
        expect(w.forge.resolvesThreads === true).toBe(typeof w.forge.resolveThread === "function");
        expect(w.forge.resolvesThreads === true).toBe(!skipped.has("resolve-thread"));
      });

      it.skipIf(skipped.has("resolve-thread"))("resolves a thread it started, and leaves the threads of people as they are", async () => {
        const { pr, own } = await posted();
        await w.forge.resolveThread!({ repo: w.repo, pr: pr.number, thread: own[0]!.id });
        const after = await eventually(
          () => w.forge.reviewThreads({ repo: w.repo, pr: pr.number, own: true }),
          (t) => t.some((x) => x.resolved),
        );
        expect(after).toHaveLength(1);
        expect(after[0]).toMatchObject({ id: own[0]!.id, resolved: true });
        // Resolving it again is not an error.
        await w.forge.resolveThread!({ repo: w.repo, pr: pr.number, thread: own[0]!.id });
        const people = await w.forge.reviewThreads({ repo: w.repo, pr: pr.number });
        expect(people.length).toBeGreaterThanOrEqual(2);
        expect(people.every((t) => !t.resolved)).toBe(true);
      });
    });

    describe("conflicts with the base", () => {
      // A path of its own, so the base's new commit changes no other case's diff.
      const path = () => `conflicts/${Date.now().toString(36)}-${++n}.txt`;

      it("reports a change that merges into its base as clean", async () => {
        const pr = await open();
        const status = await eventually(
          () => w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number }),
          (s) => s.mergeable !== "unknown",
        );
        expect(status.mergeable).toBe("clean");
      });

      it("reports a change that conflicts with its base as conflicting, once the base moves", async () => {
        const file = path();
        const pr = await open({ [file]: "from the change\n" });
        // Somebody else lands the same file on the base, with other contents.
        await w.push(w.base, { [file]: "from the base\n" });
        const status = await eventually(
          () => w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number }),
          (s) => s.mergeable === "conflicting",
        );
        expect(status.mergeable).toBe("conflicting");
        expect(status.state).toBe("open");
      });

      it("reports it as clean again once the branch takes the base's side in", async () => {
        const file = path();
        const pr = await open({ [file]: "from the change\n" });
        await w.push(w.base, { [file]: "from the base\n", [`${file}.other`]: "more\n" });
        await eventually(
          () => w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number }),
          (s) => s.mergeable === "conflicting",
        );
        await w.push(pr.head, { [file]: "from the base\n" });
        const status = await eventually(
          () => w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number }),
          (s) => s.mergeable === "clean",
        );
        expect(status.mergeable).toBe("clean");
      });

      it("doesn't call a closed change conflicting", async () => {
        const file = path();
        const pr = await open({ [file]: "from the change\n" });
        await w.push(w.base, { [file]: "from the base\n" });
        await w.forge.closePullRequest({ repo: w.repo, pr: pr.number });
        expect((await w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number })).mergeable).not.toBe("conflicting");
      });
    });

    describe("stacks", () => {
      it("retargets a change onto another base branch", async () => {
        const lower = await open({ "src/lower.txt": "lower\n" });
        const upperHead = branch();
        await w.push(upperHead, { "src/upper.txt": "upper\n" }, lower.head);
        const upper = await w.forge.openPullRequest({ repo: w.repo, head: upperHead, base: lower.head, title: "Upper", body: "" });
        expect((await w.forge.findPullRequest({ repo: w.repo, head: upperHead }))?.base).toBe(lower.head);
        await w.forge.updatePullRequestBase({ repo: w.repo, pr: upper.number, base: w.base });
        const status = await eventually(
          () => w.forge.pullRequestStatus({ repo: w.repo, pr: upper.number }),
          (s) => s.base === w.base,
        );
        expect(status.base).toBe(w.base);
      });

      it("closes a change without merging it", async () => {
        const pr = await open();
        await w.forge.closePullRequest({ repo: w.repo, pr: pr.number });
        const status = await w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number });
        expect(status.state).toBe("closed");
        expect(status.closedAt).toBeInstanceOf(Date);
        expect(status.mergedAt ?? null).toBeNull();
        expect(await w.forge.findPullRequest({ repo: w.repo, head: pr.head })).toBeUndefined();
      });

      it.skipIf(skipped.has("reopen"))("reports a closed change that somebody opened again as open", async (ctx) => {
        if (!w.reopen) return ctx.skip();
        const pr = await open();
        await w.forge.closePullRequest({ repo: w.repo, pr: pr.number });
        expect((await w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number })).state).toBe("closed");
        await w.reopen(pr.number);
        const status = await eventually(
          () => w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number }),
          (s) => s.state === "open",
        );
        expect(status).toMatchObject({ state: "open", headSha: pr.sha, base: w.base });
        expect(status.closedAt ?? null).toBeNull();
        expect(status.mergedAt ?? null).toBeNull();
        // It is the branch's open change again: a continued run reuses it.
        expect(await w.forge.findPullRequest({ repo: w.repo, head: pr.head })).toEqual({ number: pr.number, url: pr.url, base: w.base });
      });

      it("deletes a branch, and says so when it was already gone", async () => {
        const pr = await open();
        await w.forge.closePullRequest({ repo: w.repo, pr: pr.number });
        expect(await w.forge.deleteBranch({ repo: w.repo, branch: pr.head })).toBe(true);
        await eventually(
          () => w.resolveRef(`refs/heads/${pr.head}`),
          (sha) => sha === undefined,
        );
        expect(await w.resolveRef(`refs/heads/${pr.head}`)).toBeUndefined();
        // A clean-up that runs twice finds nothing left to do; the base branch is untouched.
        expect(await w.forge.deleteBranch({ repo: w.repo, branch: pr.head })).toBe(false);
        expect(await w.resolveRef(`refs/heads/${w.base}`)).toBeDefined();
        expect((await w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number })).state).toBe("closed");
      });

      it("refuses to delete a branch of a repository it can't reach", async () => {
        await expect(w.forge.deleteBranch({ repo: w.missingRepo, branch: "gustwork/nothing" })).rejects.toBeInstanceOf(RepoUnreachable);
      });

      it("keeps a merged change's head commit, and its ref, after the branch is deleted", async () => {
        const pr = await open(undefined, false);
        expect((await w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number })).mergeSha ?? null).toBeNull();
        await w.merge(pr.number);
        await w.deleteBranch(pr.head);
        const status = await eventually(
          () => w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number }),
          (s) => s.state === "merged",
        );
        expect(status).toMatchObject({ state: "merged", headSha: pr.sha });
        expect(status.mergedAt).toBeInstanceOf(Date);
        // The commit that landed, which deploy reports name (docs/deploys.md): the base branch's tip right after the merge.
        expect(status.mergeSha).toBe(await w.resolveRef(`refs/heads/${w.base}`));
        expect((await w.forge.pullRequest({ repo: w.repo, number: pr.number })).merged).toBe(true);
        // What a restack fetches to drop the merged change's commits (engine.ts). Where the ref is a merge
        // that goes away with the change (Azure DevOps), the engine fetches the head commit by itself instead.
        // A host with no such ref ("change-ref") names a branch to fetch instead (`Forge.changeHead`).
        if (!changeRefIsMerge(opts.kind) && !skipped.has("change-ref")) expect(await w.resolveRef(changeRef(opts.kind, pr.number))).toBe(pr.sha);
      });

      it("serves an open change under a ref, holding its head commit", async () => {
        const pr = await open();
        // A host with no head ref of its own names a branch to fetch instead (`Forge.changeHead`).
        const ref = w.forge.changeHead ? await w.forge.changeHead({ repo: w.repo, pr: pr.number }) : changeRef(opts.kind, pr.number);
        const at = await eventually(
          () => w.resolveRef(ref),
          (sha) => Boolean(sha),
        );
        if (!changeRefIsMerge(opts.kind)) return expect(at).toBe(pr.sha);
        // A merge of the change into its base: what a review fetches, and checks out the second parent of (engine.ts).
        if (!w.parents) throw new Error("the world under test can't read a commit's parents");
        expect(await w.parents(at!)).toEqual([expect.any(String), pr.sha]);
      });

      it("reads the commit a branch points at", async () => {
        const head = branch();
        const sha = await w.push(head, { "x.txt": "x\n" });
        expect(await w.forge.branchHead?.({ repo: w.repo, branch: head })).toBe(sha);
      });

      it("refuses to read the head of a branch that isn't there", async () => {
        await expect(w.forge.branchHead!({ repo: w.repo, branch: "gustwork/conformance-no-such-branch" })).rejects.toThrow();
      });

      it("names the repository's default branch", async () => {
        expect(await w.forge.defaultBranch!({ repo: w.repo })).toBe(w.base);
        await expect(w.forge.defaultBranch!({ repo: w.missingRepo })).rejects.toThrow();
      });

      it("suggests branches, narrowed by what was typed", async () => {
        const stamp = `${Date.now().toString(36)}-${++n}`;
        // Slashes, as in release/2.4: the commonest base that isn't the default branch.
        const [a, b] = [`gustwork/conformance-release-${stamp}/2.4`, `gustwork/conformance-release-${stamp}/2.5`];
        await w.push(a, { "a.txt": "a\n" });
        await w.push(b, { "b.txt": "b\n" });
        const typed = await eventually(
          () => w.forge.branches!({ repo: w.repo, query: `gustwork/conformance-release-${stamp}/` }),
          (names) => names.length === 2,
        );
        expect([...typed].sort()).toEqual([a, b]);
        expect(await w.forge.branches!({ repo: w.repo, query: a })).toEqual([a]);
        expect(await w.forge.branches!({ repo: w.repo, query: `gustwork/conformance-nothing-${stamp}` })).toEqual([]);
        // Nothing typed: any branches, never more than asked for.
        const any = await w.forge.branches!({ repo: w.repo, limit: 2 });
        expect(any).toHaveLength(2);
        expect(await w.forge.branches!({ repo: w.repo, query: w.base })).toContain(w.base);
      });
    });

    describe("reading files", () => {
      it("reads the matching files directly inside a directory", async () => {
        const files = await w.forge.readFiles({ repo: w.repo, ref: w.base, dir: "docs", match: (name) => name.endsWith(".md") });
        expect(files).toEqual([{ path: "docs/guide.md", content: "# Guide\n" }]);
      });

      it("treats a missing directory as empty", async () => {
        expect(await w.forge.readFiles({ repo: w.repo, ref: w.base, dir: ".gustwork/blueprints", match: () => true })).toEqual([]);
      });
    });

    describe("a rate limit", () => {
      it("waits as long as the host asks, then sends the request again: a read, and a write once", async (ctx) => {
        if (!w.rateLimit) return ctx.skip();
        const pr = await open();
        const read = w.rateLimit(2, 7);
        expect((await w.forge.pullRequestStatus({ repo: w.repo, pr: pr.number })).state).toBe("open");
        expect(read.refused()).toBe(2);
        expect(read.waited()).toHaveLength(2);
        for (const ms of read.waited()) expect(ms).toBeGreaterThanOrEqual(7000);
        // A 429 means the host did nothing, so a write is sent again too, and lands once.
        const write = w.rateLimit(1, 3);
        await w.forge.postReview({ repo: w.repo, pr: pr.number, body: "Posted once <!-- gustwork:review 5 -->" });
        expect(write.refused()).toBe(1);
        expect(write.waited()).toEqual([expect.any(Number)]);
        expect(write.waited()[0]).toBeGreaterThanOrEqual(3000);
        expect(await w.forge.reviewHistory({ repo: w.repo, pr: pr.number })).toEqual([expect.stringContaining("gustwork:review 5")]);
      });
    });

    describe("a repository it can't reach", () => {
      it("says so, rather than failing some other way", async () => {
        // Not `readFiles`: GitHub answers a missing directory and a missing repository alike, and both read as empty.
        await expect(w.forge.pullRequestStatus({ repo: w.missingRepo, pr: 1 })).rejects.toBeInstanceOf(RepoUnreachable);
        await expect(w.forge.findPullRequest({ repo: w.missingRepo, head: "main" })).rejects.toBeInstanceOf(RepoUnreachable);
      });
    });

    describe("insights (the readiness report)", () => {
      it("lists every file on a branch and reads one", async () => {
        if (!w.forge.listFiles || !w.forge.readFile) throw new Error("the forge under test has no ForgeInsights");
        const files = await w.forge.listFiles({ repo: w.repo, ref: w.base });
        expect(files).toEqual(expect.arrayContaining(["README.md", "docs/guide.md", "docs/notes.txt"]));
        expect(files).not.toContain("docs");
        expect(await w.forge.readFile({ repo: w.repo, ref: w.base, path: "docs/guide.md" })).toBe("# Guide\n");
      });

      it.skipIf(skipped.has("check-history"))("reads the checks of a branch's latest commits, newest first", async () => {
        if (!w.forge.checkHistory) throw new Error("the forge under test has no ForgeInsights");
        const head = branch();
        const first = await w.push(head, { "h.txt": "1\n" });
        await w.ci(first, "unit", "failed", "boom");
        const second = await w.push(head, { "h.txt": "2\n" });
        await w.ci(second, "unit", "passed");
        const history = await w.forge.checkHistory({ repo: w.repo, branch: head, limit: 2 });
        expect(history.map((c) => c.sha)).toEqual([second, first]);
        expect(history[0]!.checks).toEqual([expect.objectContaining({ name: "unit", conclusion: "success" })]);
        expect(history[1]!.checks).toEqual([expect.objectContaining({ name: "unit", conclusion: "failure" })]);
        expect(history[0]!.checks[0]!.completedAt).toBeTruthy();
      });
    });

    describe("code search (the code host)", () => {
      it("reads a repository's default branch and every file at a commit", async () => {
        if (!w.codeHost) throw new Error("no code host under test");
        expect(w.codeHost.kind ?? "github").toBe(opts.kind);
        const head = await w.codeHost.head(w.repo);
        expect(head.defaultBranch).toBe(w.base);
        expect(head.commit).toMatch(/^[0-9a-f]{40,64}$/);
        const files = new Map<string, string>();
        for await (const f of w.codeHost.files(w.repo, head.commit)) files.set(f.path, Buffer.from(f.bytes).toString("utf8"));
        expect(files.get("docs/guide.md")).toBe("# Guide\n");
        expect(files.get("README.md")).toBe("# Demo\n");
      });

      it("says when a repository can't be read", async () => {
        if (!w.codeHost) throw new Error("no code host under test");
        await expect(w.codeHost.head(w.missingRepo)).rejects.toBeInstanceOf(RepoUnreachable);
      });
    });
  });
}
