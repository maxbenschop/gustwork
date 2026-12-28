import { describe, expect, it } from "vitest";
import { describeTestFindings, isTestPath, scanTestWeakening } from "../src/index";

const file = (path: string, lines: string[], opts: { deleted?: boolean } = {}) =>
  [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ ${opts.deleted ? "/dev/null" : `b/${path}`}`, "@@ -1,10 +1,10 @@", ...lines].join("\n");

const rules = (diff: string) => scanTestWeakening(diff).map((f) => f.rule);

describe("isTestPath", () => {
  it.each([
    "src/a.test.ts",
    "src/a.spec.tsx",
    "packages/core/test/engine.ts",
    "src/__tests__/x.js",
    "tests/test_api.py",
    "app/models_test.go",
    "spec/user_spec.rb",
    "src/main/java/FooTest.java",
  ])("%s is a test", (p) => expect(isTestPath(p)).toBe(true));

  it.each(["src/a.ts", "README.md", "src/testing.ts", "contest/app.py"])("%s is not", (p) => expect(isTestPath(p)).toBe(false));
});

describe("scanTestWeakening", () => {
  it("passes a real fix: awaiting a promise and faking the clock", () => {
    const diff = file("src/a.test.ts", [
      ' it("expires", async () => {',
      "-  refresh();",
      "+  vi.useFakeTimers();",
      "+  await refresh();",
      "   expect(cache.size).toBe(0);",
      " });",
    ]);
    expect(scanTestWeakening(diff)).toEqual([]);
  });

  it("allows renaming or moving a test", () => {
    const diff = [
      file("src/a.test.ts", ['-it("old name", () => {', "-  expect(x).toBe(1);", "-});"]),
      file("src/b.test.ts", ['+it("new name", () => {', "+  expect(x).toBe(1);", "+});"]),
    ].join("\n");
    expect(scanTestWeakening(diff)).toEqual([]);
  });

  it("flags a deleted test file", () => {
    const diff = file("src/a.test.ts", ['-it("works", () => {', "-  expect(1).toBe(1);", "-});"], { deleted: true });
    expect(rules(diff)).toEqual(["test-file-deleted", "tests-removed", "assertions-removed"]);
    expect(scanTestWeakening(diff)[0]!.file).toBe("src/a.test.ts");
  });

  it("flags removed test cases and assertions", () => {
    expect(rules(file("tests/test_api.py", ["-def test_retry():", "-    assert call() == 1"]))).toEqual(["tests-removed", "assertions-removed"]);
    expect(rules(file("src/a.test.ts", ["   doThing();", "-  expect(result).toEqual(42);"]))).toEqual(["assertions-removed"]);
    expect(rules(file("pkg/a_test.go", ["-func TestRace(t *testing.T) {", "-\tt.Fatalf(\"bad\")"]))).toEqual(["tests-removed", "assertions-removed"]);
  });

  it.each([
    ['+it.skip("flaky", () => {'],
    ['+xit("flaky", () => {'],
    ['+describe.only("suite", () => {'],
    ['+test.todo("later")'],
    ["+@pytest.mark.skip(reason='flaky')"],
    ["+@pytest.mark.xfail"],
    ["+\tt.Skip(\"flaky\")"],
    ["+@Disabled"],
    ["+#[ignore]"],
  ])("flags an added skip: %s", (line) => {
    const path = line.includes("pytest") ? "tests/test_a.py" : line.includes("t.Skip") ? "a_test.go" : line.includes("Disabled") ? "src/FooTest.java" : "src/a.test.ts";
    const found = scanTestWeakening(file(path, [line]));
    expect(found.map((f) => f.rule)).toContain("test-skipped");
    expect(found.find((f) => f.rule === "test-skipped")!.line).toBe(1);
  });

  it("flags retries, in tests and in test config", () => {
    expect(rules(file("src/a.test.ts", ["+jest.retryTimes(3);"]))).toEqual(["test-retried"]);
    expect(rules(file("vitest.config.ts", ["+  test: { retry: 2 },"]))).toEqual(["test-retried"]);
    expect(rules(file("tests/test_a.py", ["+@pytest.mark.flaky(reruns=3)"]))).toEqual(["test-retried"]);
  });

  it("flags a raised timeout, on a test or in the runner's config", () => {
    expect(rules(file("src/a.test.ts", ["-}, 5000);", "+}, 60_000);"]))).toEqual(["timeout-raised"]);
    expect(rules(file("vitest.config.ts", ["-  test: { testTimeout: 5000 },", "+  test: { testTimeout: 30000 },"]))).toEqual(["timeout-raised"]);
    expect(rules(file("src/a.test.ts", ["+jest.setTimeout(20000);"]))).toEqual(["timeout-raised"]);
    expect(rules(file("tests/test_a.py", ["+@pytest.mark.timeout(60)"]))).toEqual(["timeout-raised"]);
    const [found] = scanTestWeakening(file("src/a.test.ts", ["-}, 5000);", "+}, 60000);"]));
    expect(found).toMatchObject({ file: "src/a.test.ts", line: 1, detail: "raises a timeout from 5000 to 60000" });
  });

  it("flags a raised timeout on a single-line test, and in package.json", () => {
    expect(rules(file("src/a.test.ts", ['-  it("x", async () => {}, 5000);', '+  it("x", async () => {}, 60000);']))).toEqual(["timeout-raised"]);
    expect(rules(file("src/a.test.ts", ['-test("x", run, 5_000);', '+test("x", run, 20_000);']))).toEqual(["timeout-raised"]);
    expect(rules(file("package.json", ['-    "testTimeout": 5000', '+    "testTimeout": 60000']))).toEqual(["timeout-raised"]);
    expect(rules(file("package.json", ['+    "testTimeout": 60000']))).toEqual(["timeout-raised"]);
    // A raised option the file had before still counts.
    expect(rules(file("src/a.test.ts", ["-  await waitFor(check, { timeout: 1000 });", "+  await waitFor(check, { timeout: 10000 });"]))).toEqual(["timeout-raised"]);
  });

  it("lets a fix wait for a condition with a new timeout option", () => {
    // Replacing a fixed sleep with waiting for the condition is the usual fix for a timing flake.
    expect(rules(file("src/a.test.ts", ["-  await sleep(500);", "+  await waitFor(() => expect(x).toBe(1), { timeout: 2000 });"]))).toEqual([]);
    expect(rules(file("src/a.test.ts", ["+  await fetch(url, { timeout: 100 });"]))).toEqual([]);
    expect(rules(file("src/a.spec.ts", ["+  await page.waitForSelector(\"#done\", { timeout: 5000 });"]))).toEqual([]);
  });

  it("lets a timeout stay or go down, and ignores timeouts in source files", () => {
    expect(rules(file("src/a.test.ts", ["-}, 60000);", "+}, 5000);"]))).toEqual([]);
    expect(rules(file("src/a.test.ts", ["-  await wait({ timeout: 100 });", "+  await wait({ timeout: 100, interval: 5 });"]))).toEqual([]);
    // A new test's own trailing timeout is not a raise.
    expect(rules(file("src/a.test.ts", ['+it("y", async () => {', "+  expect(1).toBe(1);", "+}, 5000);"]))).toEqual([]);
    expect(rules(file("src/client.ts", ["-const timeout = 1000;", "+const timeout = 30000;"]))).toEqual([]);
  });

  it("ignores skip words in source files and comments", () => {
    expect(scanTestWeakening(file("src/list.ts", ["+export const skip = (n) => items.slice(n);", "+const x = it.skip;"]))).toEqual([]);
    expect(scanTestWeakening(file("src/a.test.ts", ["+// never use it.skip here", "-// expect(x) used to be checked"]))).toEqual([]);
  });

  it("describes findings without dumping the diff", () => {
    const text = describeTestFindings(scanTestWeakening(file("src/a.test.ts", ['+it.skip("x", () => {})'])));
    expect(text).toBe("- src/a.test.ts:1 skips or focuses a test (test-skipped)");
  });
});
