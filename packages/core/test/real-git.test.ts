import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import type { RunControl, RunEvent, StackItem, Wip } from "../src/index";
import { cleanUpWorlds, failed, filesIn, PASSED, RealGitWorld, type AgentTurn } from "./real-git-world";

/**
 * The engine against real git (#179): the blueprints as shipped in `blueprints/`, a bare repository
 * as the remote, and a sandbox that runs every command for real (real-git-world.ts). The fake sandbox
 * of engine.test.ts answers git commands by pattern, so git's own rules (which names a branch may
 * have, what a shallow clone holds, which refs a fetch creates, what a push may overwrite) are
 * only exercised here.
 *
 * Related cases with their own files: stack-git.test.ts (a retried stack), continue-shallow.test.ts
 * (long branches), push-during-ci.test.ts and base-moves-during-ci.test.ts (single pull requests).
 */

afterEach(cleanUpWorlds);

/** A plan whose stack has `steps` pull requests. */
const planOf = (steps: number) =>
  `# Plan\n\n## PR stack\n\n${Array.from({ length: steps }, (_, i) => `### PR ${i + 1}: Add file ${i + 1}\n- file-${i + 1}.txt\n`).join("\n")}`;

/** The agent of a stack: each time it runs it adds the next `file-<n>.txt`. */
const addsFile = (t: AgentTurn) => t.write(`file-${t.n}.txt`, `change ${t.n}\n`);

const branch = "gustwork/my-plan-abc123";
const step = (n: number) => `${branch}/pr-${n}`;
const logged = (events: RunEvent[], text: string) => events.some((e) => e.type === "log" && e.message.includes(text));
const opened = (events: RunEvent[]) => events.flatMap((e) => (e.type === "pr.opened" ? [e] : []));
const facts = (events: RunEvent[]) => events.flatMap((e) => (e.type === "pr.facts" ? [e] : []));
const unfinished = (events: RunEvent[]) => events.flatMap((e) => (e.type === "work.unfinished" ? [e] : []));
/** How an agent's CLI ends when the model provider is overloaded. */
const OVERLOADED = { exitCode: 1, stderr: "API Error: 529 overloaded" };
/** Whether the agent is told that an earlier run worked on its branch. */
const toldOfEarlierWork = (t: AgentTurn) => t.prompt.includes("An earlier run of this task");

/** The agent's unpushed work as the worker keeps it: what a run saved last, for the next run on the branch. */
function keeper(from?: Wip & { why?: string }) {
  const kept: { wip: Wip | null } = { wip: null };
  const control: RunControl = { wip: from, saveWip: async (w) => void (kept.wip = w) };
  return { kept, control };
}

describe("the shipped blueprints against real git", { timeout: 60_000 }, () => {
  describe("implement-stack", () => {
    it.each([2, 3])("opens a stack of %i pull requests, each on the one below it, and reviews each on its own changes", async (steps) => {
      const w = new RealGitWorld();
      const { result, stack, asked } = await w.run("implement-stack", { branch, plan: planOf(steps) }, addsFile);

      expect(result.error).toBeUndefined();
      expect(result.status).toBe("succeeded");
      expect(stack.map((x) => x.state)).toEqual(Array(steps).fill("in_review"));
      const numbers = Array.from({ length: steps }, (_, i) => i + 1);
      expect(w.forge.open()).toEqual(numbers.map((n) => `${step(n)} -> ${n === 1 ? "main" : step(n - 1)}`));
      expect(w.forge.changes.every((c) => c.draft)).toBe(true);
      // The top branch holds every step's commit, bottom first; no branch is named after the run itself.
      expect(w.log(step(steps))).toEqual([...numbers.reverse().map((n) => `gustwork: PR ${n} Add file ${n}`), "init"]);
      expect(w.hasBranch(branch)).toBe(false);
      // Each pull request shows, and is reviewed on, its own file only: three reviewers each.
      for (const n of numbers) {
        expect(w.changed(step(n), n === 1 ? "main" : step(n - 1))).toEqual([`file-${n}.txt`]);
        expect(asked.filter((diff) => filesIn(diff).join() === `file-${n}.txt`)).toHaveLength(3);
      }
      expect(asked).toHaveLength(3 * steps);
      expect(w.forge.reviews).toEqual(numbers.sort().map((n) => ({ pr: n, paths: [`file-${n}.txt`] })));
      // CI judged each pull request's own head.
      expect(w.forge.judged).toEqual(numbers.map((n) => w.git("rev-parse", step(n))));
    });

    it("leaves out a step that needed no changes, and stacks the next one on the step below it", async () => {
      const w = new RealGitWorld();
      // The agent finds step 2 already done by step 1.
      const { result, stack, asked } = await w.run("implement-stack", { branch, plan: planOf(3) }, (t) => t.n !== 2 && addsFile(t));

      expect(result.error).toBeUndefined();
      expect(result.status).toBe("succeeded");
      expect(stack.map((x) => [x.state, x.detail])).toEqual([
        ["in_review", undefined],
        ["skipped", "No changes needed"],
        ["in_review", undefined],
      ]);
      expect(stack[1]!.pr).toBeUndefined();
      // The step that changed nothing left no branch on the host (gustwork#199).
      expect(w.git("for-each-ref", "--format=%(refname:short)", "refs/heads/gustwork").split("\n").sort()).toEqual([step(1), step(3)]);
      // Two pull requests, the second straight onto the first.
      expect(w.forge.open()).toEqual([`${step(1)} -> main`, `${step(3)} -> ${step(1)}`]);
      expect(w.log(step(3))).toEqual(["gustwork: PR 3 Add file 3", "gustwork: PR 1 Add file 1", "init"]);
      expect(w.changed(step(3), step(1))).toEqual(["file-3.txt"]);
      expect(asked.map((diff) => filesIn(diff).join())).toEqual([...Array(3).fill("file-1.txt"), ...Array(3).fill("file-3.txt")]);
    });

    it("lands a CI fix on top of a commit somebody pushed to a step's branch, and stacks the next step on both", async () => {
      const w = new RealGitWorld();
      // CI fails on PR 1's first commit; by then a person has applied a suggestion on the code host.
      w.forge.ci = (_ref, poll) => {
        if (poll > 1) return PASSED;
        w.land(step(1), { "notes.txt": "from Sam\n" }, "Apply suggestion");
        return failed("test: expected a second line");
      };
      const { result, events, asked } = await w.run("implement-stack", { branch, plan: planOf(2) }, (t) => {
        if (t.prompt.includes("fix-ci")) t.write("file-1.txt", "change 1\nand a second line\n");
        else t.write(`file-${t.n === 1 ? 1 : 2}.txt`, "change\n");
      });

      expect(result.error).toBeUndefined();
      expect(result.status).toBe("succeeded");
      expect(logged(events, `Someone pushed to ${step(1)} meanwhile`)).toBe(true);
      // Nothing of the person's was overwritten, and the second CI round judged the commit on top of theirs.
      expect(w.log(step(1))).toEqual(["gustwork: fix CI (round 1)", "Apply suggestion", "gustwork: PR 1 Add file 1", "init"]);
      expect(w.forge.judged[1]).toBe(w.git("rev-parse", step(1)));
      // PR 2 sits on all of it and shows only its own file.
      expect(w.log(step(2))).toEqual(["gustwork: PR 2 Add file 2", ...w.log(step(1))]);
      expect(w.changed(step(2), step(1))).toEqual(["file-2.txt"]);
      expect(asked.slice(3).map((diff) => filesIn(diff).join())).toEqual(Array(3).fill("file-2.txt"));
    });

    it("continues after a question on the branches and the pull request it already has", async () => {
      const w = new RealGitWorld();
      // The agent finishes PR 1, then stops with a question while on PR 2.
      const first = await w.run("implement-stack", { branch, plan: planOf(2) }, (t) => {
        addsFile(t);
        if (t.n === 2) t.ask("Which colour?");
      });
      expect(first.result.status).toBe("needs_human");
      expect(first.stack.map((x) => x.state)).toEqual(["in_review", "needs_you"]);
      expect(w.forge.open()).toEqual([`${step(1)} -> main`]);
      expect(w.log(step(2))).toEqual(["gustwork: work in progress before question", "gustwork: PR 1 Add file 1", "init"]);

      // The answer starts a new run, in a fresh sandbox, from what the first one left on the remote.
      const second = await w.run("implement-stack", { branch, plan: planOf(2), stack: first.stack, instructions: "Blue." }, (t) => t.write("colour.txt", "blue\n"));
      expect(second.result.error).toBeUndefined();
      expect(second.result.status).toBe("succeeded");
      expect(second.turns).toBe(1); // PR 1 is kept as it is
      expect(w.forge.open()).toEqual([`${step(1)} -> main`, `${step(2)} -> ${step(1)}`]);
      expect(w.log(step(2))).toEqual(["gustwork: PR 2 Add file 2", "gustwork: work in progress before question", "gustwork: PR 1 Add file 1", "init"]);
      // PR 2 is reviewed on both runs' work for it, and on none of PR 1's.
      expect(second.asked.map((diff) => filesIn(diff).join())).toEqual(Array(3).fill("colour.txt,file-2.txt"));
      expect(w.forge.reviews.map((r) => r.pr)).toEqual([1, 2]);
    });
  });

  describe("implement-plan", () => {
    const inputs = { branch, plan: "# Plan\n\nAdd app.txt." };

    /** Run 1 opens its pull request, CI fails, and the agent asks a question while fixing it. */
    async function stoppedOnAQuestion(w: RealGitWorld) {
      w.forge.ci = () => failed("test: which colour?");
      const first = await w.run("implement-plan", inputs, (t) => {
        if (!t.prompt.includes("fix-ci")) return t.write("app.txt", "one\n");
        t.write("fix.txt", "half a fix\n");
        t.ask("Which colour?");
      });
      expect(first.result.status).toBe("needs_human");
      expect(opened(first.events)).toEqual([{ type: "pr.opened", number: 1, url: "https://example.com/pr/1" }]);
      expect(w.log(branch)).toEqual(["gustwork: work in progress before question", "gustwork: implement plan", "init"]);
      w.forge.ci = () => PASSED;
    }

    it("continues after a question with its pull request already open, and opens no second one", async () => {
      const w = new RealGitWorld();
      await stoppedOnAQuestion(w);

      const second = await w.run("implement-plan", { ...inputs, instructions: "Blue." }, (t) => t.write("colour.txt", "blue\n"));
      expect(second.result.error).toBeUndefined();
      expect(second.result.status).toBe("succeeded");
      // The code host allows one open pull request per branch: the run found its own and went on with it.
      expect(w.forge.changes).toHaveLength(1);
      expect(opened(second.events)).toEqual([{ type: "pr.opened", number: 1, url: "https://example.com/pr/1", reused: true }]);
      expect(second.result.pr?.number).toBe(1);
      expect(w.log(branch)).toEqual(["gustwork: implement plan", "gustwork: work in progress before question", "gustwork: implement plan", "init"]);
      // CI and the reviewers saw the whole pull request, both runs' commits.
      expect(w.forge.judged.at(-1)).toBe(w.git("rev-parse", branch));
      expect(second.asked.map((diff) => filesIn(diff).join())).toEqual(Array(3).fill("app.txt,colour.txt,fix.txt"));
      expect(w.forge.reviews).toEqual([{ pr: 1, paths: ["app.txt", "colour.txt", "fix.txt"] }]);
    });

    it("goes on with the open pull request when the code host's search missed it and opening a second is refused", async () => {
      const w = new RealGitWorld();
      await stoppedOnAQuestion(w);
      w.forge.searchLag = 1;

      const second = await w.run("implement-plan", { ...inputs, instructions: "Blue." }, (t) => t.write("colour.txt", "blue\n"));
      expect(second.result.error).toBeUndefined();
      expect(second.result.status).toBe("succeeded");
      expect(w.forge.changes).toHaveLength(1);
      expect(second.result.pr?.number).toBe(1);
      expect(logged(second.events, "already has an open pull request")).toBe(true);
      // Announced like any reused pull request, so the review inbox keeps the title it was opened with.
      expect(opened(second.events)).toEqual([{ type: "pr.opened", number: 1, url: "https://example.com/pr/1", reused: true }]);
      expect(facts(second.events)).toMatchObject([{ number: 1, reused: true }]);
      expect(w.forge.reviews).toEqual([{ pr: 1, paths: ["app.txt", "colour.txt", "fix.txt"] }]);
    });

    it("continues that pull request after 60 commits landed on the base, and still reviews only its own changes", async () => {
      const w = new RealGitWorld();
      await stoppedOnAQuestion(w);
      // More than the 50 commits a clone or a fetch brings: the continued run can't see where the branch left main.
      w.moveBase(60);

      const second = await w.run("implement-plan", { ...inputs, instructions: "Blue." }, (t) => t.write("colour.txt", "blue\n"));
      expect(second.result.error).toBeUndefined();
      expect(second.result.status).toBe("succeeded");
      expect(logged(second.events, "Fetched more history")).toBe(true);
      expect(w.forge.changes).toHaveLength(1);
      expect(facts(second.events)).toMatchObject([{ number: 1, reused: true, additions: 3, deletions: 0, files: ["app.txt", "colour.txt", "fix.txt"] }]);
      expect(second.asked).toHaveLength(3);
      for (const diff of second.asked) expect(filesIn(diff)).toEqual(["app.txt", "colour.txt", "fix.txt"]);
      // The branch was continued, not rebuilt: the first run's commits are still under the second's.
      expect(w.log(branch).slice(0, 3)).toEqual(["gustwork: implement plan", "gustwork: work in progress before question", "gustwork: implement plan"]);
    });

    it("fails when the code host goes silent during the clone, instead of waiting for it", async () => {
      // It takes the connection and never says a word.
      const silent = createServer();
      await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
      try {
        const url = `http://127.0.0.1:${(silent.address() as AddressInfo).port}/acme/demo.git`;
        // The limit itself, with 2 seconds instead of half an hour: git ignores a time without a speed.
        const { result, turns } = await new RealGitWorld().run("implement-plan", inputs, addsFile, { origin: { url, gitConfig: { "http.lowSpeedTime": "2" } } });
        expect(result.status).toBe("failed");
        expect(result.error).toMatch(/clone failed: .*Operation too slow/s);
        expect(turns).toBe(0);
      } finally {
        silent.close();
      }
    });
  });

  describe("a run that fails with work its agent did (gustwork#372)", () => {
    const inputs = { branch, plan: "# Plan\n\nAdd app.txt and app.test.txt.", title: "Add app.txt" };

    it("pushes the work when the agent dies halfway, opens no pull request, and the next hand-off builds on it", async () => {
      const w = new RealGitWorld();
      const first = await w.run("implement-plan", inputs, (t) => {
        t.write("app.txt", "half\n");
        return OVERLOADED;
      });
      expect(first.result.status).toBe("failed");
      expect(first.result.error).toContain("API Error: 529 overloaded");
      // The run says where the work is and that it isn't finished; the code host shows no pull request for it.
      expect(first.result.error).toContain(`The agent's work so far is on the branch ${branch}, unfinished.`);
      expect(unfinished(first.events)).toEqual([{ type: "work.unfinished", step: "implement", branch, commit: w.git("rev-parse", branch) }]);
      expect(w.log(branch)).toEqual(["gustwork: unfinished work", "init"]);
      expect(w.changed(branch, "main")).toEqual(["app.txt"]);
      expect(w.forge.changes).toEqual([]);
      expect(first.result.pr).toBeUndefined();

      const seen: { told: boolean; there: boolean }[] = [];
      const second = await w.run("implement-plan", inputs, (t) => {
        seen.push({ told: toldOfEarlierWork(t), there: existsSync(join(t.repo, "app.txt")) });
        t.write("app.test.txt", "test\n");
      });
      expect(second.result.error).toBeUndefined();
      expect(second.result.status).toBe("succeeded");
      expect(seen).toEqual([{ told: true, there: true }]);
      expect(w.log(branch)).toEqual(["gustwork: implement plan", "gustwork: unfinished work", "init"]);
      expect(w.forge.open()).toEqual([`${branch} -> main`]);
      expect(w.changed(branch, "main")).toEqual(["app.test.txt", "app.txt"]);
      expect(unfinished(second.events)).toEqual([]);
    });

    it("pushes a finished implementation when a local check fails and the agent sent to fix it dies", async () => {
      const w = new RealGitWorld();
      w.land("main", { ".gustwork/config.yml": "checks:\n  - { name: lint, run: 'grep -q fixed app.txt' }\n" }, "Add a check");
      const first = await w.run("implement-plan", inputs, (t) => {
        if (t.prompt.includes("fix-checks")) return OVERLOADED;
        t.write("app.txt", "all of it\n");
      });
      expect(first.result.status).toBe("failed");
      expect(first.result.error).toContain(`is on the branch ${branch}, unfinished.`);
      expect(w.git("show", `${branch}:app.txt`)).toBe("all of it");
      expect(w.forge.changes).toEqual([]);
    });

    it("pushes the work when the run's budget is spent while the agent works", async () => {
      const w = new RealGitWorld();
      let spent = false;
      const { result } = await w.run(
        "implement-plan",
        inputs,
        (t) => {
          t.write("app.txt", "half\n");
          spent = true;
          return { exitCode: 1, stderr: "API Error: 402" };
        },
        { halt: () => (spent ? "Stopped: this run used its 2,000,000 tokens." : undefined) },
      );
      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/^Stopped: this run used its 2,000,000 tokens\./);
      expect(result.error).toContain(`is on the branch ${branch}, unfinished.`);
      expect(w.changed(branch, "main")).toEqual(["app.txt"]);
    });

    it("pushes commits the agent made on a branch of its own, and past the lock a killed git left behind", async () => {
      const w = new RealGitWorld();
      const { result } = await w.run("implement-plan", inputs, (t) => {
        t.git("checkout", "-q", "-b", "my-own-branch");
        t.write("app.txt", "committed\n");
        t.git("add", "-A");
        t.git("commit", "-q", "-m", "Add app.txt");
        t.write("notes.txt", "not committed\n");
        writeFileSync(join(t.repo, ".git", "index.lock"), "");
        return { exitCode: 137, stderr: "" };
      });
      expect(result.status).toBe("failed");
      expect(w.log(branch)).toEqual(["gustwork: unfinished work", "Add app.txt", "init"]);
      expect(w.changed(branch, "main")).toEqual(["app.txt", "notes.txt"]);
      expect(w.hasBranch("my-own-branch")).toBe(false);
    });

    it("leaves no branch behind when the agent changed nothing, and nothing when a person cancelled the run", async () => {
      const w = new RealGitWorld();
      const nothing = await w.run("implement-plan", inputs, () => OVERLOADED);
      expect(nothing.result.status).toBe("failed");
      expect(nothing.result.error).not.toContain("branch");
      expect(w.hasBranch(branch)).toBe(false);

      const stop = new AbortController();
      const cancelled = await w.run(
        "implement-plan",
        inputs,
        (t) => {
          t.write("app.txt", "half\n");
          stop.abort(new Error("Cancelled"));
        },
        { control: { signal: stop.signal } },
      );
      expect(cancelled.result).toMatchObject({ status: "cancelled", error: "Cancelled" });
      expect(cancelled.result.unpushed).toBeUndefined();
      expect(w.hasBranch(branch)).toBe(false);
    });

    it("keeps a copy of the work of a run stopped at its time limit, and the next hand-off starts from it", async () => {
      const w = new RealGitWorld();
      const stop = new AbortController();
      const a = keeper();
      const first = await w.run(
        "implement-plan",
        inputs,
        (t) => {
          t.write("app.txt", "half\n");
          stop.abort(new Error("Stopped: the run reached its time limit of 2 hours."));
        },
        { control: { ...a.control, signal: stop.signal, keepWorkOnStop: () => true } },
      );
      expect(first.result).toMatchObject({ status: "cancelled", unpushed: true });
      expect(first.result.error).toBe("Stopped: the run reached its time limit of 2 hours.\n\nGustwork keeps a copy of the agent's work for 7 days. Hand off the plan again to start from it.");
      expect(w.hasBranch(branch)).toBe(false);

      const second = await w.run("implement-plan", inputs, (t) => t.write("app.test.txt", "test\n"), { control: keeper({ ...a.kept.wip!, why: first.result.error! }).control });
      expect(second.result.error).toBeUndefined();
      expect(w.changed(branch, "main")).toEqual(["app.test.txt", "app.txt"]);
    });

    it("promises no copy for a run without a branch: nothing could ever start from it", async () => {
      const w = new RealGitWorld();
      const a = keeper();
      // The agent left a file in the checkout, was saved in case of a restart, and never wrote its plan.
      const plan = await w.run("plan", { question: "Add app.txt" }, (t) => (t.write("notes.txt", "x\n"), { stdout: "In the root or in docs/?" }), { control: a.control });
      expect(a.kept.wip?.patch).toBeTruthy();
      expect(plan.result.error).toMatch(/In the root or in docs\/\?$/);
      expect(plan.result.unpushed).toBeUndefined();

      const stop = new AbortController();
      const late = await w.run("research", { question: "Where is app.txt?" }, (t) => (t.write("notes.txt", "x\n"), stop.abort(new Error("Stopped: the run reached its time limit of 2 hours."))), {
        control: { ...keeper().control, signal: stop.signal, keepWorkOnStop: () => true },
      });
      expect(late.result).toMatchObject({ status: "cancelled", error: "Stopped: the run reached its time limit of 2 hours." });
      expect(late.result.unpushed).toBeUndefined();
    });

    it("never pushes a detected secret this way: it keeps a copy, and the next run gets the work back with the reason", async () => {
      const w = new RealGitWorld();
      // Put together here, so this file holds nothing that looks like a key.
      const key = ["AKIA", "IOSFODNN7", "REALKEY"].join("");
      const a = keeper();
      const first = await w.run(
        "implement-plan",
        inputs,
        (t) => {
          t.write("app.txt", "all of it\n");
          t.write("config.txt", `aws_access_key_id = ${key}\n`);
        },
        { control: a.control },
      );
      expect(first.result.status).toBe("needs_human");
      expect(first.result.error).toContain("Push blocked: the changes contain what looks like a secret");
      expect(first.result.error).toContain("Gustwork keeps a copy of the agent's work for 7 days");
      expect(first.result.unpushed).toBe(true);
      expect(w.hasBranch(branch)).toBe(false);
      expect(unfinished(first.events)).toEqual([]);
      expect(a.kept.wip?.patch).not.toBe("");

      // Main moved on meanwhile, in a file the agent changed too.
      w.moveBase(2);
      const b = keeper({ ...a.kept.wip!, why: first.result.error! });
      const seen: { told: boolean; why: boolean; there: boolean }[] = [];
      const second = await w.run(
        "implement-plan",
        inputs,
        (t) => {
          seen.push({ told: toldOfEarlierWork(t), why: t.prompt.includes("looks like a secret"), there: existsSync(join(t.repo, "app.txt")) });
          t.write("config.txt", "aws_access_key_id = from the environment\n");
        },
        { control: b.control },
      );
      expect(second.result.error).toBeUndefined();
      expect(second.result.status).toBe("succeeded");
      expect(seen).toEqual([{ told: true, why: true, there: true }]);
      expect(w.changed(branch, "main")).toEqual(["app.txt", "config.txt"]);
      expect(w.git("log", "-p", branch)).not.toContain(key);
      // The push has the work: the copy goes.
      expect(b.kept.wip).toBeNull();
    });

    it("keeps a copy of work the code host refuses, and doesn't push it another way", async () => {
      const w = new RealGitWorld();
      w.forbidChangesTo("billing", "Gustwork: Contractors may only change apps/web in this repository");
      const a = keeper();
      const { result } = await w.run("implement-plan", inputs, (t) => t.write("billing/rates.txt", "1\n"), { control: a.control });
      expect(result.status).toBe("failed");
      expect(result.error).toContain("Contractors may only change apps/web");
      expect(result.error).toContain("Gustwork keeps a copy of the agent's work for 7 days");
      expect(result.unpushed).toBe(true);
      expect(a.kept.wip?.patch).not.toBe("");
      expect(w.hasBranch(branch)).toBe(false);
    });

    it("puts a kept copy back on a base that changed the same lines, with the conflict for the agent to settle", async () => {
      const w = new RealGitWorld();
      w.forbidChangesTo("billing", "refused");
      const a = keeper();
      const first = await w.run(
        "implement-plan",
        inputs,
        (t) => {
          t.write("README.md", "mine\n");
          t.write("billing/rates.txt", "1\n");
        },
        { control: a.control },
      );
      expect(first.result.unpushed).toBe(true);
      w.land("main", { "README.md": "theirs\n" }, "Edit the readme");

      const seen: string[] = [];
      const second = await w.run(
        "implement-plan",
        inputs,
        (t) => {
          seen.push(t.git("status", "--porcelain"), t.prompt.includes("README.md") ? "named" : "not named");
          t.write("README.md", "both\n");
          t.git("rm", "-q", "-r", "-f", "--cached", "--ignore-unmatch", "billing");
          t.git("clean", "-q", "-f", "-d", "billing");
        },
        { control: keeper({ ...a.kept.wip!, why: first.result.error! }).control },
      );
      expect(seen).toEqual(["M README.md\n?? billing/", "named"]);
      expect(second.result.error).toBeUndefined();
      expect(w.git("show", `${branch}:README.md`)).toBe("both");
      expect(w.changed(branch, "main")).toEqual(["README.md"]);
    });

    it("keeps the copy when the run that got it back fails before its agent starts", async () => {
      const w = new RealGitWorld();
      w.forbidChangesTo("billing", "refused");
      const a = keeper();
      const first = await w.run("implement-plan", inputs, (t) => t.write("billing/rates.txt", "1\n"), { control: a.control });
      const b = keeper({ ...a.kept.wip!, why: first.result.error! });
      const { result } = await w.run("implement-plan", { ...inputs, base: "gone" }, () => {}, { control: b.control });
      expect(result.status).toBe("failed");
      expect(result.unpushed).toBe(true);
    });

    it("leaves a stack's step on its branch, and the retry builds on it and opens the step's pull request", async () => {
      const w = new RealGitWorld();
      const first = await w.run("implement-stack", { branch, plan: planOf(3) }, (t) => {
        addsFile(t);
        if (t.n === 2) return OVERLOADED;
      });
      expect(first.result.status).toBe("failed");
      expect(first.stack.map((x) => x.state)).toEqual(["in_review", "failed", "waiting"]);
      // The step's own row says it too, next to "Retry step".
      expect(first.stack[1]!.detail).toContain("API Error: 529 overloaded");
      expect(first.stack[1]!.detail).toContain(`The agent's work so far is on the branch ${step(2)}, unfinished.`);
      expect(first.result.error).toContain(step(2));
      expect(unfinished(first.events)).toMatchObject([{ branch: step(2) }]);
      expect(w.forge.open()).toEqual([`${step(1)} -> main`]);
      expect(w.log(step(2))).toEqual(["gustwork: unfinished work", "gustwork: PR 1 Add file 1", "init"]);

      const seen: boolean[] = [];
      const second = await w.run("implement-stack", { branch, plan: planOf(3), stack: first.stack }, (t) => {
        seen.push(toldOfEarlierWork(t));
        t.write(t.n === 1 ? "file-2.test.txt" : "file-3.txt", "more\n");
      });
      expect(second.result.error).toBeUndefined();
      expect(second.stack.map((x) => x.state)).toEqual(["in_review", "in_review", "in_review"]);
      // Only step 2's agent finds work from before: step 3 starts on a branch of its own.
      expect(seen).toEqual([true, false]);
      expect(w.forge.open()).toEqual([`${step(1)} -> main`, `${step(2)} -> ${step(1)}`, `${step(3)} -> ${step(2)}`]);
      expect(w.changed(step(2), step(1))).toEqual(["file-2.test.txt", "file-2.txt"]);
      expect(w.changed(step(3), step(2))).toEqual(["file-3.txt"]);
    });

    it.each(["rebase", "merge"] as const)("retries an unfinished step after the pull requests below it were merged and restacked, without their commits: %s", async (restackMode) => {
      const w = new RealGitWorld();
      const merged = (stack: StackItem[], position: number) => stack.map((x) => (x.position === position ? { ...x, state: "merged" as const } : x));
      const inputs = { branch, plan: planOf(3), restackMode };
      const first = await w.run("implement-stack", inputs, (t) => {
        addsFile(t);
        if (t.n === 3) return OVERLOADED;
      });
      expect(first.stack.map((x) => x.state)).toEqual(["in_review", "in_review", "failed"]);
      if (restackMode === "merge") w.forbidForcePushes("refused: no force-pushes here");

      // PR 1 is squash-merged and PR 2 restacked, while step 3 waits on the commits it was made on. Its agent
      // fails again, after committing everything itself.
      w.squashMerge(1);
      const restacked = await w.run("restack-stack", { branch, stack: merged(first.stack, 1), restackMode });
      expect(restacked.result.error).toBeUndefined();
      const second = await w.run("implement-stack", { ...inputs, stack: restacked.stack }, (t) => {
        t.write("file-3.test.txt", "half\n");
        t.git("add", "-A");
        t.git("commit", "-q", "-m", "Add a test");
        return OVERLOADED;
      });
      expect(second.stack.map((x) => x.state)).toEqual(["merged", "in_review", "failed"]);
      expect(w.changed(step(3), step(2))).toEqual(["file-3.test.txt", "file-3.txt"]);

      // PR 2 merges too: step 3 now goes onto main.
      w.squashMerge(2);
      const third = await w.run("implement-stack", { ...inputs, stack: merged(second.stack, 2) }, (t) => t.write("file-3.test.txt", "whole\n"));
      expect(third.result.error).toBeUndefined();
      expect(third.stack.map((x) => x.state)).toEqual(["merged", "merged", "in_review"]);
      expect(w.forge.open()).toEqual([`${step(3)} -> main`]);
      expect(w.changed(step(3), "main")).toEqual(["file-3.test.txt", "file-3.txt"]);
      // The review saw the same.
      expect(third.asked.map((diff) => filesIn(diff).join())).toEqual(Array(3).fill("file-3.test.txt,file-3.txt"));
      expect(w.refusedPushes).toBe(0);
      const own = ["gustwork: PR 3 Add file 3", "gustwork: unfinished work", "Add a test", "gustwork: unfinished work"];
      if (restackMode === "rebase") expect(w.log(step(3))).toEqual([...own, ...w.log("main")]);
    });

    it("stops for a person when unfinished work no longer applies on what the steps below it became", async () => {
      const w = new RealGitWorld();
      const first = await w.run("implement-stack", { branch, plan: planOf(2) }, (t) => {
        t.write("shared.txt", t.n === 1 ? "one\n" : "one\ntwo\n");
        if (t.n === 2) return OVERLOADED;
      });
      w.land(step(1), { "shared.txt": "uno\n" }, "Apply suggestion");
      w.squashMerge(1);
      const tip = w.git("rev-parse", step(2));
      const stack = first.stack.map((x) => (x.position === 1 ? { ...x, state: "merged" as const } : x));
      const second = await w.run("implement-stack", { branch, plan: planOf(2), stack });
      expect(second.result.status).toBe("needs_human");
      expect(second.turns).toBe(0);
      expect(second.result.error).toContain("The unfinished work on step 2 no longer applies on main");
      expect(second.result.error).toContain("shared.txt");
      expect(w.git("rev-parse", step(2))).toBe(tip);

      // A person merges main into it: the step goes on from there.
      const clone = join(w.dir, "resolver");
      w.git("clone", "-q", "-b", step(2), w.remote, clone);
      w.git("-C", clone, "merge", "-q", "-X", "ours", "origin/main");
      w.git("-C", clone, "push", "-q", "origin", step(2));
      const third = await w.run("implement-stack", { branch, plan: planOf(2), stack: second.stack }, (t) => t.write("more.txt", "x\n"));
      expect(third.result.error).toBeUndefined();
      expect(w.forge.open()).toEqual([`${step(2)} -> main`]);
    });

    it("pushes a half-done CI fix to the open pull request's branch, as a question does", async () => {
      const w = new RealGitWorld();
      w.forge.ci = () => failed("test: app.txt is wrong");
      const { result } = await w.run("implement-plan", inputs, (t) => {
        if (!t.prompt.includes("fix-ci")) return t.write("app.txt", "wrong\n");
        t.write("app.txt", "half a fix\n");
        return OVERLOADED;
      });
      expect(result.status).toBe("failed");
      expect(result.error).toContain(`is on the branch ${branch}, unfinished.`);
      expect(w.log(branch)).toEqual(["gustwork: unfinished work", "gustwork: implement plan", "init"]);
      expect(w.forge.open()).toEqual([`${branch} -> main`]);
    });

    it("says where the work is when the pull request can't be opened, and the next hand-off opens it", async () => {
      const w = new RealGitWorld();
      const open = w.forge.openPullRequest.bind(w.forge);
      w.forge.openPullRequest = async () => {
        throw new Error("GitHub POST /repos/acme/demo/pulls failed: 403 Resource not accessible by integration");
      };
      const one = await w.run("implement-plan", inputs, (t) => t.write("app.txt", "all of it\n"));
      expect(one.result.status).toBe("failed");
      expect(one.result.error).toContain("403 Resource not accessible by integration");
      expect(one.result.error).toContain(`The agent's work is on the branch ${branch}, but this run opened no pull request for it. Hand off the plan again to continue from there.`);

      const stacked = "gustwork/my-stack-abc123";
      const stack = await w.run("implement-stack", { branch: stacked, plan: planOf(2) }, addsFile);
      expect(stack.stack.map((x) => x.state)).toEqual(["failed", "waiting"]);
      expect(stack.stack[0]!.detail).toContain(`is on the branch ${stacked}/pr-1, but this run opened no pull request for it. Retry the step to continue from there.`);

      w.forge.openPullRequest = open;
      const again = await w.run("implement-plan", inputs);
      expect(again.result.error).toBeUndefined();
      expect(w.forge.open()).toEqual([`${branch} -> main`]);
      expect(w.changed(branch, "main")).toEqual(["app.txt"]);
    });

    it("pushes half-done work on review feedback on top of the pull request's branch, and only when there is some", async () => {
      const w = new RealGitWorld();
      await w.run("implement-plan", inputs, (t) => t.write("app.txt", "one\n"));
      const feedback = { branch, prNumber: 1, instructions: "Rename it." };
      const nothing = await w.run("address-feedback", feedback, () => OVERLOADED);
      expect(nothing.result.error).not.toContain("unfinished");
      expect(w.log(branch)).toEqual(["gustwork: implement plan", "init"]);

      const { result } = await w.run("address-feedback", feedback, (t) => {
        t.write("app.txt", "two\n");
        return OVERLOADED;
      });
      expect(result.status).toBe("failed");
      expect(result.error).toContain(`is on the branch ${branch}, unfinished.`);
      expect(w.log(branch)).toEqual(["gustwork: unfinished work", "gustwork: implement plan", "init"]);
    });

    it("keeps a copy of refused work on review feedback too, and the next round starts from it on the pull request's branch", async () => {
      const w = new RealGitWorld();
      await w.run("implement-plan", inputs, (t) => t.write("app.txt", "one\n"));
      w.forbidChangesTo("billing", "refused");
      const feedback = { branch, prNumber: 1, instructions: "Rename it." };
      const a = keeper();
      const first = await w.run(
        "address-feedback",
        feedback,
        (t) => {
          t.write("app.txt", "two\n");
          t.write("billing/rates.txt", "1\n");
        },
        { control: a.control },
      );
      expect(first.result.status).toBe("failed");
      expect(first.result.unpushed).toBe(true);
      const seen: string[] = [];
      const second = await w.run(
        "address-feedback",
        feedback,
        (t) => {
          seen.push(t.git("status", "--porcelain"), toldOfEarlierWork(t) ? "told" : "not told");
          t.git("clean", "-q", "-f", "-d", "billing");
        },
        { control: keeper({ ...a.kept.wip!, why: first.result.error! }).control },
      );
      expect(seen).toEqual(["M app.txt\n?? billing/", "told"]);
      expect(second.result.error).toBeUndefined();
      expect(w.log(branch)).toEqual(["gustwork: address review feedback on #1", "gustwork: implement plan", "init"]);
      expect(w.git("show", `${branch}:app.txt`)).toBe("two");
    });
  });

  describe("errors that say what happened and what to do", () => {
    const inputs = { branch, plan: "# Plan\n\nAdd app.txt.", title: "Add app.txt" };

    it("stops before the push when the agent changed nothing, with its own explanation, and leaves no branch behind (gustwork#378)", async () => {
      const w = new RealGitWorld();
      const { result } = await w.run("implement-plan", inputs, () => ({ stdout: "main has app.txt since last week, so there was nothing left to do." }));
      expect(result.status).toBe("failed");
      expect(result.error).toBe(
        "[push] The agent changed nothing, so there is no pull request to open. If something still has to change, say so in the plan and hand it off again. " +
          "What it said:\nmain has app.txt since last week, so there was nothing left to do.",
      );
      expect(w.hasBranch(branch)).toBe(false);

      // A readiness fix has no plan to hand off again: only a title in its place.
      const fix = await w.run("readiness-fix", { branch, plan: "Add fast local checks", instructions: "Add them." }, () => ({ stdout: "They are there." }));
      expect(fix.result.error).toBe("[push] The agent changed nothing, so there is no pull request to open. What it said:\nThey are there.");

      // Nothing is in the way of the next hand-off.
      const second = await w.run("implement-plan", inputs, (t) => t.write("app.txt", "one\n"));
      expect(second.result.error).toBeUndefined();
      expect(w.forge.open()).toEqual([`${branch} -> main`]);
    });

    it("says which list to add Gustwork's address to when GitHub refuses the clone for an IP allow list (gustwork#388)", async () => {
      // GitHub's answer to git, which names the address it saw. In a thread of its own: git holds this one while it runs.
      const github = new Worker(
        `const refused = "The repository owner has an IP allow list enabled, and 203.0.113.7 is not permitted to access this repository.\\n";
        const server = require("node:http").createServer((_req, res) => res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end(refused));
        server.listen(0, "127.0.0.1", () => require("node:worker_threads").parentPort.postMessage(server.address().port));`,
        { eval: true },
      );
      try {
        const [port] = (await once(github, "message")) as [number];
        const { result, turns } = await new RealGitWorld().run("implement-plan", inputs, () => undefined, { origin: { url: `http://127.0.0.1:${port}/acme/demo.git` } });
        expect(result.status).toBe("failed");
        expect(result.error).toMatch(/clone failed: .*203\.0\.113\.7 is not permitted/s);
        expect(result.error).toMatch(/GitHub turned Gustwork away: .* adds the public IP address Gustwork connects from, under Settings → Authentication security → IP allow list\.$/);
        expect(turns).toBe(0);
      } finally {
        await github.terminate();
      }
    });

    it("gives every agent a time limit, those that fix checks and CI too, and names the option to raise (gustwork#379)", async () => {
      const w = new RealGitWorld();
      w.land("main", { ".gustwork/config.yml": "checks:\n  - { name: lint, run: 'grep -q fixed app.txt' }\n" }, "Add a check");
      w.forge.ci = (_ref, poll) => (poll > 1 ? PASSED : failed("test: app.txt is wrong"));
      const minutes = (timeouts: (number | undefined)[]) => timeouts.map((ms) => ms && ms / 60_000);
      // Implementing, fixing the checks, fixing CI, fixing the checks after that.
      const works = (t: AgentTurn) => t.write("app.txt", `turn ${t.n}\n`);
      expect(minutes((await w.run("implement-plan", inputs, works)).timeouts)).toEqual([120, 60, 60, 60]);
      expect(minutes((await w.run("address-feedback", { branch, prNumber: 1, instructions: "Rename it." }, works)).timeouts)).toEqual([60, 60]);
      expect(minutes((await w.run("implement-stack", { branch: "gustwork/my-stack-abc123", plan: planOf(1) }, works)).timeouts)).toEqual([90, 90]);

      // The sandbox stops a hanging agent with a kill, as the machine does with one that uses too much memory.
      let now = 0;
      const clock = { sleep: async () => {}, now: () => now };
      const hangs = (limit: number) => (now += limit * 60_000, { exitCode: 137, stderr: "" });
      const fixing = await w.run("implement-plan", { ...inputs, branch: "gustwork/other-abc123" }, (t) => (t.prompt.includes("fix-checks") ? hangs(60) : works(t)), { clock });
      expect(fixing.result.status).toBe("failed");
      expect(fixing.result.error).toMatch(/^\[checks\] Stopped: the agent reached its time limit of 1 hour\. Raise fixTimeoutMinutes for this step in the implement-plan blueprint if it needs longer\.\n/);
      const stack = await w.run("implement-stack", { branch: "gustwork/third-abc123", plan: planOf(1) }, () => hangs(90), { clock });
      expect(stack.stack[0]!.detail).toBe("[stack] Stopped: the agent reached its time limit of 90 minutes. Raise timeoutMinutes for this step in the implement-stack blueprint if it needs longer.");
    });

    it("names the likely cause when the agent was killed: a sandbox out of memory (gustwork#380)", async () => {
      const w = new RealGitWorld();
      const { result } = await w.run("implement-plan", inputs, () => ({ exitCode: 137, stderr: "" }));
      expect(result.status).toBe("failed");
      expect(result.error).toBe(
        "[implement] scripted-agent was killed (exit 137), most likely because the sandbox ran out of memory. " +
          "Give sandboxes more of it with GUSTWORK_SANDBOX_MEMORY on the worker (8g unless it was changed), or ask for less at once in the repository's AGENTS.md, such as fewer test workers.",
      );
    });

    it("keeps what a planning agent answered when it didn't write its plan (gustwork#380)", async () => {
      const w = new RealGitWorld();
      const asks = await w.run("plan", { question: "Add app.txt" }, () => ({ stdout: "Should app.txt go in the root or in docs/?" }));
      expect(asks.result.status).toBe("failed");
      expect(asks.result.error).toBe(
        "[write-plan] The agent finished without writing its plan to .gustwork/plan.md. " +
          "It said this instead. If it asks something, answer that and ask for the plan again:\nShould app.txt go in the root or in docs/?",
      );
      // An empty file is no plan either.
      const empty = await w.run("plan", { question: "Add app.txt" }, (t) => (t.write(".gustwork/plan.md", ""), { stdout: "" }));
      expect(empty.result.error).toBe("[write-plan] The agent finished without writing its plan to .gustwork/plan.md. It didn't say why: ask for the plan again.");

      const plan = await w.run("plan", { question: "Add app.txt" }, (t) => t.write(".gustwork/plan.md", "# Add app.txt\n"));
      expect(plan.events.filter((e) => e.type === "output")).toEqual([{ type: "output", kind: "plan", content: "# Add app.txt" }]);
    });
  });

  describe("restack-stack", () => {
    // The same stack and the same merge, restacked the other way (gustwork#205): by merging the new
    // base in. restack-mode.test.ts covers what only that mode does.
    it("moves the pull requests above a squash-merged one onto the base in merge mode, keeping their commits", async () => {
      const w = new RealGitWorld();
      const built = await w.run("implement-stack", { branch, plan: planOf(3) }, addsFile);
      expect(built.result.status).toBe("succeeded");
      const before = { two: w.git("rev-parse", step(2)), three: w.git("rev-parse", step(3)) };
      const squash = w.squashMerge(1);
      const stack = built.stack.map((x) => (x.position === 1 ? { ...x, state: "merged" as const } : x));

      const { result, stack: after, turns } = await w.run("restack-stack", { branch, stack, restackMode: "merge" });

      expect(result.error).toBeUndefined();
      expect(result.status).toBe("succeeded");
      expect(turns).toBe(0);
      expect(after.map((x) => x.state)).toEqual(["merged", "in_review", "in_review"]);
      // Each branch is its old head plus one merge of its new base: nothing was rewritten.
      expect(w.git("rev-parse", `${step(2)}^1`)).toBe(before.two);
      expect(w.git("rev-parse", `${step(2)}^2`)).toBe(squash);
      expect(w.git("rev-parse", `${step(3)}^1`)).toBe(before.three);
      expect(w.git("rev-parse", `${step(3)}^2`)).toBe(w.git("rev-parse", step(2)));
      expect(w.forge.open()).toEqual([`${step(2)} -> main`, `${step(3)} -> ${step(2)}`]);
      expect(w.changed(step(2), "main")).toEqual(["file-2.txt"]);
      expect(w.changed(step(3), step(2))).toEqual(["file-3.txt"]);
      expect((await w.forge.pullRequestStatus({ repo: "acme/demo", pr: 3 })).headSha).toBe(w.git("rev-parse", step(3)));
    });

    it("moves the pull requests above a squash-merged one onto the base, without its old commits", async () => {
      const w = new RealGitWorld();
      const built = await w.run("implement-stack", { branch, plan: planOf(3) }, addsFile);
      expect(built.result.status).toBe("succeeded");
      const before = { two: w.git("rev-parse", step(2)), three: w.git("rev-parse", step(3)) };

      // PR 1 is squash-merged on the code host and its branch deleted: main gets one new commit that
      // is no ancestor of PR 2, and the host points PR 2 at main.
      const squash = w.squashMerge(1);
      expect(w.hasBranch(step(1))).toBe(false);
      expect(w.forge.open()).toEqual([`${step(2)} -> main`, `${step(3)} -> ${step(2)}`]);
      expect(w.changed(step(2), "main")).toEqual(["file-1.txt", "file-2.txt"]); // what PR 2 shows until it is restacked

      // The worker's sync marks step 1 merged, then starts the restack.
      const stack = built.stack.map((x) => (x.position === 1 ? { ...x, state: "merged" as const } : x));
      const { result, stack: after, turns } = await w.run("restack-stack", { branch, stack });

      expect(result.error).toBeUndefined();
      expect(result.status).toBe("succeeded");
      expect(turns).toBe(0); // no agent, no model calls
      expect(after.map((x) => x.state)).toEqual(["merged", "in_review", "in_review"]);
      // PR 2 holds its own commit on top of the squash commit, and PR 3 its own on top of that.
      expect(w.log(step(2))).toEqual(["gustwork: PR 2 Add file 2", "[1/3] Add file 1 (#1)", "init"]);
      expect(w.log(step(3))).toEqual(["gustwork: PR 3 Add file 3", ...w.log(step(2))]);
      expect(w.git("rev-parse", `${step(2)}~1`)).toBe(squash);
      expect(w.forge.open()).toEqual([`${step(2)} -> main`, `${step(3)} -> ${step(2)}`]);
      expect(w.changed(step(2), "main")).toEqual(["file-2.txt"]);
      expect(w.changed(step(3), step(2))).toEqual(["file-3.txt"]);
      // Both branches were rewritten, and the code host's refs followed the push.
      expect(w.git("rev-parse", step(2))).not.toBe(before.two);
      expect(w.git("rev-parse", step(3))).not.toBe(before.three);
      expect((await w.forge.pullRequestStatus({ repo: "acme/demo", pr: 3 })).headSha).toBe(w.git("rev-parse", step(3)));
    });

    // PR 1's branch stays after the merge, as in a repository without "Automatically delete head branches":
    // the host then leaves PR 2 on it, and only the restack points PR 2 at main.
    it.each(["rebase", "merge"] as const)("points a pull request at its new base before the push, so CI for pull requests into main runs on it (gustwork#382): %s", async (restackMode) => {
      const w = new RealGitWorld();
      const built = await w.run("implement-stack", { branch, plan: planOf(3) }, addsFile);
      w.squashMerge(1, { deleteBranch: false });
      expect(w.forge.open()).toEqual([`${step(2)} -> ${step(1)}`, `${step(3)} -> ${step(2)}`]);
      w.forge.pushes.length = 0;

      const stack = built.stack.map((x) => (x.position === 1 ? { ...x, state: "merged" as const } : x));
      const { result } = await w.run("restack-stack", { branch, stack, restackMode });

      expect(result.error).toBeUndefined();
      expect(w.forge.pushes).toEqual([
        { pr: 2, base: "main" },
        { pr: 3, base: step(2) },
      ]);
      expect(w.forge.open()).toEqual([`${step(2)} -> main`, `${step(3)} -> ${step(2)}`]);
      expect(w.changed(step(2), "main")).toEqual(["file-2.txt"]);
    });

    it("puts the old base back when the code host refuses the push, and restacks once it is allowed", async () => {
      const w = new RealGitWorld();
      const built = await w.run("implement-stack", { branch, plan: planOf(3) }, addsFile);
      w.squashMerge(1, { deleteBranch: false });
      w.forbidForcePushes("error: GH013: Repository rule violations found.\n- Cannot force-push to this branch");
      const stack = built.stack.map((x) => (x.position === 1 ? { ...x, state: "merged" as const } : x));

      const refused = await w.run("restack-stack", { branch, stack });
      expect(refused.result.status).toBe("needs_human");
      expect(refused.result.error).toContain("refused the force-push");
      // On main, PR 2 would show PR 1's old commit as its own.
      expect(w.forge.open()).toEqual([`${step(2)} -> ${step(1)}`, `${step(3)} -> ${step(2)}`]);

      const again = await w.run("restack-stack", { branch, stack: refused.stack, restackMode: "merge" });
      expect(again.result.error).toBeUndefined();
      expect(w.forge.open()).toEqual([`${step(2)} -> main`, `${step(3)} -> ${step(2)}`]);
      expect(w.changed(step(2), "main")).toEqual(["file-2.txt"]);
      expect(w.changed(step(3), step(2))).toEqual(["file-3.txt"]);
    });

    it.each(["rebase", "merge"] as const)("finds the commits to drop when a pull request points at its new base already, but its branch never moved: %s", async (restackMode) => {
      const w = new RealGitWorld();
      const built = await w.run("implement-stack", { branch, plan: planOf(3) }, addsFile);
      // PR 2 gets a second commit on the same line, so its old commits don't apply on its squash commit.
      w.land(step(2), { "file-2.txt": "better\n" }, "Apply suggestion");

      // PR 2 merges into PR 1's branch, out of order, and its branch goes: the host points PR 3 at PR 1's branch.
      // A restack that stops between changing a base and its push leaves the same.
      w.squashMerge(2);
      expect(w.forge.open()).toEqual([`${step(1)} -> main`, `${step(3)} -> ${step(1)}`]);
      const stack = built.stack.map((x) => (x.position === 2 ? { ...x, state: "merged" as const } : x));
      const { result } = await w.run("restack-stack", { branch, stack, restackMode });

      expect(result.error).toBeUndefined();
      expect(w.forge.open()).toEqual([`${step(1)} -> main`, `${step(3)} -> ${step(1)}`]);
      expect(w.changed(step(3), step(1))).toEqual(["file-3.txt"]);
    });

    it("stops at a pull request that no longer applies on the squash-merged one, and leaves its branch alone", async () => {
      const w = new RealGitWorld();
      const built = await w.run("implement-stack", { branch, plan: planOf(2) }, (t) => t.write("shared.txt", t.n === 1 ? "one\n" : "one\ntwo\n"));
      expect(built.result.status).toBe("succeeded");
      // A reviewer's fix goes onto PR 1 before it merges: PR 2 was cut before it and edits the same line.
      w.land(step(1), { "shared.txt": "uno\n" }, "Apply suggestion");
      w.squashMerge(1);
      const tip = w.git("rev-parse", step(2));

      const stack = built.stack.map((x) => (x.position === 1 ? { ...x, state: "merged" as const } : x));
      const { result, stack: after, repo } = await w.run("restack-stack", { branch, stack });

      expect(result.status).toBe("needs_human");
      expect(result.error).toContain("Restack conflict: step 2 no longer applies cleanly on main");
      expect(result.error).toContain("shared.txt");
      expect(after.map((x) => x.state)).toEqual(["merged", "needs_you"]);
      // Nothing was pushed, and the sandbox has no rebase left open for whoever takes over.
      expect(w.git("rev-parse", step(2))).toBe(tip);
      expect(w.git("-C", repo, "status", "--porcelain", "--untracked-files=no")).toBe("");
    });
  });
});
