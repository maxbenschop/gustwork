import { describe, expect, it } from "vitest";
import { cloneKey, cloneTag, outsidePaths, parseChecksConfig, parseWorkspacePaths, safeWorkspacePaths, scopeChecks, workspacePathsSection } from "../src/index";

describe("parseWorkspacePaths", () => {
  it("cleans, sorts and drops duplicates and nested directories", () => {
    expect(parseWorkspacePaths("services/payments/\n./libs/shared, services/payments\nservices/payments/api\n\n")).toEqual(["libs/shared", "services/payments"]);
    expect(parseWorkspacePaths("")).toEqual([]);
    expect(parseWorkspacePaths(["apps/web app"])).toEqual(["apps/web app"]);
  });

  it.each([
    ["/etc", "relative to the repository root"],
    ["a/../b", '".."'],
    ["services/*", "plain directory"],
    ["a'b", "plain directory"],
    ["$(id)", "plain directory"],
    ["-rf", "dash"],
    [".git/hooks", "git's own directory"],
    ["x".repeat(201), "at most 200"],
  ])("refuses %s", (path, why) => {
    expect(() => parseWorkspacePaths([path])).toThrow(why);
  });

  it("refuses more directories than a workspace may have", () => {
    expect(() => parseWorkspacePaths(Array.from({ length: 51 }, (_, i) => `d${i}`))).toThrow("at most 50");
  });

  it("drops stored paths that would not pass", () => {
    expect(safeWorkspacePaths(["ok/dir", "../no", "a`b"])).toEqual(["ok/dir"]);
    expect(safeWorkspacePaths(null)).toEqual([]);
  });
});

describe("outsidePaths", () => {
  it("counts root files and .gustwork as inside", () => {
    const files = ["README.md", ".gustwork/config.yml", "services/payments/a.ts", "services/payments-v2/a.ts", "libs/x/y.ts"];
    expect(outsidePaths(files, ["services/payments"])).toEqual(["services/payments-v2/a.ts", "libs/x/y.ts"]);
    expect(outsidePaths(files, [])).toEqual([]);
  });
});

describe("cloneKey and cloneTag", () => {
  it("are empty for the default clone, and differ by directories whatever their order", () => {
    expect(cloneKey()).toBe("");
    expect(cloneTag({ partial: true, paths: [] })).toBe("");
    expect(cloneKey({ partial: false })).toBe("full");
    expect(cloneKey({ paths: ["b", "a"] })).toBe("paths=a,b");
    expect(cloneKey({ partial: false, paths: ["a"] })).toBe("full|paths=a");
    expect(cloneTag({ paths: ["b", "a"] })).toBe(cloneTag({ paths: ["a", "b"] }));
    expect(cloneTag({ paths: ["a"] })).toMatch(/^p[0-9a-f]{10}$/);
    expect(cloneTag({ paths: ["a"] })).not.toBe(cloneTag({ paths: ["b"] }));
  });
});

describe("workspacePathsSection", () => {
  it("is empty without directories, and names them otherwise", () => {
    expect(workspacePathsSection([])).toBe("");
    expect(workspacePathsSection(["services/payments"])).toContain("- `services/payments/`");
  });

  it("reads files elsewhere from the checked-out commit, not from the base branch", () => {
    // A run that continues a branch or addresses review feedback is ahead of the base: origin/<base> has the old file.
    const text = workspacePathsSection(["services/payments"]);
    expect(text).toContain("git show HEAD:<path>");
    expect(text).toContain("git ls-tree HEAD <dir>/");
    expect(text).not.toContain("origin/");
  });
});

describe("scopeChecks", () => {
  const config = parseChecksConfig(`
autofix:
  - { name: format payments, run: make fmt, paths: [services/payments] }
checks:
  - npm run lint
  - { name: payments, run: make test, paths: [services/payments/] }
  - { name: search, run: make test, paths: [services/search] }
  - { name: all services, run: make services, paths: [services] }
  - { name: payments api, run: make api, paths: [services/payments/api] }
`);

  it("keeps commands without paths and those that overlap the workspace's directories", () => {
    const { config: scoped, skipped } = scopeChecks(config, ["services/payments"]);
    expect(scoped.autofix.map((c) => c.name)).toEqual(["format payments"]);
    expect(scoped.checks.map((c) => c.name)).toEqual(["npm run lint", "payments", "all services", "payments api"]);
    expect(skipped).toEqual(["search"]);
  });

  it("runs everything in a workspace that covers the whole repository", () => {
    expect(scopeChecks(config, [])).toEqual({ config, skipped: [] });
  });

  it("refuses a path that is not a plain directory", () => {
    expect(() => parseChecksConfig("checks:\n  - { run: x, paths: ['../up'] }\n")).toThrow();
    expect(() => parseChecksConfig("checks:\n  - { run: x, paths: [] }\n")).toThrow();
  });
});
