import { afterEach, describe, expect, it } from "vitest";
import { codeHostTerms, forcePushBlocked, forcePushRefusal, type CodeHostKind, type RunEvent } from "../src/index";
import { cleanUpWorlds, RealGitWorld, type AgentTurn } from "./real-git-world";

/**
 * Restacks on hosts that forbid force-pushes (gustwork#205), against real git: merge restacks move
 * a stack with ordinary pushes only, and a refused force-push ends in "Needs you" with what to do.
 * The stand-in host refuses rewrites with a pre-receive hook, in each host's own words.
 */

afterEach(cleanUpWorlds);

const planOf = (steps: number) =>
  `# Plan\n\n## PR stack\n\n${Array.from({ length: steps }, (_, i) => `### PR ${i + 1}: Add file ${i + 1}\n- file-${i + 1}.txt\n`).join("\n")}`;
const addsFile = (t: AgentTurn) => t.write(`file-${t.n}.txt`, `change ${t.n}\n`);
/** Every PR appends its line to one file: each builds on the lines the PR below it added. */
const appendsLine = (t: AgentTurn) => t.write("shared.txt", Array.from({ length: t.n }, (_, i) => `line ${i + 1}\n`).join(""));
/** The lines `head` adds to shared.txt against `base`, as the code host's diff shows them. */
const added = (w: RealGitWorld, base: string, head: string) =>
  w
    .git("diff", `${base}...${head}`, "--", "shared.txt")
    .split("\n")
    .filter((l) => /^[+-][^+-]/.test(l))
    .map((l) => (l.startsWith("+") ? l.slice(1) : l));
const branch = "gustwork/my-plan-abc123";
const step = (n: number) => `${branch}/pr-${n}`;
const logs = (events: RunEvent[]) => events.flatMap((e) => (e.type === "log" ? [e.message] : []));
const merged = <T extends { position: number }>(stack: T[], ...positions: number[]) => stack.map((x) => (positions.includes(x.position) ? { ...x, state: "merged" as const } : x));

/** What each host says when it refuses a push that rewrites a branch. From their docs and error reports. */
const REFUSALS: { kind: CodeHostKind; name: string; words: string }[] = [
  { kind: "github", name: "GitHub", words: "error: GH013: Repository rule violations found for refs/heads/gustwork/x.\n- Cannot force-push to this branch" },
  { kind: "gitlab", name: "GitLab", words: "GitLab: You are not allowed to force push code to a protected branch on this project." },
  { kind: "bitbucket", name: "Bitbucket", words: "Permission denied to update branch gustwork/x.\nRewriting branch history is not allowed." },
  { kind: "bitbucket-dc", name: "Bitbucket", words: "Force-pushing to this branch is not allowed by a branch permission." },
  { kind: "azure-devops", name: "Azure DevOps", words: "TF401027: You need the Git 'ForcePush' permission to perform this action." },
];

describe("restacking where force-pushes are forbidden", { timeout: 60_000 }, () => {
  it("merge mode restacks a three-PR stack after PR 1 merges without a force-push, and each PR shows only its own changes", async () => {
    const w = new RealGitWorld();
    const built = await w.run("implement-stack", { branch, plan: planOf(3) }, addsFile);
    expect(built.result.status).toBe("succeeded");
    const before = { two: w.git("rev-parse", step(2)), three: w.git("rev-parse", step(3)) };
    w.squashMerge(1);
    expect(w.changed(step(2), "main")).toEqual(["file-1.txt", "file-2.txt"]);
    w.forbidForcePushes("error: GH013: Repository rule violations found.\n- Cannot force-push to this branch");

    const { result, stack, events, turns } = await w.run("restack-stack", { branch, stack: merged(built.stack, 1), restackMode: "merge" });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe("succeeded");
    expect(turns).toBe(0);
    expect(stack.map((x) => x.state)).toEqual(["merged", "in_review", "in_review"]);
    // No push was refused, and nothing anybody reviewed was rewritten: the old heads are still in each branch.
    expect(w.refusedPushes).toBe(0);
    expect(w.git("merge-base", "--is-ancestor", before.two, step(2))).toBe("");
    expect(w.git("merge-base", "--is-ancestor", before.three, step(3))).toBe("");
    expect(w.log(step(2))[0]).toBe(`Merge main into ${step(2)}`);
    expect(w.log(step(3))[0]).toBe(`Merge ${step(2)} into ${step(3)}`);
    expect(w.forge.open()).toEqual([`${step(2)} -> main`, `${step(3)} -> ${step(2)}`]);
    expect(w.changed(step(2), "main")).toEqual(["file-2.txt"]);
    expect(w.changed(step(3), step(2))).toEqual(["file-3.txt"]);
    expect(logs(events).some((m) => m.includes("without a force-push"))).toBe(true);
    expect((await w.forge.pullRequestStatus({ repo: "acme/demo", pr: 3 })).headSha).toBe(w.git("rev-parse", step(3)));
  });

  it("merge mode moves the stack again after the next PR merges, and after a merge commit", async () => {
    const w = new RealGitWorld();
    w.forbidForcePushes("Cannot force-push to this branch");
    const built = await w.run("implement-stack", { branch, plan: planOf(3) }, addsFile);
    w.squashMerge(1);
    const first = await w.run("restack-stack", { branch, stack: merged(built.stack, 1), restackMode: "merge" });
    expect(first.result.status, first.result.error).toBe("succeeded");
    // PR 2, now holding a merge of main, is squash-merged too.
    w.squashMerge(2);
    const second = await w.run("restack-stack", { branch, stack: merged(first.stack, 1, 2), restackMode: "merge" });
    expect(second.result.status, second.result.error).toBe("succeeded");
    expect(w.refusedPushes).toBe(0);
    expect(w.forge.open()).toEqual([`${step(3)} -> main`]);
    expect(w.changed(step(3), "main")).toEqual(["file-3.txt"]);
    // Running it once more finds nothing left to push.
    const again = await w.run("restack-stack", { branch, stack: merged(second.stack, 1, 2), restackMode: "merge" });
    expect(again.result.status, again.result.error).toBe("succeeded");
  });

  it("merge mode restacks pull requests that build on lines the squash-merged one below added, again after the next merge", async () => {
    const w = new RealGitWorld();
    w.forbidForcePushes("Cannot force-push to this branch");
    const built = await w.run("implement-stack", { branch, plan: planOf(3) }, appendsLine);
    expect(built.result.status, built.result.error).toBe("succeeded");
    const before = { two: w.git("rev-parse", step(2)), three: w.git("rev-parse", step(3)) };
    w.squashMerge(1);

    const first = await w.run("restack-stack", { branch, stack: merged(built.stack, 1), restackMode: "merge" });

    expect(first.result.status, first.result.error).toBe("succeeded");
    expect(w.git("show", `${step(2)}:shared.txt`)).toBe("line 1\nline 2");
    expect(w.git("show", `${step(3)}:shared.txt`)).toBe("line 1\nline 2\nline 3");
    // Each PR's diff is its own line only, and the merge is a merge of the real base on top of the old head.
    expect(added(w, "main", step(2))).toEqual(["line 2"]);
    expect(added(w, step(2), step(3))).toEqual(["line 3"]);
    expect(w.git("rev-parse", `${step(2)}^1`, `${step(2)}^2`).split("\n")).toEqual([before.two, w.git("rev-parse", "main")]);
    expect(w.git("rev-parse", `${step(3)}^1`)).toBe(before.three);
    expect(w.log(step(2))[0]).toBe(`Merge main into ${step(2)}`);

    // PR 2, now holding a merge of main, is squash-merged too: PR 3 builds on its line.
    w.squashMerge(2);
    const second = await w.run("restack-stack", { branch, stack: merged(first.stack, 1, 2), restackMode: "merge" });

    expect(second.result.status, second.result.error).toBe("succeeded");
    expect(w.refusedPushes).toBe(0);
    expect(w.forge.open()).toEqual([`${step(3)} -> main`]);
    expect(w.git("show", `${step(3)}:shared.txt`)).toBe("line 1\nline 2\nline 3");
    expect(added(w, "main", step(3))).toEqual(["line 3"]);
    expect(w.git("rev-parse", `${step(3)}^2`)).toBe(w.git("rev-parse", "main"));
  });

  it("merge mode keeps a commit that landed on the PR below before it merged, when nothing above touches its lines", async () => {
    const w = new RealGitWorld();
    const built = await w.run("implement-stack", { branch, plan: planOf(2) }, appendsLine);
    w.land(step(1), { "shared.txt": "line 1\n", "note.txt": "applied\n" }, "Apply suggestion");
    w.squashMerge(1);

    const { result } = await w.run("restack-stack", { branch, stack: merged(built.stack, 1), restackMode: "merge" });

    expect(result.status, result.error).toBe("succeeded");
    expect(w.git("show", `${step(2)}:note.txt`)).toBe("applied");
    expect(w.changed(step(2), "main")).toEqual(["shared.txt"]);
    expect(added(w, "main", step(2))).toEqual(["line 2"]);
  });

  // The same stack without the landed commit restacks cleanly (the test above the last): only
  // "Apply suggestion", which rewrites the line PR 2 builds on, makes this a conflict.
  it("merge mode stops at a pull request that conflicts with its new base, and leaves its branch alone", async () => {
    const w = new RealGitWorld();
    const built = await w.run("implement-stack", { branch, plan: planOf(2) }, (t) => t.write("shared.txt", t.n === 1 ? "one\n" : "one\ntwo\n"));
    w.land(step(1), { "shared.txt": "uno\n" }, "Apply suggestion");
    w.squashMerge(1);
    const tip = w.git("rev-parse", step(2));

    const { result, stack, repo } = await w.run("restack-stack", { branch, stack: merged(built.stack, 1), restackMode: "merge" });

    expect(result.status).toBe("needs_human");
    expect(result.error).toContain("Restack conflict: step 2 no longer merges cleanly with main");
    expect(result.error).toContain("shared.txt");
    expect(stack.map((x) => x.state)).toEqual(["merged", "needs_you"]);
    expect(w.git("rev-parse", step(2))).toBe(tip);
    expect(w.git("-C", repo, "status", "--porcelain", "--untracked-files=no")).toBe("");
  });

  it("merge mode takes a closed PR's changes out of the PR above with a new commit, when dropping them was the answer", async () => {
    const w = new RealGitWorld();
    w.forbidForcePushes("Cannot force-push to this branch");
    const built = await w.run("implement-stack", { branch, plan: planOf(3) }, addsFile);
    const before = w.git("rev-parse", step(3));
    await w.forge.closePullRequest({ repo: "acme/demo", pr: 2 });
    const stack = built.stack.map((x) => (x.position === 2 ? { ...x, state: "skipped" as const, afterClose: "drop" as const } : x));

    const run = await w.run("restack-stack", { branch, stack, restackMode: "merge" });

    expect(run.result.status, run.result.error).toBe("succeeded");
    expect(w.refusedPushes).toBe(0);
    expect(w.git("merge-base", "--is-ancestor", before, step(3))).toBe("");
    expect(w.log(step(3))[0]).toBe("Take the changes of PR 2 out: it was closed without merging");
    expect(w.forge.open()).toEqual([`${step(1)} -> main`, `${step(3)} -> ${step(1)}`]);
    expect(w.changed(step(3), step(1))).toEqual(["file-3.txt"]);
    expect(run.stack.find((x) => x.position === 2)).toMatchObject({ afterClose: "done" });
  });

  it("rebase mode drops a closed PR's commits from the PR above, also when the PR below it never moved", async () => {
    const w = new RealGitWorld();
    const built = await w.run("implement-stack", { branch, plan: planOf(3) }, addsFile);
    await w.forge.closePullRequest({ repo: "acme/demo", pr: 2 });
    const stack = built.stack.map((x) => (x.position === 2 ? { ...x, state: "skipped" as const, afterClose: "drop" as const } : x));

    const run = await w.run("restack-stack", { branch, stack });

    expect(run.result.status, run.result.error).toBe("succeeded");
    expect(w.log(step(3))).toEqual(["gustwork: PR 3 Add file 3", "gustwork: PR 1 Add file 1", "init"]);
    expect(w.changed(step(3), step(1))).toEqual(["file-3.txt"]);
  });

  it.each(REFUSALS)("ends in Needs you when $name ($kind) refuses the force-push, saying what was refused and what to do", async ({ kind, name, words }) => {
    const w = new RealGitWorld();
    w.forge.kind = kind;
    const built = await w.run("implement-stack", { branch, plan: planOf(3) }, addsFile);
    expect(built.result.status, built.result.error).toBe("succeeded");
    const tips = { two: w.git("rev-parse", step(2)), three: w.git("rev-parse", step(3)) };
    w.squashMerge(1);
    w.forbidForcePushes(words);

    const { result, stack } = await w.run("restack-stack", { branch, stack: merged(built.stack, 1) });

    expect(result.status).toBe("needs_human");
    expect(w.refusedPushes).toBe(1);
    expect(result.error).toContain(`Couldn't restack step 2: ${name} refused the force-push to the branch \`${step(2)}\`. Nothing was pushed to it.`);
    expect(result.error).toContain(words.split("\n").at(-1));
    expect(result.error).toContain(`Switch this workspace to merge restacks (workspace settings → Restacking), or allow force-pushes on \`gustwork/\` branches on ${name}, then retry the step.`);
    // The step that was refused needs a person; the one above it was never touched.
    expect(stack.map((x) => x.state)).toEqual(["merged", "needs_you", "in_review"]);
    expect(stack[1]!.detail).toContain("refused the force-push");
    expect(w.git("rev-parse", step(2))).toBe(tips.two);
    expect(w.git("rev-parse", step(3))).toBe(tips.three);

    // Someone switches the workspace to merge restacks and retries the step: the same stack moves.
    const retried = await w.run("restack-stack", { branch, stack, restackMode: "merge" });
    expect(retried.result.status, retried.result.error).toBe("succeeded");
    expect(retried.stack.map((x) => [x.state, x.detail])).toEqual([
      ["merged", undefined],
      ["in_review", undefined],
      ["in_review", undefined],
    ]);
    expect(w.refusedPushes).toBe(1);
    expect(w.changed(step(2), "main")).toEqual(["file-2.txt"]);
    expect(w.changed(step(3), step(2))).toEqual(["file-3.txt"]);
  });

  it("rebase mode warns on the step before force-pushing a pull request a person already reviewed", async () => {
    const w = new RealGitWorld();
    const built = await w.run("implement-stack", { branch, plan: planOf(3) }, addsFile);
    w.squashMerge(1);
    const status = w.forge.pullRequestStatus.bind(w.forge);
    w.forge.pullRequestStatus = async (o) => ({ ...(await status(o)), ...(o.pr === 2 ? { review: { state: "approved" as const, by: ["ada"] }, firstReviewedAt: new Date(0) } : {}) });

    const { result, events } = await w.run("restack-stack", { branch, stack: merged(built.stack, 1) });

    expect(result.status, result.error).toBe("succeeded");
    const warnings = logs(events).filter((m) => m.startsWith("Warning:"));
    expect(warnings).toEqual([expect.stringContaining("PR 2 (#2) was already reviewed by ada. Force-pushing the restack can mark earlier review comments outdated")]);

    // A merge restack rewrites nothing, so it has nothing to warn about.
    const w2 = new RealGitWorld();
    const built2 = await w2.run("implement-stack", { branch, plan: planOf(2) }, addsFile);
    w2.squashMerge(1);
    const status2 = w2.forge.pullRequestStatus.bind(w2.forge);
    w2.forge.pullRequestStatus = async (o) => ({ ...(await status2(o)), review: { state: "approved" as const, by: ["ada"] } });
    const quiet = await w2.run("restack-stack", { branch, stack: merged(built2.stack, 1), restackMode: "merge" });
    expect(quiet.result.status, quiet.result.error).toBe("succeeded");
    expect(logs(quiet.events).filter((m) => m.startsWith("Warning:"))).toEqual([]);
  });
});

describe("forcePushRefusal", () => {
  it("is the host's own lines for a refused rewrite, on every host", () => {
    for (const { words } of REFUSALS) {
      const output = `${words.split("\n").map((l) => `remote: ${l}`).join("\n")}\nTo https://example.com/acme/demo.git\n ! [remote rejected] gustwork/x -> gustwork/x (pre-receive hook declined)\nerror: failed to push some refs`;
      expect(forcePushRefusal(output)).toContain(words.split("\n").at(-1));
    }
    expect(forcePushRefusal(" ! [remote rejected] x -> x (protected branch hook declined)")).toBeDefined();
    expect(forcePushRefusal("remote: error: denying non-fast-forward refs/heads/x (you should pull first)")).toBeDefined();
  });

  it("is nothing for a failure no rule caused", () => {
    // Somebody pushed in between: the lease no longer holds. A retry fixes it; no setting does.
    expect(forcePushRefusal(" ! [rejected] x -> x (stale info)\nerror: failed to push some refs")).toBeUndefined();
    expect(forcePushRefusal("fatal: unable to access 'https://example.com/': Could not resolve host: example.com")).toBeUndefined();
    expect(forcePushRefusal("")).toBeUndefined();
    // A hook that declined the push for a reason of its own: merge restacks would not help.
    const declined = " ! [remote rejected] x -> x (pre-receive hook declined)\nerror: failed to push some refs";
    expect(forcePushRefusal(`remote: GitLab: File "big.bin" is larger than the allowed size of 100 MiB.\n${declined}`)).toBeUndefined();
    expect(forcePushRefusal(`remote: error: GH006: Protected branch update failed for refs/heads/x.\nremote: error: Required status check "ci" is expected.\n${declined}`)).toBeUndefined();
    // The same lines with no reason given, or with one about rewriting, are a refused rewrite.
    expect(forcePushRefusal(declined)).toBeDefined();
    expect(forcePushRefusal(`remote: error: GH006: Protected branch update failed for refs/heads/x.\nremote: error: Cannot force-push to this branch\n${declined}`)).toContain("Cannot force-push");
  });

  it("names the branch itself when it has no prefix to allow", () => {
    expect(forcePushBlocked({ position: 2, branch: "feature", refused: "no" })).toContain("allow force-pushes on the branch `feature` on GitHub");
    expect(forcePushBlocked({ position: 2, branch: "bot/x/pr-2", refused: "no" }, codeHostTerms("gitlab"))).toContain("allow force-pushes on `bot/` branches on GitLab");
  });
});
