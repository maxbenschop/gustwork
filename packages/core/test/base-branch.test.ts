import { describe, expect, it } from "vitest";
import { RepoUnreachable } from "../src/ports";
import { baseBranchNote, branchNameProblem, checkBranch } from "../src/base-branch";

const forge = (branches: string[], main: string | Error = "main") => ({
  branchHead: async ({ branch }: { repo: string; branch: string }) => {
    if (!branches.includes(branch)) throw Object.assign(new Error("Not Found"), { status: 404 });
    return "a".repeat(40);
  },
  defaultBranch: async () => {
    if (main instanceof Error) throw main;
    return main;
  },
});

describe("branchNameProblem", () => {
  it("takes the names people use", () => {
    for (const name of ["main", "master", "release/2.4", "feature/JIRA-12_fix", "v1.x", "users/ana/hotfix"]) expect(branchNameProblem(name)).toBeUndefined();
  });

  it("refuses what git refuses", () => {
    for (const name of ["", "my branch", "a..b", "-x", "/main", "main/", "main.", "a//b", "a:b", "a~1", "a^", "what?", "a*", "a[1]", "a\\b", "x.lock", ".hidden", "a/.b", "@", "a@{1}"]) {
      expect(branchNameProblem(name), name).toBe("Enter a branch name, like main or release/2.4.");
    }
  });
});

describe("checkBranch", () => {
  it("finds a branch that is there", async () => {
    expect(await checkBranch(forge(["main", "release/2.4"]), "acme/api", "release/2.4")).toBe("exists");
  });

  it("says a branch is missing only when the repository itself can be read", async () => {
    expect(await checkBranch(forge(["main"]), "acme/api", "mian")).toBe("missing");
    expect(await checkBranch(forge([], new Error("no access")), "acme/api", "main")).toBe("unknown");
  });

  it("takes a host's \"can't reach the repository\" for a missing branch as not found too (GitHub's 404)", async () => {
    const github = {
      branchHead: async (): Promise<string> => {
        throw new RepoUnreachable("acme/api", "GitHub GET /repos/acme/api/branches/mian failed: 404.");
      },
      defaultBranch: async () => "main",
    };
    expect(await checkBranch(github, "acme/api", "mian")).toBe("missing");
  });

  it("doesn't call a branch missing when the host failed for another reason", async () => {
    for (const err of [Object.assign(new Error("Bad Gateway"), { status: 502 }), Object.assign(new Error("rate limited"), { status: 429 }), new TypeError("fetch failed")]) {
      const failing = {
        branchHead: async (): Promise<string> => {
          throw err;
        },
        defaultBranch: async () => "main",
      };
      expect(await checkBranch(failing, "acme/api", "release/2.4"), err.message).toBe("unknown");
    }
  });

  it("doesn't call an empty repository's default branch missing", async () => {
    expect(await checkBranch(forge([], "trunk"), "acme/api", "trunk")).toBe("unknown");
  });

  it("is unknown without a host to ask, or when the host is too slow", async () => {
    expect(await checkBranch(null, "acme/api", "main")).toBe("unknown");
    expect(await checkBranch({ branchHead: async () => "a" }, "acme/api", "main")).toBe("unknown");
    const slow = { branchHead: () => new Promise<string>(() => {}), defaultBranch: async () => "main" };
    expect(await checkBranch(slow, "acme/api", "main", 5)).toBe("unknown");
  });
});

describe("baseBranchNote", () => {
  it("speaks up only when the base isn't the workspace's", () => {
    expect(baseBranchNote("main", "main")).toBeUndefined();
    expect(baseBranchNote("main", undefined)).toBeUndefined();
    expect(baseBranchNote("release/2.4", "main")).toBe("Targets `release/2.4`, not the workspace's base branch `main`.");
  });
});
