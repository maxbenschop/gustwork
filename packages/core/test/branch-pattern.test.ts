import { describe, expect, it } from "vitest";
import { checkBranchPattern, DEFAULT_BRANCH_PATTERN, effectiveBranchPattern, exampleBranch, newRunBranch, renderBranch } from "../src/index";

const ok = (pattern: string, opts?: Parameters<typeof checkBranchPattern>[1]) => {
  const r = checkBranchPattern(pattern, opts);
  if (!r.ok) throw new Error(r.error);
  return r;
};
const error = (pattern: string, opts?: Parameters<typeof checkBranchPattern>[1]) => {
  const r = checkBranchPattern(pattern, opts);
  if (r.ok) throw new Error(`${pattern} passed`);
  return r.error;
};

describe("checkBranchPattern", () => {
  it("finds the fixed prefix and makes every branch unique", () => {
    expect(ok("bot/{issue}-{slug}")).toEqual({ ok: true, pattern: "bot/{issue}-{slug}-{random}", prefix: "bot/" });
    expect(ok(DEFAULT_BRANCH_PATTERN)).toEqual({ ok: true, pattern: "gustwork/{slug}-{random}", prefix: "gustwork/" });
    expect(ok("feature/team-a-{slug}").prefix).toBe("feature/team-a-");
    expect(ok("bot/").pattern).toBe("bot/{random}");
    expect(ok("bot/fix").pattern).toBe("bot/fix-{random}");
  });

  it("fills {prefix} with the prefix one level up", () => {
    expect(ok("{prefix}{slug}").prefix).toBe("gustwork/");
    expect(ok("{prefix}payments/{slug}", { parentPrefix: "bot/" })).toMatchObject({ pattern: "bot/payments/{slug}-{random}", prefix: "bot/payments/" });
    expect(error("bot/{prefix}{slug}")).toMatch(/only come first/);
  });

  it("refuses patterns without a fixed prefix", () => {
    expect(error("{slug}")).toMatch(/fixed text/);
    expect(error("{issue}/{slug}")).toMatch(/fixed text/);
    expect(error("  ")).toMatch(/Enter a pattern/);
  });

  it("refuses wildcards, unknown placeholders and names git rejects", () => {
    expect(error("bot/*/{slug}")).toMatch(/Wildcards/);
    expect(error("bot?/{slug}")).toMatch(/Wildcards/);
    expect(error("bot /{slug}")).toMatch(/spaces/);
    expect(error("bot/{name}")).toMatch(/\{name\} isn't a placeholder/);
    expect(error("bot/{slug")).toMatch(/braces/);
    expect(error("bot/../{slug}")).toMatch(/\.\./);
    expect(error("bot//{slug}")).toMatch(/\/\//);
    expect(error("-bot/{slug}")).toMatch(/start with/);
    expect(error("bot/{slug}-{random}/")).toMatch(/end with/);
    expect(error("bot/x.lock/{slug}")).toMatch(/end with/);
    expect(error("bot/.x/{slug}")).toMatch(/dot/);
    expect(error("refs/heads/bot/{slug}")).toMatch(/refs\//);
    expect(error(`bot/${"x".repeat(100)}{slug}`)).toMatch(/under 100/);
  });

  it("refuses prefixes under protected branch names and the base branch", () => {
    for (const p of ["main/{slug}", "release/{slug}", "Master-{slug}", "hotfix/{slug}", "main"]) expect(error(p)).toMatch(/protected/);
    expect(error("trunkline/{slug}", { baseBranch: "trunkline" })).toMatch(/protected/);
    expect(ok("maintenance/{slug}").prefix).toBe("maintenance/");
    expect(ok("main-bot/{slug}").prefix).toBe("main-bot/");
  });
});

describe("renderBranch", () => {
  it("gives the branch from the issue's example", () => {
    expect(renderBranch(ok("bot/{issue}-{slug}").pattern, { title: "Fix login", issue: "ENG-12", random: "3fa9c1" })).toBe("bot/ENG-12-fix-login-3fa9c1");
  });

  it("drops {issue} and its separator when there is no issue", () => {
    expect(renderBranch(ok("bot/{issue}-{slug}").pattern, { title: "Fix login", random: "3fa9c1" })).toBe("bot/fix-login-3fa9c1");
    expect(renderBranch(ok("bot/{issue}/{slug}").pattern, { title: "Fix login", random: "3fa9c1" })).toBe("bot/fix-login-3fa9c1");
    expect(renderBranch(ok("bot/{slug}-{issue}").pattern, { title: "Fix login", issue: "#183", random: "3fa9c1" })).toBe("bot/fix-login-183-3fa9c1");
  });

  it("keeps the default branches as they were", () => {
    expect(renderBranch(DEFAULT_BRANCH_PATTERN, { title: "Add the refund table!", random: "a1b2c3" })).toBe("gustwork/add-the-refund-table-a1b2c3");
    expect(renderBranch(DEFAULT_BRANCH_PATTERN, { title: "???", random: "a1b2c3", fallback: "plan" })).toBe("gustwork/plan-a1b2c3");
    expect(renderBranch(DEFAULT_BRANCH_PATTERN, { title: "x".repeat(80), random: "a1b2c3" })).toBe(`gustwork/${"x".repeat(40)}-a1b2c3`);
  });

  it("never lets a value change the prefix", () => {
    const b = renderBranch(ok("bot/{issue}-{slug}").pattern, { title: "../../main", issue: "../refs/heads/main", random: "3fa9c1" });
    expect(b.startsWith("bot/")).toBe(true);
    expect(b).not.toContain("..");
    expect(b).toBe("bot/refs-heads-main-main-3fa9c1");
  });

  it("shows an example for settings pages", () => {
    expect(exampleBranch(ok("bot/{issue}-{slug}").pattern)).toBe("bot/ENG-12-fix-login-redirect-3fa9c1");
  });
});

describe("effectiveBranchPattern", () => {
  it("prefers the workspace, then the organization, then the default", () => {
    expect(effectiveBranchPattern({})).toEqual({ pattern: DEFAULT_BRANCH_PATTERN, prefix: "gustwork/" });
    expect(effectiveBranchPattern({ organization: "bot/{slug}" }).prefix).toBe("bot/");
    expect(effectiveBranchPattern({ organization: "bot/{slug}", workspace: "{prefix}pay/{slug}" }).prefix).toBe("bot/pay/");
    expect(effectiveBranchPattern({ organization: "bot/{slug}", workspace: "team/{issue}-{slug}" }).prefix).toBe("team/");
  });

  it("falls back when a stored pattern no longer passes", () => {
    expect(effectiveBranchPattern({ organization: "main/{slug}" }).prefix).toBe("gustwork/");
    expect(effectiveBranchPattern({ organization: "bot/{slug}", workspace: "{slug}" }).prefix).toBe("bot/");
    expect(effectiveBranchPattern({ workspace: "dev/{slug}", baseBranch: "dev" }).prefix).toBe("gustwork/");
  });

  it("gives a run its branch and the prefix to store", () => {
    expect(newRunBranch({ workspace: "bot/{issue}-{slug}" }, { title: "Fix login", issue: "ENG-12", random: "3fa9c1" })).toEqual({ branch: "bot/ENG-12-fix-login-3fa9c1", prefix: "bot/" });
  });
});
