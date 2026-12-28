/** Base branches are checked on the code host when they are saved (gustwork#207). */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ branches: ["master", "release/2.4", "release/2.5"] as string[] | null, main: "master", reads: true }));

vi.mock("server-only", () => ({}));
vi.mock("./code-host", async () => ({ hostTerms: async () => (await import("@gustwork/core")).codeHostTerms("gitlab") }));
vi.mock("./forge", () => ({
  hostForge: async () =>
    state.branches && {
      branchHead: async ({ branch }: { branch: string }) => {
        if (!state.reads || !state.branches!.includes(branch)) throw Object.assign(new Error("404 Not Found"), { status: 404 });
        return "a".repeat(40);
      },
      defaultBranch: async () => {
        if (!state.reads) throw new Error("404 Not Found");
        return state.main;
      },
      branches: async ({ query = "", limit = 30 }: { query?: string; limit?: number }) => {
        if (!state.reads) throw new Error("404 Not Found");
        return state.branches!.filter((b) => b.startsWith(query)).slice(0, limit);
      },
    },
}));

const { assertBaseBranch, hostDefaultBranch, suggestBranches } = await import("./base-branch");

beforeEach(() => {
  state.branches = ["master", "release/2.4", "release/2.5"];
  state.main = "master";
  state.reads = true;
});

describe("assertBaseBranch", () => {
  it("takes a branch the host has", async () => {
    await expect(assertBaseBranch("acme/api", "release/2.4")).resolves.toBeUndefined();
  });

  it("refuses a typo with a field error that names the host", async () => {
    await expect(assertBaseBranch("acme/api", "main")).rejects.toMatchObject({ name: "UserError", message: "This branch doesn't exist on GitLab.", field: "baseBranch" });
    await expect(assertBaseBranch("acme/api", "relaese/2.4", "base")).rejects.toMatchObject({ field: "base" });
  });

  it("refuses what can't be a branch name without asking the host", async () => {
    state.branches = null;
    await expect(assertBaseBranch("acme/api", "release 2.4")).rejects.toMatchObject({ message: "Enter a branch name, like main or release/2.4.", field: "baseBranch" });
  });

  it("lets the branch through when the host can't say", async () => {
    // Not connected yet.
    state.branches = null;
    await expect(assertBaseBranch("acme/api", "main")).resolves.toBeUndefined();
    // Connected, but the repository can't be read: the run's clone reports that, as before.
    state.branches = ["master"];
    state.reads = false;
    await expect(assertBaseBranch("acme/api", "main")).resolves.toBeUndefined();
  });
});

describe("what the forms ask the host", () => {
  it("proposes the repository's default branch, or nothing when it can't be read", async () => {
    expect(await hostDefaultBranch("acme/api")).toBe("master");
    state.reads = false;
    expect(await hostDefaultBranch("acme/api")).toBeNull();
    state.branches = null;
    expect(await hostDefaultBranch("acme/api")).toBeNull();
  });

  it("suggests branches for what was typed, and none when the host fails", async () => {
    expect(await suggestBranches("acme/api", " release/")).toEqual(["release/2.4", "release/2.5"]);
    expect(await suggestBranches("acme/api", "")).toEqual(["master", "release/2.4", "release/2.5"]);
    state.reads = false;
    expect(await suggestBranches("acme/api", "rel")).toEqual([]);
  });
});
