import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { workflowPushBlocked, workflowRefusal } from "../src/index";
import { cleanUpWorlds, failed, PASSED, RealGitWorld } from "./real-git-world";

/**
 * Changes to `.github/workflows/` (#203). GitHub refuses them from an App token without the
 * `workflows` permission, so the engine hands such a change to a person before pushing, and reads
 * GitHub's refusal the same way when a push is refused after all. Against real git
 * (real-git-world.ts), because which commits a push would send is git's to say.
 */

afterEach(cleanUpWorlds);

const branch = "gustwork/my-plan-abc123";
const inputs = { branch, plan: "# Plan\n\nAdd a lint job." };
const lint = ".github/workflows/lint.yml";
const yml = "on: push\njobs: {}\n";

/** A world whose code host refuses workflow files from Gustwork, as GitHub does from its App. */
function appWorld() {
  const w = new RealGitWorld();
  w.forge.refusesWorkflowPushes = true;
  return w;
}

describe("a change to .github/workflows", () => {
  it("stops as needs-you before pushing, naming the files and the way out", async () => {
    const w = appWorld();
    const { result } = await w.run("implement-plan", inputs, (t) => {
      t.write("app.txt", "one\n");
      t.write(lint, yml);
      t.write(".github/workflows/release.yml", yml);
    });

    expect(result.status).toBe("needs_human");
    expect(result.error).toContain("which Gustwork's GitHub App is not allowed to push");
    expect(result.error).toContain(`- ${lint}\n- .github/workflows/release.yml\n`);
    expect(result.error).toContain("Nothing was pushed");
    expect(result.error).toContain(`Push the workflow change to the branch \`${branch}\` yourself, from your own clone`);
    expect(result.error).not.toContain("Take over");
    expect(w.hasBranch(branch)).toBe(false);
    expect(w.forge.changes).toHaveLength(0);
  });

  it("stops a CI fix that edits a workflow, after the first push went out", async () => {
    const w = appWorld();
    w.git("update-ref", "refs/heads/seeded", w.land("main", { [lint]: yml }, "Add lint"));
    w.forge.ci = () => failed("lint: no such script");
    const { result } = await w.run("implement-plan", inputs, (t) => (t.prompt.includes("fix-ci") ? t.write(lint, "on: push\njobs: { lint: {} }\n") : t.write("app.txt", "one\n")));

    expect(result.status).toBe("needs_human");
    expect(result.error).toContain(`- ${lint}\n`);
    // The first push had no workflow change and went out; the CI fix did not.
    expect(w.log(branch)).toEqual(["gustwork: implement plan", "Add lint", "init"]);
  });

  it("is pushed when the host takes workflow files from this credential", async () => {
    const w = new RealGitWorld();
    const { result } = await w.run("implement-plan", inputs, (t) => t.write(lint, yml));

    expect(result.error).toBeUndefined();
    expect(result.status).toBe("succeeded");
    expect(w.changed(branch, "main")).toEqual([lint]);
  });

  it("leaves a workflow change alone that a person pushed to the branch, or that came in with the base", async () => {
    const w = appWorld();
    w.land("main", { ".github/workflows/ci.yml": yml }, "Add CI");
    // CI fails on the first commit; by then a person has pushed the workflow change themselves.
    w.forge.ci = (_ref, poll) => {
      if (poll > 1) return PASSED;
      w.land(branch, { [lint]: yml }, "Add lint job");
      return failed("test: expected a second line");
    };
    const { result } = await w.run("implement-plan", inputs, (t) => t.write("app.txt", t.prompt.includes("fix-ci") ? "one\ntwo\n" : "one\n"));

    expect(result.error).toBeUndefined();
    expect(result.status).toBe("succeeded");
    expect(w.log(branch)).toEqual(["gustwork: fix CI (round 1)", "Add lint job", "gustwork: implement plan", "Add CI", "init"]);
  });

  it("lets a continued run push on top of a workflow change that is already on its branch", async () => {
    const w = appWorld();
    w.forge.ci = () => failed("test: which colour?");
    const first = await w.run("implement-plan", inputs, (t) => {
      if (!t.prompt.includes("fix-ci")) return t.write("app.txt", "one\n");
      t.ask("Which colour?");
    });
    expect(first.result.status).toBe("needs_human");
    w.land(branch, { [lint]: yml }, "Add lint job");
    w.forge.ci = () => PASSED;

    const second = await w.run("implement-plan", { ...inputs, instructions: "Blue." }, (t) => t.write("colour.txt", "blue\n"));
    expect(second.result.error).toBeUndefined();
    expect(second.result.status).toBe("succeeded");
    expect(w.log(branch)[1]).toBe("Add lint job");
  });

  it("lets the later steps of a stack go on after a person pushed an earlier step's workflow change", async () => {
    const w = appWorld();
    const plan = "# Plan\n\n## PR stack\n\n### PR 1: Add a lint job\n- lint.yml\n\n### PR 2: Add file 2\n- file-2.txt\n";
    const step = (n: number) => `${branch}/pr-${n}`;
    const first = await w.run("implement-stack", { branch, plan }, (t) => {
      t.write("file-1.txt", "one\n");
      t.write(lint, yml);
    });
    expect(first.result.status).toBe("needs_human");
    expect(first.result.error).toContain(`Push the workflow change to the branch \`${step(1)}\` yourself`);
    expect(w.hasBranch(step(1))).toBe(false);

    // A person does what the message says: step 1's branch, workflow included, from their own clone.
    w.git("branch", step(1), "main");
    w.land(step(1), { "file-1.txt": "one\n", [lint]: yml }, "Add lint job");

    const second = await w.run("implement-stack", { branch, plan, stack: first.stack }, (t) => t.write(`file-${t.n}.txt`, t.n === 1 ? "one\n" : "two\n"));
    expect(second.result.error).toBeUndefined();
    expect(second.result.status).toBe("succeeded");
    expect(second.stack.map((x) => x.state)).toEqual(["in_review", "in_review"]);
    expect(w.changed(step(2), step(1))).toEqual(["file-2.txt"]);
    expect(w.log(step(2))[1]).toBe("Add lint job");

    // A third run keeps both steps as they are; a step added on top of them is not held up either.
    const third = await w.run("implement-stack", { branch, plan: `${plan}\n### PR 3: Add file 3\n- file-3.txt\n`, stack: second.stack }, (t) => t.write("file-3.txt", "three\n"));
    expect(third.result.error).toBeUndefined();
    expect(w.changed(step(3), step(2))).toEqual(["file-3.txt"]);
  });

  it("passes on a later step's question after a person pushed an earlier step's workflow change", async () => {
    const w = appWorld();
    const plan = "# Plan\n\n## PR stack\n\n### PR 1: Add a lint job\n- lint.yml\n\n### PR 2: Add file 2\n- file-2.txt\n";
    const step = (n: number) => `${branch}/pr-${n}`;
    const first = await w.run("implement-stack", { branch, plan }, (t) => {
      t.write("file-1.txt", "one\n");
      t.write(lint, yml);
    });
    expect(first.result.status).toBe("needs_human");
    w.git("branch", step(1), "main");
    w.land(step(1), { "file-1.txt": "one\n", [lint]: yml }, "Add lint job");

    // Step 2's first push is the work in progress before its question: step 1's commits are not its to answer for.
    const second = await w.run("implement-stack", { branch, plan, stack: first.stack }, (t) => {
      if (t.n === 1) return t.write("file-1.txt", "one\n");
      t.write("file-2.txt", "two\n");
      t.ask("Which colour?");
    });
    expect(second.result.status).toBe("needs_human");
    expect(second.result.error).toContain("Which colour?");
    expect(second.result.error).not.toContain("workflows");
    expect(second.stack.map((x) => x.state)).toEqual(["in_review", "needs_you"]);
    expect(w.log(step(2)).slice(0, 2)).toEqual(["gustwork: work in progress before question", "Add lint job"]);
    expect(w.changed(step(2), step(1))).toEqual(["file-2.txt"]);
  });

  it("reads the host's refusal as needs-you when a push is refused after all", async () => {
    // A host that refuses the push itself, in GitHub's words; nothing told the engine beforehand.
    const w = new RealGitWorld();
    const hook = join(w.remote, "hooks", "pre-receive");
    writeFileSync(hook, `#!/bin/sh\necho 'refusing to allow a GitHub App to create or update workflow \`${lint}\` without \`workflows\` permission' >&2\nexit 1\n`);
    chmodSync(hook, 0o755);
    const { result } = await w.run("implement-plan", inputs, (t) => t.write(lint, yml));

    expect(result.status).toBe("needs_human");
    expect(result.error).toContain("which Gustwork's GitHub App is not allowed to push");
    expect(result.error).toContain(`- ${lint}\n`);
    expect(w.hasBranch(branch)).toBe(false);
  });
});

describe("workflowRefusal", () => {
  it("finds the workflow files GitHub names", () => {
    const out =
      "To https://github.com/acme/api.git\n ! [remote rejected] gustwork/x -> gustwork/x (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)\nerror: failed to push some refs to 'https://github.com/acme/api.git'";
    expect(workflowRefusal(out)).toEqual([".github/workflows/ci.yml"]);
    expect(workflowRefusal("! [remote rejected] x -> x (refusing to allow a Personal Access Token to create or update workflow `.github/workflows/a.yml` without `workflow` scope)")).toEqual([".github/workflows/a.yml"]);
  });

  it("ignores other failures", () => {
    expect(workflowRefusal(" ! [rejected] x -> x (fetch first)\nerror: failed to push some refs")).toBeUndefined();
    expect(workflowRefusal("remote: error: GH006: Protected branch update failed")).toBeUndefined();
  });
});

describe("workflowPushBlocked", () => {
  it("lists at most 20 files", () => {
    const text = workflowPushBlocked(Array.from({ length: 23 }, (_, i) => `.github/workflows/w${i}.yml`), "gustwork/x");
    expect(text).toContain("- .github/workflows/w19.yml\n- and 3 more\n");
    expect(text).not.toContain("w20.yml");
  });
});
