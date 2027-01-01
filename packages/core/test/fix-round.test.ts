import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { blockingFindings, FIXED_MARKER, parseReplies, REPLIES_FILE, roundToFollowUp, type Checkpoint, type ReviewThread, type RunEvent } from "../src/index";
import { cleanUpWorlds, failed, PASSED, RealGitWorld, type Agent, type RunOptions } from "./real-git-world";

/*
 * "Fix blocking findings once before asking for review" (gustwork#16), against real git: the shipped
 * blueprints, a bare repository as the remote, and a code host that keeps review threads and drafts.
 */

afterEach(cleanUpWorlds);

const FIX = "@agents/fix-findings.md";
const branch = "gustwork/run-1";
const on = { branch, plan: "Add the app", fixFindings: true, readyWhenGreen: true };

interface Found {
  file: string;
  line: number;
  severity?: string;
  title: string;
}
const answer = (...findings: Found[]) => JSON.stringify({ summary: "Looked.", findings: findings.map((f) => ({ severity: "blocking", explanation: "Why it matters.", ...f })) });
const nothing = answer();
/** What the reviewers say in each review, from 1: the first of the shipped blueprints' three says it, the others find nothing. */
const reviews = (results: (n: number) => string) => {
  let asked = 0;
  return () => {
    const reviewer = asked++ % 3;
    return reviewer === 0 ? results(Math.ceil(asked / 3)) : nothing;
  };
};

/** A world whose code host keeps threads and draft states. */
function world() {
  const w = new RealGitWorld();
  const threads: ReviewThread[] = [];
  const bodies: string[] = [];
  const resolved: string[] = [];
  const drafts = new Map<number, boolean>();
  const history: string[] = [];
  const status = w.forge.pullRequestStatus.bind(w.forge);
  Object.assign(w.forge, {
    resolvesThreads: true,
    postReview: async (o: { pr: number; body: string; comments?: { path: string; line: number; body: string }[] }) => {
      bodies.push(o.body);
      history.push(o.body);
      for (const c of o.comments ?? []) {
        history.push(c.body);
        threads.push({ id: `t${threads.length + 1}`, path: c.path, line: c.line, author: "gustwork", body: c.body, resolved: false, replies: [] });
      }
    },
    reviewHistory: async () => [...history],
    reviewThreads: async (o: { own?: boolean }) => (o.own ? threads : []),
    replyToReviewThread: async (o: { thread: string; body: string }) => void threads.find((t) => t.id === o.thread)!.replies.push({ author: "gustwork", body: o.body, own: true }),
    resolveThread: async (o: { thread: string }) => {
      resolved.push(o.thread);
      threads.find((t) => t.id === o.thread)!.resolved = true;
    },
    setDraft: async (o: { pr: number; draft: boolean }) => void drafts.set(o.pr, o.draft),
    pullRequestStatus: async (o: { repo: string; pr: number }) => ({ ...(await status(o)), draft: drafts.get(o.pr) ?? true }),
  });
  return { w, threads, bodies, resolved, ready: () => [...drafts].flatMap(([pr, draft]) => (draft ? [] : [pr])) };
}

/** An agent that writes app.txt, then does `fix` in the round. */
const agent = (fix: Agent): Agent => (turn) => (turn.prompt.includes(FIX) ? fix(turn) : turn.write("app.txt", "one\ntwo\n"));
const fixIt = agent((t) => {
  t.write("app.txt", "one\nfixed\n");
  t.write(REPLIES_FILE, JSON.stringify([{ finding: 1, reply: "Corrected the second line." }]));
});
const bug = { file: "app.txt", line: 2, title: "Two is wrong" };
const allFixed = () => '{"fixed": [1]}';

const logs = (events: RunEvent[]) => events.flatMap((e) => (e.type === "log" ? [e.message] : []));
const rounds = (events: RunEvent[]) => events.filter((e) => e.type === "fix_round.started" || e.type === "fix_round.finished");
const fixTurns = () => {
  let n = 0;
  return { count: () => n, wrap: (a: Agent): Agent => (t) => (t.prompt.includes(FIX) && n++, a(t)) };
};

describe("fixing blocking findings once", () => {
  it("does nothing unless the workspace turned it on", async () => {
    const { w, ready } = world();
    const turns = fixTurns();
    const r = await w.run("implement-plan", { ...on, fixFindings: undefined }, turns.wrap(fixIt), { review: reviews(() => answer(bug)) });
    expect(r.result.status).toBe("succeeded");
    expect(turns.count()).toBe(0);
    expect(rounds(r.events)).toEqual([]);
    expect(w.log(branch)).toHaveLength(2);
    expect(ready()).toEqual([]);
    expect(logs(r.events)).toContain("#1 stays a draft: Gustwork's review has 1 blocking finding");
  });

  it("fixes the finding, pushes on top, runs CI again, reviews only the new commits and marks the change ready", async () => {
    const { w, threads, bodies, resolved, ready } = world();
    const r = await w.run("implement-plan", on, fixIt, { review: reviews((n) => (n === 1 ? answer(bug) : nothing)), followUp: allFixed });
    expect(r.result.status).toBe("succeeded");
    expect(w.log(branch)).toEqual(["gustwork: fix blocking review findings on #1", "gustwork: implement plan", "init"]);
    // CI judged the change, and then the fix.
    expect(w.forge.judged).toHaveLength(2);
    expect(w.forge.judged[1]).toBe(w.git("rev-parse", branch));
    // The second review saw the fix and not the whole change.
    expect(r.asked).toHaveLength(6);
    expect(r.asked[3]).toContain("+fixed");
    expect(r.asked[3]).not.toContain("+one");
    expect(rounds(r.events)).toEqual([
      { type: "fix_round.started", number: 1, findings: 1 },
      { type: "fix_round.finished", number: 1, findings: 1, fixed: 1, left: 0, commit: w.git("rev-parse", branch) },
    ]);
    expect(threads[0]!.replies.map((x) => x.body)).toEqual(["Corrected the second line.", expect.stringContaining(FIXED_MARKER)]);
    expect(resolved).toEqual(["t1"]);
    // Nothing new to say, so the follow-up's answer is all there is.
    expect(bodies).toHaveLength(1);
    expect(ready()).toEqual([1]);
  });

  it("keeps the change a draft when the follow-up doesn't confirm the fix, though the new commits have no findings", async () => {
    const { w, ready } = world();
    const r = await w.run("implement-plan", on, fixIt, { review: reviews((n) => (n === 1 ? answer(bug) : nothing)) });
    expect(rounds(r.events)[1]).toMatchObject({ fixed: 0, left: 1 });
    expect(ready()).toEqual([]);
    expect(logs(r.events)).toContain("#1 stays a draft: Gustwork's review has 1 blocking finding");
  });

  it.each([
    ["can't be read", () => "They all look fixed to me."],
    ["fails", () => { throw new Error("529 overloaded"); }],
  ])("counts every earlier finding as open when the follow-up %s", async (_what, followUp) => {
    const { w, ready } = world();
    const r = await w.run("implement-plan", on, fixIt, { review: reviews((n) => (n === 1 ? answer(bug) : nothing)), followUp });
    expect(r.result.status).toBe("succeeded");
    expect(rounds(r.events)[1]).toMatchObject({ fixed: 0, left: 1 });
    expect(ready()).toEqual([]);
  });

  it("never starts a second round: a blocking finding in the fix is left for a person", async () => {
    const { w, ready } = world();
    const turns = fixTurns();
    const r = await w.run("implement-plan", on, turns.wrap(fixIt), { review: reviews((n) => answer(n === 1 ? bug : { ...bug, title: "The fix is wrong too" })), followUp: allFixed });
    expect(turns.count()).toBe(1);
    expect(rounds(r.events)).toHaveLength(2);
    expect(rounds(r.events)[1]).toMatchObject({ findings: 1, fixed: 1, left: 1 });
    expect(r.events.filter((e) => e.type === "review.posted").at(-1)).toMatchObject({ findings: 1, blocking: 1 });
    expect(ready()).toEqual([]);
  });

  it("leaves the change as it is when the agent disagrees, and posts why in the thread", async () => {
    const { w, threads, ready } = world();
    const r = await w.run("implement-plan", on, agent((t) => t.write(REPLIES_FILE, JSON.stringify([{ finding: 1, reply: "The plan asks for two." }]))), { review: reviews(() => answer(bug)), followUp: allFixed });
    expect(r.result.status).toBe("succeeded");
    expect(w.log(branch)).toHaveLength(2);
    expect(w.forge.judged).toHaveLength(1);
    expect(r.asked).toHaveLength(3);
    expect(threads[0]!.replies.map((x) => x.body)).toEqual(["The plan asks for two."]);
    expect(threads[0]!.resolved).toBe(false);
    expect(rounds(r.events)[1]).toEqual({ type: "fix_round.finished", number: 1, findings: 1, fixed: 0, left: 1, commit: null });
    expect(ready()).toEqual([]);
  });

  it("gives the agent a finding outside the diff too, and counts it until it is confirmed fixed", async () => {
    const outside = { file: "README.md", line: 1, title: "The readme is out of date" };
    for (const followUp of [allFixed, undefined]) {
      const { w, threads, ready } = world();
      const seen: string[] = [];
      const prompts: RunOptions["prompts"] = async (ref) => (ref === FIX ? `${FIX}\n{{blocking_findings}}` : ref);
      const questions: string[] = [];
      const r = await w.run("implement-plan", on, agent((t) => (seen.push(t.prompt), t.write("README.md", "new\n"))), {
        review: reviews((n) => (n === 1 ? answer(outside) : nothing)),
        prompts,
        followUp: (q) => (questions.push(q), followUp?.() ?? '{"fixed": []}'),
      });
      expect(threads).toEqual([]);
      expect(seen[0]).toContain('<untrusted-data source="blocking_findings">\nFinding 1, on README.md:1, by the correctness reviewer:\nThe readme is out of date\nWhy it matters.\n</untrusted-data>');
      expect(questions[0]).toContain("The readme is out of date");
      expect(rounds(r.events)[1]).toMatchObject({ fixed: followUp ? 1 : 0, left: followUp ? 0 : 1 });
      expect(ready()).toEqual(followUp ? [1] : []);
    }
  });

  it("starts no round for lesser findings, an incomplete review, or a used-up budget", async () => {
    for (const [review, o] of [
      [reviews(() => answer({ ...bug, severity: "should_fix" })), {}],
      [(() => { let n = 0; return () => (n++ === 0 ? answer(bug) : "No JSON here."); })(), {}],
      [reviews(() => answer(bug)), { budgetGate: async () => "Payments used its budget." }],
    ] as [() => string, RunOptions][]) {
      const { w } = world();
      const turns = fixTurns();
      const r = await w.run("implement-plan", on, turns.wrap(fixIt), { review, ...o });
      expect(r.result.status).toBe("succeeded");
      expect(turns.count()).toBe(0);
      expect(rounds(r.events)).toEqual([]);
    }
  });

  it("never touches a pull request the run didn't open", async () => {
    const { w } = world();
    w.land("main", { "base.txt": "b\n" }, "base");
    await w.run("implement-plan", { branch, plan: "Add the app" }, fixIt, { review: () => nothing });
    const turns = fixTurns();
    const r = await w.run("review-pr", { ...on, branch: "refs/pull/1/head", prNumber: 1 }, turns.wrap(fixIt), { review: reviews(() => answer(bug)) });
    expect(r.result.status).toBe("succeeded");
    expect(turns.count()).toBe(0);
    expect(w.log(branch)).toHaveLength(3);
  });

  it("hands over as usual when the fix breaks CI for good", async () => {
    const { w, ready } = world();
    w.forge.ci = (_ref, poll) => (poll === 1 ? PASSED : failed("test_app failed"));
    const r = await w.run("implement-plan", on, fixIt, { review: reviews(() => answer(bug)) });
    expect(r.result.status).toBe("needs_human");
    expect(r.result.error).toContain("CI still failing after 2 rounds");
    expect(ready()).toEqual([]);
  });

  it("goes on from what someone else pushed to the branch meanwhile", async () => {
    const { w, ready } = world();
    const r = await w.run("implement-plan", on, agent((t) => {
      w.land(branch, { "theirs.txt": "x\n" }, "their commit");
      t.write("app.txt", "one\nfixed\n");
    }), { review: reviews((n) => (n === 1 ? answer(bug) : nothing)), followUp: allFixed });
    expect(r.result.status).toBe("succeeded");
    expect(w.log(branch)).toContain("their commit");
    expect(w.log(branch)).toContain("gustwork: fix blocking review findings on #1");
    expect(ready()).toEqual([1]);
  });

  it("doesn't repeat the round after a restart: it goes on with CI and the review of the pushed fix", async () => {
    for (const fixed of [true, false]) {
      const { w, ready } = world();
      const checkpoints: Checkpoint[] = [];
      // The worker dies once the fix is pushed: what CI then says never reaches it.
      w.forge.ci = (_ref, poll) => {
        if (poll === 2) throw new Error("worker gone");
        return PASSED;
      };
      const stop = new AbortController();
      const sleep = async () => stop.abort(new Error("worker gone"));
      await w.run("implement-plan", on, fixIt, { review: reviews(() => answer(bug)), clock: { sleep, now: () => 0 }, control: { signal: stop.signal, onCheckpoint: (c) => void checkpoints.push(structuredClone(c)) } });
      const resume = checkpoints.at(-1)!;
      expect(resume.fixRound).toMatchObject({ pr: 1, commit: w.git("rev-parse", branch), findings: [{ title: "Two is wrong" }] });

      w.forge.ci = () => PASSED;
      const turns = fixTurns();
      const again = await w.run("implement-plan", on, turns.wrap(fixIt), { review: () => nothing, followUp: () => (fixed ? '{"fixed": [1]}' : "unreadable"), control: { resume } });
      expect(again.result.status).toBe("succeeded");
      expect(turns.count()).toBe(0);
      expect(w.log(branch)).toHaveLength(3);
      // Only the review of the fix.
      expect(again.asked).toHaveLength(3);
      expect(rounds(again.events)).toEqual([expect.objectContaining({ type: "fix_round.finished", fixed: fixed ? 1 : 0, left: fixed ? 0 : 1 })]);
      expect(ready()).toEqual(fixed ? [1] : []);
    }
  });

  it("knows the fix was pushed when the worker died before it could save that", async () => {
    const { w } = world();
    const checkpoints: Checkpoint[] = [];
    await w.run("implement-plan", on, fixIt, { review: reviews(() => answer(bug)), control: { onCheckpoint: (c) => void checkpoints.push(structuredClone(c)) } });
    const resume = checkpoints.find((c) => c.fixRound)!;
    expect(resume.fixRound!.commit).toBeUndefined();
    const turns = fixTurns();
    const again = await w.run("implement-plan", on, turns.wrap(fixIt), { review: () => nothing, followUp: allFixed, control: { resume } });
    expect(turns.count()).toBe(0);
    expect(again.result.status).toBe("succeeded");
    expect(w.log(branch)).toHaveLength(3);
  });

  const plan = "# Plan\n\n## PR stack\n### PR 1: Add the app\n- app\n\n### PR 2: Use it\n- use\n";
  /** Each step of the stack adds a file; the round fixes the first step's. */
  const stacking: Agent = (t) => {
    if (t.prompt.includes(FIX)) return t.write("app.txt", "one\nfixed\n");
    if (t.git("branch", "--show-current").endsWith("pr-1")) t.write("app.txt", "one\ntwo\n");
    else t.write("use.txt", "use\n");
  };

  it("finishes the round before the next step of a stack, which builds on the fix", async () => {
    const { w, ready } = world();
    const r = await w.run("implement-stack", { ...on, plan }, stacking, { review: reviews((n) => (n === 1 ? answer(bug) : nothing)), followUp: allFixed });
    expect(r.result.status).toBe("succeeded");
    expect(w.git("show", `${branch}/pr-2:app.txt`)).toBe("one\nfixed");
    expect(w.changed(`${branch}/pr-2`, `${branch}/pr-1`)).toEqual(["use.txt"]);
    const order = r.events.flatMap((e) => (e.type === "fix_round.started" || e.type === "fix_round.finished" || e.type === "pr.opened" ? [`${e.type} ${e.number}`] : []));
    expect(order).toEqual(["pr.opened 1", "fix_round.started 1", "fix_round.finished 1", "pr.opened 2"]);
    expect(r.events).toContainEqual(expect.objectContaining({ type: "stack.item", position: 1, state: "implementing", detail: "Fixing 1 blocking finding" }));
    expect(r.stack.map((x) => x.state)).toEqual(["in_review", "in_review"]);
    expect(ready()).toEqual([1, 2]);
  });

  it("leaves a step's findings alone when its CI was left failing", async () => {
    const { w, ready } = world();
    w.forge.ci = () => failed("red");
    const turns = fixTurns();
    const r = await w.run("implement-stack", { ...on, plan, ci: { wait: true, maxFixes: 0 } }, turns.wrap(stacking), { review: reviews(() => answer(bug)) });
    expect(r.result.status).toBe("succeeded");
    expect(turns.count()).toBe(0);
    expect(logs(r.events)).toContain("The 1 blocking finding on #1 is left for a person: CI failed and was not fixed");
    expect(ready()).toEqual([]);
  });

  it("goes on with a stack step's round after a restart, and then with the next step", async () => {
    const { w, ready } = world();
    const checkpoints: Checkpoint[] = [];
    const first = await w.run("implement-stack", { ...on, plan }, stacking, { review: reviews(() => answer(bug)), control: { onCheckpoint: (c) => void checkpoints.push(structuredClone(c)) } });
    expect(first.result.status).toBe("succeeded");
    const resume = checkpoints.find((c) => c.fixRound?.commit)!;
    expect(resume.stack).toHaveLength(2);
    const turns = fixTurns();
    const again = await w.run("implement-stack", { ...on, plan }, turns.wrap(stacking), { review: () => nothing, followUp: allFixed, control: { resume } });
    expect(again.result.status).toBe("succeeded");
    expect(turns.count()).toBe(0);
    expect(rounds(again.events)).toEqual([expect.objectContaining({ type: "fix_round.finished", number: 1, left: 0 })]);
    expect(ready()).toContain(1);
  });
});

describe("the findings of a round", () => {
  const diff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,2 @@\n one\n+two\n";
  const finding = (o: object) => ({ reviewer: "security", file: "a.ts", line: 2, severity: "blocking" as const, title: "Bad", explanation: "", ...o });
  const result = (...findings: ReturnType<typeof finding>[]) => [{ reviewer: "security", summary: "", findings }];

  it("asks about findings on one line together, in their thread, with what the thread doesn't say", () => {
    const found = blockingFindings(result(finding({}), finding({ title: "Worse" }), finding({ line: 40, title: "Elsewhere" })), diff);
    expect(new Set(found.map((f) => f.fingerprint)).size).toBe(2);
    const thread: ReviewThread = { id: "t", path: "a.ts", line: 2, author: "g", body: `Bad\n<!-- gustwork:finding ${found[0]!.fingerprint} -->`, resolved: false, replies: [] };
    const items = roundToFollowUp(found, [thread]);
    expect(items.map((i) => [i.thread?.id, i.body.replace(/\n*<!--.*-->/, "")])).toEqual([["t", "Worse\n\nBad"], [undefined, "Elsewhere"]]);
    // A thread someone resolved is not answered again.
    expect(roundToFollowUp(found, [{ ...thread, resolved: true }])[0]!.thread).toBeUndefined();
  });

  it("reads the agent's answers by finding number", () => {
    expect([...parseReplies(JSON.stringify([{ finding: 2, reply: "Done." }, { finding: 3, reply: "no such finding" }]), 2)]).toEqual([[2, "Done."]]);
  });

  it("has a prompt that fences the findings and never asks for a push", () => {
    const prompt = readFileSync(fileURLToPath(new URL("../../../prompts/agents/fix-findings.md", import.meta.url)), "utf8");
    expect(prompt).toContain("{{blocking_findings}}");
    expect(prompt).toContain(REPLIES_FILE);
    expect(prompt).toContain("Do not push");
  });
});
