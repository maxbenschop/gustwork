import { describe, expect, it } from "vitest";
import {
  chooseTests,
  detectRunner,
  globalChanges,
  parseChecksConfig,
  parseListing,
  parseTestMap,
  selectByMap,
  selectByPath,
  subjectOf,
  testCommand,
  type SelectionSource,
} from "../src/index";

describe("tests config", () => {
  it("defaults to auto selection with a 200-file cap", () => {
    const cfg = parseChecksConfig(`tests:\n  run: pnpm vitest run {files}\n`);
    expect(cfg.tests).toEqual({ select: "auto", run: "pnpm vitest run {files}", maxFiles: 200, timeoutSeconds: 900, mapTimeoutSeconds: 3600 });
  });

  it("is absent without a tests section", () => {
    expect(parseChecksConfig("checks: [pnpm lint]").tests).toBeUndefined();
  });

  it("needs a selector for select: command, and rejects unknown keys", () => {
    expect(() => parseChecksConfig("tests:\n  run: x\n  select: command\n")).toThrow(/selector/);
    expect(() => parseChecksConfig("tests:\n  run: x\n  maxfiles: 3\n")).toThrow();
    expect(() => parseChecksConfig("tests:\n  select: auto\n")).toThrow();
  });
});

describe("coverage maps", () => {
  it("turns the plain format into the compact one", () => {
    const map = parseTestMap({ version: 1, tests: { "./a.test.ts": ["a.ts", "lib/b.ts", "a.ts"], "b.test.ts": ["lib/b.ts"] } });
    expect(map).toEqual({ version: 1, files: ["a.ts", "lib/b.ts"], tests: { "a.test.ts": [0, 1], "b.test.ts": [1] } });
    // The stored format reads back as itself.
    expect(parseTestMap(JSON.stringify(map))).toEqual(map);
  });

  it("rejects paths outside the repository, bad indexes and empty maps", () => {
    expect(() => parseTestMap({ version: 1, tests: { "a.test.ts": ["../secrets"] } })).toThrow();
    expect(() => parseTestMap({ version: 1, tests: { "/abs.test.ts": [] } })).toThrow();
    expect(() => parseTestMap({ version: 1, files: ["a.ts"], tests: { "a.test.ts": [3] } })).toThrow(/past the end/);
    expect(() => parseTestMap({ version: 1, tests: {} })).toThrow(/no tests/);
    expect(() => parseTestMap({ version: 2, tests: { "a.test.ts": [] } })).toThrow();
  });

  it("selects the tests that cover a changed file and reports changed files no test covers", () => {
    const map = parseTestMap({ version: 1, tests: { "a.test.ts": ["a.ts", "util.ts", "x.ts"], "b.test.ts": ["b.ts"], "c.test.ts": ["c.ts"] } });
    const { selected, unmapped } = selectByMap(map, ["util.ts", "x.ts", "a.ts", "new.ts", "c.test.ts"]);
    expect([...selected]).toEqual([["a.test.ts", "covers a.ts, util.ts and 1 more"]]);
    // A changed test runs anyway, so it is not "unmapped".
    expect(unmapped).toEqual(["new.ts"]);
  });
});

describe("matching tests by path", () => {
  it("knows what each convention's test is named after", () => {
    expect(subjectOf("src/foo.test.ts")).toBe("foo");
    expect(subjectOf("src/foo.bar.spec.tsx")).toBe("foo.bar");
    expect(subjectOf("tests/test_foo.py")).toBe("foo");
    expect(subjectOf("pkg/foo_test.go")).toBe("foo");
    expect(subjectOf("src/test/java/FooTest.java")).toBe("Foo");
    expect(subjectOf("src/foo.ts")).toBeUndefined();
  });

  const repo = [
    "packages/core/src/stack.ts",
    "packages/core/test/stack.test.ts",
    "packages/web/test/stack.test.ts",
    "src/ui/__tests__/button.test.tsx",
    "src/ui/__tests__/menu.test.tsx",
    "src/ui/button.tsx",
    "app/models/user.py",
    "tests/test_user.py",
    "pkg/api/handler.go",
    "pkg/api/handler_test.go",
    "pkg/api/routes_test.go",
    "pkg/other/handler_test.go",
    "src/index.ts",
    "src/a/index.test.ts",
    "src/b/index.test.ts",
  ];

  it("finds tests in the same directory, __tests__, mirrored trees and Go packages", () => {
    const pick = (f: string) => [...selectByPath([f], repo)];
    expect(pick("packages/core/src/stack.ts")).toEqual([["packages/core/test/stack.test.ts", "named after packages/core/src/stack.ts"]]);
    expect(pick("src/ui/button.tsx")).toEqual([
      ["src/ui/__tests__/button.test.tsx", "named after src/ui/button.tsx"],
      ["src/ui/__tests__/menu.test.tsx", "in the __tests__ of src/ui"],
    ]);
    expect(pick("app/models/user.py")).toEqual([["tests/test_user.py", "the only test named after app/models/user.py"]]);
    expect(pick("pkg/api/handler.go")).toEqual([
      ["pkg/api/handler_test.go", "named after pkg/api/handler.go"],
      ["pkg/api/routes_test.go", "in the Go package of pkg/api/handler.go"],
    ]);
  });

  it("does not guess between several same-named tests elsewhere", () => {
    expect([...selectByPath(["src/index.ts"], repo)]).toEqual([]);
  });
});

describe("files that affect every test", () => {
  it("includes lockfiles, manifests and runner configs", () => {
    expect(globalChanges(["src/a.ts", "pnpm-lock.yaml", "packages/x/package.json", "vitest.config.ts", "tests/conftest.py", "go.mod", "README.md"])).toEqual([
      "pnpm-lock.yaml",
      "packages/x/package.json",
      "vitest.config.ts",
      "tests/conftest.py",
      "go.mod",
    ]);
  });
});

describe("the test runner's own listing", () => {
  it("detects the runner at the repository root", () => {
    expect(detectRunner({ packageJson: '{"devDependencies":{"vitest":"4"}}', hasTestmonData: false })).toBe("vitest");
    expect(detectRunner({ packageJson: '{"dependencies":{"jest":"29"}}', hasTestmonData: true })).toBe("jest");
    expect(detectRunner({ packageJson: "not json", hasTestmonData: true })).toBe("pytest");
    expect(detectRunner({ hasTestmonData: false })).toBeUndefined();
  });

  it("reads each runner's output as paths from the repository root", () => {
    const root = "/workspace/repo";
    expect(parseListing("vitest", 'some warning\n[{"file":"/workspace/repo/src/a.test.ts"},{"file":"/workspace/repo/src/a.test.ts"}]', root)).toEqual(["src/a.test.ts"]);
    expect(parseListing("jest", "/workspace/repo/src/a.test.js\n/workspace/repo/b.spec.ts\n", root)).toEqual(["src/a.test.js", "b.spec.ts"]);
    expect(parseListing("pytest", "tests/test_a.py::test_one\ntests/test_a.py::test_two\ntests/test_b.py::test_x\n\n3 tests collected in 0.01s\n", root)).toEqual([
      "tests/test_a.py",
      "tests/test_b.py",
    ]);
    // Never a path outside the clone.
    expect(parseListing("jest", "/etc/passwd.test.js\n", root)).toEqual([]);
  });
});

describe("choosing tests", () => {
  const source = (over: Partial<SelectionSource> = {}): SelectionSource => ({
    changed: ["src/a.ts", "src/new.test.ts"],
    files: async () => ["src/a.ts", "src/a.test.ts", "src/new.test.ts", "src/b.test.ts"],
    map: async () => undefined,
    runner: async () => undefined,
    native: async () => {
      throw new Error("not used");
    },
    command: async () => {
      throw new Error("not used");
    },
    ...over,
  });

  it("always runs the test files the change touched", async () => {
    const s = await chooseTests({ select: "auto", maxFiles: 200 }, source());
    expect(s).toEqual({
      kind: "selected",
      by: "paths",
      tests: [
        { path: "src/a.test.ts", why: "named after src/a.ts" },
        { path: "src/new.test.ts", why: "changed in this run" },
      ],
    });
  });

  it("drops listed files that do not exist in the clone", async () => {
    const s = await chooseTests({ select: "auto", maxFiles: 200 }, source({ runner: async () => "jest", native: async () => ["src/b.test.ts", "gone.test.ts"] }));
    expect(s.kind === "selected" && s.tests.map((t) => t.path)).toEqual(["src/b.test.ts", "src/new.test.ts"]);
  });

  it("falls back to the full run when a selector fails, and never throws", async () => {
    const s = await chooseTests(
      { select: "command", maxFiles: 200 },
      source({
        command: async () => {
          throw new Error("exit 127\nsh: affected: not found");
        },
      }),
    );
    expect(s).toEqual({ kind: "full", by: "command", reason: "the selector command failed: exit 127\nsh: affected: not found" });
  });

  it("ignores a coverage map it can't read", async () => {
    const s = await chooseTests({ select: "auto", maxFiles: 200 }, source({ map: async () => Promise.reject(new Error("db down")) }));
    expect(s.kind === "selected" && s.by).toBe("paths");
  });
});

describe("the test command", () => {
  it("fills in quoted files and their directories", () => {
    expect(testCommand("pnpm vitest run {files}", ["src/a b.test.ts", "c.test.ts"])).toBe("pnpm vitest run 'src/a b.test.ts' 'c.test.ts'");
    expect(testCommand("go test {dirs}", ["pkg/api/a_test.go", "pkg/api/b_test.go", "main_test.go"])).toBe("go test './pkg/api' '.'");
    expect(testCommand("pytest -q", ["tests/test_a.py"])).toBe("pytest -q 'tests/test_a.py'");
  });
});
