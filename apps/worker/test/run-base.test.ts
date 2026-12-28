import type { PullRequestStatus } from "@gustwork/core";
import { describe, expect, it } from "vitest";
import { recordedBase, runBase } from "../src/run-base";

/* Which base branch a run works against once the workspace's base branch has changed (gustwork#202). */

const ws = { repo: "acme/gustwork", baseBranch: "release" };

function forge(o: { prs?: Record<number, string>; heads?: Record<string, string>; fail?: boolean } = {}) {
  const calls: string[] = [];
  return {
    calls,
    pullRequestStatus: async ({ pr }: { repo: string; pr: number }) => {
      calls.push(`status ${pr}`);
      if (o.fail) throw new Error("GitHub is down");
      return { base: o.prs?.[pr] ?? "" } as PullRequestStatus;
    },
    findPullRequest: async ({ head }: { repo: string; head: string }) => {
      calls.push(`find ${head}`);
      const base = o.heads?.[head];
      return base ? { number: 1, url: "", base } : undefined;
    },
  };
}

const item = (position: number, pr?: number) => ({ position, branch: `gustwork/s/pr-${position}`, ...(pr ? { pr: { number: pr, url: "" } } : {}) });

async function resolve(f: ReturnType<typeof forge>, run: { branch: string | null; inputs: Record<string, unknown> }) {
  const stored: string[] = [];
  const base = await runBase(f, ws, run, async (b) => void stored.push(b));
  return { base, stored };
}

describe("runBase", () => {
  it("uses the base stored with the run, without asking the code host", async () => {
    const f = forge();
    expect(await resolve(f, { branch: "gustwork/s", inputs: { base: "main", stack: [item(1, 7)] } })).toEqual({ base: "main", stored: [] });
    expect(f.calls).toEqual([]);
  });

  it("a restack of a stack started before bases were stored stays on the base of its first pull request, and stores it", async () => {
    const f = forge({ prs: { 7: "main", 8: "gustwork/s/pr-1" } });
    // PR 1 merged into main; the workspace now says release.
    expect(await resolve(f, { branch: "gustwork/s", inputs: { stack: [item(2, 8), item(1, 7)] } })).toEqual({ base: "main", stored: ["main"] });
    expect(f.calls).toEqual(["status 7"]);
  });

  it("a stack with no pull request yet takes the workspace's base, and stores it for the runs that continue it", async () => {
    const f = forge();
    expect(await resolve(f, { branch: "gustwork/s", inputs: { stack: [item(1), item(2)] } })).toEqual({ base: "release", stored: ["release"] });
    expect(f.calls).toEqual([]);
  });

  it("a continued single-PR run stays on the base of its open pull request", async () => {
    const f = forge({ heads: { "gustwork/fix-refunds": "main" } });
    expect(await resolve(f, { branch: "gustwork/fix-refunds", inputs: { plan: "p" } })).toEqual({ base: "main", stored: ["main"] });
  });

  it("a run on someone's pull request, or without a branch, follows the workspace and stores nothing", async () => {
    const f = forge({ heads: { "gustwork/s/pr-2": "gustwork/s/pr-1" } });
    expect(await resolve(f, { branch: "gustwork/s/pr-2", inputs: { prNumber: 8 } })).toEqual({ base: "release", stored: [] });
    expect(await resolve(f, { branch: null, inputs: { question: "q" } })).toEqual({ base: "release", stored: [] });
    expect(f.calls).toEqual([]);
  });

  it("fails rather than fall back to the workspace's base when the code host can't be read", async () => {
    await expect(resolve(forge({ fail: true }), { branch: "gustwork/s", inputs: { stack: [item(1, 7)] } })).rejects.toThrow("GitHub is down");
  });
});

describe("recordedBase", () => {
  it("is undefined when the host reports no base", async () => {
    expect(await recordedBase(forge(), "acme/gustwork", { branch: "gustwork/s", inputs: { stack: [item(1, 7)] } })).toBeUndefined();
  });
});
