import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RESUMED_PUSHED, RESUMED_WITH_WORK, type Checkpoint, type RunControl, type RunEvent, type Wip } from "../src/index";
import { cleanUpWorlds, PASSED, PENDING, RealGitWorld, type AgentTurn } from "./real-git-world";

/**
 * A worker restart in the middle of a run (gustwork#236), against real git: the first attempt is
 * stopped, the second gets its checkpoint and the agent work it saved, as the worker passes them.
 */

afterEach(cleanUpWorlds);

const branch = "gustwork/my-plan-abc123";
const step = (n: number) => `${branch}/pr-${n}`;
const logged = (events: RunEvent[], text: string) => events.some((e) => e.type === "log" && e.message.includes(text));
const resumedNote = (t: AgentTurn) => t.prompt.includes("the machine you ran on was restarted");

/** What the worker keeps of one attempt: its last checkpoint and saved work, as the next attempt gets them. */
function attempt(o: { keepWorkOnStop?: boolean; resumeFrom?: { checkpoint?: Checkpoint; wip?: Wip | null } } = {}) {
  const controller = new AbortController();
  const kept: { checkpoint?: Checkpoint; wip?: Wip | null; saves: number } = { saves: 0 };
  const control: RunControl = {
    signal: controller.signal,
    resume: o.resumeFrom?.checkpoint,
    wip: o.resumeFrom?.wip ?? undefined,
    onCheckpoint: (c) => void (kept.checkpoint = c),
    saveWip: async (w) => {
      kept.wip = w;
      kept.saves++;
    },
    keepWorkOnStop: () => o.keepWorkOnStop ?? false,
  };
  return { control, kept, stop: () => controller.abort(new Error("The worker is shutting down")) };
}

describe("resuming after a worker restart", { timeout: 60_000 }, () => {
  it("puts the agent's unpushed work back and tells the agent, when the worker stopped mid-step", async () => {
    const w = new RealGitWorld();
    const first = attempt({ keepWorkOnStop: true });
    const one = await w.run(
      "implement-plan",
      { branch, plan: "# Plan\n\nAdd a feature." },
      (t) => {
        t.write("feature.txt", "half done\n");
        first.stop();
      },
      { control: first.control },
    );
    expect(one.result.status).toBe("cancelled");
    expect(first.kept.wip).toMatchObject({ step: "implement", final: false });
    expect(first.kept.wip!.patch).not.toBe("");
    expect(w.hasBranch(branch)).toBe(false);

    const second = attempt({ resumeFrom: first.kept });
    const seen: { resumed: boolean; present: boolean }[] = [];
    const two = await w.run(
      "implement-plan",
      { branch, plan: "# Plan\n\nAdd a feature." },
      (t) => {
        seen.push({ resumed: resumedNote(t), present: existsSync(join(t.repo, "feature.txt")) });
        t.write("feature.txt", "done\n");
      },
      { control: second.control },
    );
    expect(two.result.error).toBeUndefined();
    expect(two.result.status).toBe("succeeded");
    expect(logged(two.events, RESUMED_WITH_WORK)).toBe(true);
    expect(seen).toEqual([{ resumed: true, present: true }]);
    expect(w.git("show", `refs/heads/${branch}:feature.txt`)).toBe("done");
    // The push has the work: nothing is kept for a restart any more.
    expect(second.kept.wip).toBeNull();
  });

  it("doesn't run the agent again when it had finished and only the push was left", async () => {
    const w = new RealGitWorld();
    const first = attempt();
    // A crash right after the agent's step was saved: nothing saved the work on stop.
    first.control.onCheckpoint = (c) => {
      first.kept.checkpoint = c;
      if (c.completed.includes("implement")) first.stop();
    };
    await w.run("implement-plan", { branch, plan: "# Plan" }, (t) => t.write("feature.txt", "all done\n"), { control: first.control });
    expect(first.kept.wip).toMatchObject({ step: "implement", final: true });

    const second = attempt({ resumeFrom: first.kept });
    const two = await w.run("implement-plan", { branch, plan: "# Plan" }, () => {}, { control: second.control });
    expect(two.result.status).toBe("succeeded");
    expect(two.turns).toBe(0);
    expect(logged(two.events, "Skipping finished steps: implement")).toBe(true);
    expect(w.git("show", `refs/heads/${branch}:feature.txt`)).toBe("all done");
  });

  it("starts the step over when the saved work no longer applies", async () => {
    const w = new RealGitWorld();
    const first = attempt({ keepWorkOnStop: true });
    await w.run(
      "implement-plan",
      { branch, plan: "# Plan" },
      (t) => {
        t.write("README.md", "mine\n");
        first.stop();
      },
      { control: first.control },
    );
    // Someone changed the same line on the base meanwhile.
    w.land("main", { "README.md": "theirs\n" }, "Edit the readme");

    const second = attempt({ resumeFrom: first.kept });
    const prompts: boolean[] = [];
    const two = await w.run(
      "implement-plan",
      { branch, plan: "# Plan" },
      (t) => {
        prompts.push(resumedNote(t));
        t.write("README.md", "mine again\n");
      },
      { control: second.control },
    );
    expect(two.result.status).toBe("succeeded");
    expect(logged(two.events, "Couldn't put back the work from before the restart")).toBe(true);
    expect(prompts).toEqual([false]);
  });

  it("resumes a stack interrupted on PR 3 of 4 at PR 3, keeping the PRs it opened", async () => {
    const w = new RealGitWorld();
    const plan = `# Plan\n\n## PR stack\n\n${[1, 2, 3, 4].map((n) => `### PR ${n}: Add file ${n}\n- file-${n}.txt\n`).join("\n")}`;
    /** Adds the lowest-numbered file the branch doesn't have, unless told its earlier work is back. */
    const agent = (stopAt?: () => void) => (t: AgentTurn) => {
      if (resumedNote(t)) return;
      let n = 1;
      while (existsSync(join(t.repo, `file-${n}.txt`))) n++;
      t.write(`file-${n}.txt`, `change ${n}\n`);
      if (n === 3) stopAt?.();
    };
    const first = attempt({ keepWorkOnStop: true });
    const one = await w.run("implement-stack", { branch, plan }, agent(first.stop), { control: first.control });
    expect(one.result.status).toBe("cancelled");
    expect(first.kept.checkpoint?.stack?.map((x) => x.state)).toEqual(["in_review", "in_review", "waiting", "waiting"]);
    expect(first.kept.wip).toMatchObject({ step: "stack", item: 3 });

    const second = attempt({ resumeFrom: first.kept });
    const two = await w.run("implement-stack", { branch, plan }, agent(), { control: second.control });
    expect(two.result.error).toBeUndefined();
    expect(two.result.status).toBe("succeeded");
    // PRs 1 and 2 are kept as they were: the agent ran for PR 3 (its work put back) and PR 4.
    expect(two.turns).toBe(2);
    expect(logged(two.events, "keeping 2 of 4 steps")).toBe(true);
    expect(logged(two.events, RESUMED_WITH_WORK)).toBe(true);
    expect(two.stack.map((x) => x.state)).toEqual(["in_review", "in_review", "in_review", "in_review"]);
    expect(w.forge.changes).toHaveLength(4);
    expect(w.forge.open()).toEqual([1, 2, 3, 4].map((n) => `${step(n)} -> ${n === 1 ? "main" : step(n - 1)}`));
    expect(w.changed(step(3), step(2))).toEqual(["file-3.txt"]);
    expect(w.changed(step(4), step(3))).toEqual(["file-4.txt"]);
  });

  it("doesn't run a stack PR's agent again when the worker stopped while that PR waited for CI", async () => {
    const w = new RealGitWorld();
    const plan = `# Plan\n\n## PR stack\n\n${[1, 2, 3].map((n) => `### PR ${n}: Add file ${n}\n- file-${n}.txt\n`).join("\n")}`;
    const built: number[] = [];
    const agent = (t: AgentTurn) => {
      let n = 1;
      while (existsSync(join(t.repo, `file-${n}.txt`))) n++;
      built.push(n);
      t.write(`file-${n}.txt`, `change ${n}\n`);
    };
    const first = attempt({ keepWorkOnStop: true });
    // PR 2 is open and CI on it is still running when the worker stops.
    w.forge.ci = () => {
      if (w.forge.changes.length < 2) return PASSED;
      first.stop();
      return PENDING;
    };
    const one = await w.run("implement-stack", { branch, plan }, agent, { control: first.control });
    expect(one.result.status).toBe("cancelled");
    // PR 2 was saved with its PR, in a state that isn't carried as it is (in CI, or failed by the stop).
    const saved = first.kept.checkpoint?.stack?.map((x) => `${x.state}:${x.pr?.number ?? "-"}`);
    expect(saved?.[0]).toBe("in_review:1");
    expect(["ci_running:2", "failed:2"]).toContain(saved?.[1]);
    expect(saved?.[2]).toBe("waiting:-");
    expect(built).toEqual([1, 2]);

    w.forge.ci = () => PASSED;
    const second = attempt({ resumeFrom: first.kept });
    const two = await w.run("implement-stack", { branch, plan }, agent, { control: second.control });
    expect(two.result.error).toBeUndefined();
    expect(two.result.status).toBe("succeeded");
    // Only PR 3's agent ran: PR 2 went straight on from CI with the PR it already had.
    expect(built).toEqual([1, 2, 3]);
    expect(two.turns).toBe(1);
    expect(logged(two.events, RESUMED_PUSHED)).toBe(true);
    expect(two.stack.map((x) => x.state)).toEqual(["in_review", "in_review", "in_review"]);
    expect(w.forge.changes).toHaveLength(3);
    // PR 2's branch holds its one commit, nothing added on top.
    expect(w.git("rev-list", "--count", `refs/heads/${step(1)}..refs/heads/${step(2)}`)).toBe("1");
    expect(w.changed(step(2), step(1))).toEqual(["file-2.txt"]);
    expect(w.changed(step(3), step(2))).toEqual(["file-3.txt"]);
  });

  it("runs a retried stack PR's agent again on resume when the retry stopped before saving any work", async () => {
    const w = new RealGitWorld();
    const plan = `# Plan\n\n## PR stack\n\n${[1, 2].map((n) => `### PR ${n}: Add file ${n}\n- file-${n}.txt\n`).join("\n")}`;
    const built: string[] = [];
    // Writes this attempt's version of the lowest-numbered file the step below doesn't have.
    const agent = (label: string, stopAt?: () => void) => (t: AgentTurn) => {
      let n = 1;
      while (existsSync(join(t.repo, `file-${n}.txt`)) && !(n === 2 && label !== "A")) n++;
      built.push(`${label}:${n}`);
      if (stopAt) return stopAt();
      t.write(`file-${n}.txt`, `${label} ${n}\n`);
    };

    // Run A: PR 2 is pushed and open, and the worker stops while CI on it runs.
    const a = attempt({ keepWorkOnStop: true });
    w.forge.ci = () => {
      if (w.forge.changes.length < 2) return PASSED;
      a.stop();
      return PENDING;
    };
    const one = await w.run("implement-stack", { branch, plan }, agent("A"), { control: a.control });
    expect(one.result.status).toBe("cancelled");
    expect(a.kept.checkpoint?.stack?.[1]).toMatchObject({ pr: { number: 2 }, pushed: true });
    w.forge.ci = () => PASSED;

    // A retry of PR 2 (another run): its stack comes in from the last run, PR 2 failed with its PR.
    // Attempt B stops on its agent's first turn, before any work is saved.
    const carried = a.kept.checkpoint!.stack!.map((x, i) => (i === 1 ? { ...x, state: "failed" as const } : x));
    const b = attempt();
    const two = await w.run("implement-stack", { branch, plan, stack: carried }, agent("B", b.stop), { control: b.control });
    expect(two.result.status).toBe("cancelled");
    expect(b.kept.wip ?? null).toBeNull();
    const saved = b.kept.checkpoint?.stack?.[1];
    expect(saved?.pr?.number).toBe(2);
    expect(saved?.pushed).toBeUndefined();

    // Attempt C, the retry resumed after the restart: PR 2's work must be done again, not sent on to review.
    const c = attempt({ resumeFrom: b.kept });
    const three = await w.run("implement-stack", { branch, plan, stack: carried }, agent("C"), { control: c.control });
    expect(three.result.error).toBeUndefined();
    expect(three.result.status).toBe("succeeded");
    expect(three.turns).toBe(1);
    expect(logged(three.events, RESUMED_PUSHED)).toBe(false);
    expect(built).toEqual(["A:1", "A:2", "B:2", "C:2"]);
    expect(w.git("show", `refs/heads/${step(2)}:file-2.txt`)).toBe("C 2");
    expect(three.stack.map((x) => x.state)).toEqual(["in_review", "in_review"]);
  });

  it("keeps the agent's finished work until a push has it", async () => {
    const w = new RealGitWorld();
    const run = attempt();
    await w.run("implement-plan", { branch, plan: "# Plan" }, (t) => t.write("feature.txt", "x\n"), { control: run.control });
    // Saved when the agent finished, then cleared by the push.
    expect(run.kept.saves).toBeGreaterThan(1);
    expect(run.kept.wip).toBeNull();
  });
});
