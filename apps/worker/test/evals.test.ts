import type { ChatModel, EvalResultRow, Forge, ModelAccess } from "@gustwork/core";
import { describe, expect, it } from "vitest";
import { handleEvalJob, promotedPrompts, type EvalDeps, type EvalStore } from "../src/evals";

const DIFF = `diff --git a/lib/a.rb b/lib/a.rb
--- a/lib/a.rb
+++ b/lib/a.rb
@@ -1,2 +1,3 @@
 def total
+  sum += 1
 end
`;
const model: ModelAccess = { model: "m", protocol: "anthropic", baseUrl: "", apiKey: "sk-test-12345678" };

type Run = NonNullable<Awaited<ReturnType<EvalStore["run"]>>> & { total: number; done: number; error?: string | null };
type Case = { id: string; type: "incident" | "clean"; diff: string | null; culprit: null; status: string; prNumber: number; error?: string | null };

/** The store in memory, with the two database behaviours the worker relies on: the unique key and the foreign key. */
function memory(init: { cases?: Case[]; results?: string[]; status?: string } = {}) {
  const run: Run = { id: "r1", evalSetId: "s1", status: init.status ?? "queued", versions: [{ key: "builtin", prompt: "old" }, { key: "v2", prompt: "new" }], providerId: "p", model: "m", reviewer: "correctness", createdBy: null, startedAt: null, total: 0, done: 0 };
  const cases = new Map((init.cases ?? ["c1", "c2", "c3"].map((id, i): Case => ({ id, type: "clean", diff: DIFF, culprit: null, status: "ready", prNumber: i + 1 }))).map((c) => [c.id, c]));
  const results = new Map<string, EvalResultRow | null>((init.results ?? []).map((k) => [k, null]));
  /** Deleting the set cascades to its cases, runs and results. */
  const state = { deleted: false };
  const deleteSet = () => ((state.deleted = true), cases.clear(), results.clear());
  const store: EvalStore = {
    importCase: async (id) => (cases.has(id) ? { status: cases.get(id)!.status, prNumber: cases.get(id)!.prNumber, repo: "acme/api" } : undefined),
    updateCase: async (id, patch) => void Object.assign(cases.get(id)!, patch),
    run: async (id) => (id === run.id ? { ...run } : undefined),
    readyCases: async () => [...cases.values()].filter((c) => c.status === "ready"),
    storedResults: async () => [...results.keys()].map((k) => ({ caseId: k.split(":")[0]!, versionKey: k.split(":")[1]! })),
    updateRun: async (_id, patch) => void (state.deleted || Object.assign(run, patch)),
    saveResult: async (_id, r) => {
      if (state.deleted) throw new Error("The eval was deleted while it was running.");
      if (!cases.has(r.caseId)) return (run.total--, "gone");
      const key = `${r.caseId}:${r.versionKey}`;
      if (results.has(key)) return "duplicate";
      results.set(key, r);
      run.done++;
      return "stored";
    },
  };
  return { run, cases, results, store, deleteSet };
}

function deps(store: EvalStore, complete: ChatModel["complete"] = async () => "[]"): EvalDeps & { calls: () => number } {
  let calls = 0;
  return {
    store,
    forge: () => ({ pullRequest: async ({ number }: { number: number }) => ({ title: `PR ${number}`, url: `https://github.com/acme/api/pull/${number}`, headSha: "abc", diff: DIFF }) }) as unknown as Forge,
    access: async () => ({ model, chat: { complete: (req) => (calls++, complete(req)) } }),
    calls: () => calls,
  };
}

describe("running an eval", () => {
  it("replays every PR with every version and finishes", async () => {
    const m = memory();
    const d = deps(m.store);
    await handleEvalJob({ kind: "run", evalRunId: "r1" }, d);
    expect(m.run).toMatchObject({ status: "finished", total: 6, done: 6 });
    expect(d.calls()).toBe(6);
    expect([...m.results.keys()].sort()).toEqual(["c1:builtin", "c1:v2", "c2:builtin", "c2:v2", "c3:builtin", "c3:v2"]);
  });

  it("continues an interrupted run without paying for stored reviews again", async () => {
    const m = memory({ status: "running", results: ["c1:builtin", "c1:v2", "c2:builtin"] });
    m.run.done = 3;
    const d = deps(m.store);
    await handleEvalJob({ kind: "run", evalRunId: "r1" }, d);
    expect(d.calls()).toBe(3);
    expect(m.run).toMatchObject({ status: "finished", total: 6, done: 6 });
  });

  it("does nothing for a run that already ended", async () => {
    const m = memory({ status: "finished" });
    const d = deps(m.store);
    await handleEvalJob({ kind: "run", evalRunId: "r1" }, d);
    expect(d.calls()).toBe(0);
  });

  it("makes a second job for the same eval wait for the first, so no review is paid for twice", async () => {
    const m = memory();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = new AbortController();
    const d = deps(m.store, async () => (await gate, "[]"));
    const a = handleEvalJob({ kind: "run", evalRunId: "r1" }, d, first.signal);
    const b = handleEvalJob({ kind: "run", evalRunId: "r1" }, d, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 10));
    // Only the first pass is calling the model. pg-boss then takes the job from it, as at expiry.
    expect(d.calls()).toBe(3);
    first.abort();
    release();
    await Promise.all([a, b]);
    expect(d.calls()).toBe(6);
    expect(m.run).toMatchObject({ status: "finished", total: 6, done: 6 });
  });

  it("leaves the run for the next pass when its job is taken away", async () => {
    const m = memory();
    const ac = new AbortController();
    const d = deps(m.store, async () => (ac.abort(), "[]"));
    await handleEvalJob({ kind: "run", evalRunId: "r1" }, d, ac.signal);
    expect(m.run.status).toBe("running");
    expect(m.run.done).toBeLessThan(6);
  });

  it("keeps going when a PR is removed from the set mid-run", async () => {
    const m = memory();
    const d = deps(m.store, async () => (m.cases.delete("c2"), "[]"));
    await handleEvalJob({ kind: "run", evalRunId: "r1" }, d);
    expect(m.run).toMatchObject({ status: "finished", total: 4, done: 4 });
    expect([...m.results.keys()].sort()).toEqual(["c1:builtin", "c1:v2", "c3:builtin", "c3:v2"]);
  });

  it("stops replaying when the set is deleted mid-run", async () => {
    const m = memory({ cases: Array.from({ length: 20 }, (_, i): Case => ({ id: `c${i}`, type: "clean", diff: DIFF, culprit: null, status: "ready", prNumber: i + 1 })) });
    const d = deps(m.store, async () => (m.deleteSet(), "[]"));
    await handleEvalJob({ kind: "run", evalRunId: "r1" }, d);
    // Only the reviews already in flight when the set went away, not the other 37.
    expect(d.calls()).toBeLessThanOrEqual(3);
    expect(m.results.size).toBe(0);
  });

  it("records a failed model call on its PR and still finishes", async () => {
    const m = memory();
    await handleEvalJob({ kind: "run", evalRunId: "r1" }, deps(m.store, async ({ system }) => (system.startsWith("new") ? Promise.reject(new Error("401 bad key sk-test-12345678")) : "[]")));
    expect(m.run).toMatchObject({ status: "finished", done: 6 });
    expect(m.results.get("c1:v2")).toMatchObject({ status: "error", error: "401 bad key [REDACTED]" });
  });

  it("stops with the reason once the eval is over its budget, and ends its gateway key", async () => {
    const m = memory();
    const d = deps(m.store);
    let revoked = 0;
    const over = "This run used 21,000,000 tokens, its budget is 20,000,000. It was stopped so it can't spend more.";
    await handleEvalJob({ kind: "run", evalRunId: "r1" }, { ...d, access: async (run) => ({ ...(await d.access(run)), halt: () => (d.calls() >= 2 ? over : undefined), revoke: () => void revoked++ }) });
    expect(m.run).toMatchObject({ status: "failed", error: over });
    // The three loops finish what they had in flight and start nothing more.
    expect(d.calls()).toBeLessThanOrEqual(4);
    expect(revoked).toBe(1);
  });

  it("fails the run with the reason when the model can't be resolved", async () => {
    const m = memory();
    await handleEvalJob({ kind: "run", evalRunId: "r1" }, { ...deps(m.store), access: async () => Promise.reject(new Error("model provider is missing or disabled")) });
    expect(m.run).toMatchObject({ status: "failed", error: "model provider is missing or disabled" });
  });
});

describe("importing a PR", () => {
  const importing = (): Case[] => [{ id: "c1", type: "incident", diff: null, culprit: null, status: "importing", prNumber: 4821 }];

  it("stores the diff and marks the PR ready", async () => {
    const m = memory({ cases: importing() });
    await handleEvalJob({ kind: "import", caseId: "c1" }, deps(m.store));
    expect(m.cases.get("c1")).toMatchObject({ status: "ready", title: "PR 4821", headSha: "abc", diff: DIFF, error: null });
  });

  it("says why an import failed", async () => {
    const m = memory({ cases: importing() });
    const forge = () => ({ pullRequest: async () => Promise.reject(new Error("GitHub GET /pulls/4821 404 Not Found")) }) as unknown as Forge;
    await handleEvalJob({ kind: "import", caseId: "c1" }, { ...deps(m.store), forge });
    expect(m.cases.get("c1")).toMatchObject({ status: "failed", error: "Couldn't import #4821 from acme/api: it doesn't exist, or Gustwork's GitHub connection can't see it. Remove it or re-import." });
  });

  it("leaves a PR that is not waiting for an import alone", async () => {
    const m = memory();
    await handleEvalJob({ kind: "import", caseId: "c1" }, { ...deps(m.store), forge: () => { throw new Error("not called"); } });
    expect(m.cases.get("c1")!.status).toBe("ready");
  });
});

describe("promotedPrompts", () => {
  const files = async (ref: string) => `file:${ref}`;
  const live = async (name: string) => (name === "security" ? "promoted security prompt" : undefined);

  it("loads a reviewer's promoted version, and the file when nothing is promoted", async () => {
    const load = promotedPrompts(live, files);
    expect(await load("@reviewers/security.md")).toBe("promoted security prompt");
    expect(await load("@reviewers/correctness.md")).toBe("file:@reviewers/correctness.md");
  });

  it("never asks for a promoted version of a prompt that is not a reviewer", async () => {
    const load = promotedPrompts(async () => "wrong", files);
    expect(await load("@agents/implement.md")).toBe("file:@agents/implement.md");
    expect(await load("@reviewers/../agents/implement.md")).toBe("file:@reviewers/../agents/implement.md");
  });
});
