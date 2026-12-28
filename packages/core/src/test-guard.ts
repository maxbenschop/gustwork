/**
 * Detects changes that make a test suite pass by testing less: deleted test
 * files, removed test cases or assertions, added skips or retries, and raised
 * timeouts. It is a heuristic: an assertion swapped for a weaker one
 * (`toBe(3)` → `toBeTruthy()`) keeps the counts equal and is left to the
 * tests reviewer.
 * Blueprints with `protectTests: true` run this before every push, so a
 * "fix" that weakens the tests never leaves the sandbox.
 */

export interface TestGuardFinding {
  rule: "test-file-deleted" | "tests-removed" | "assertions-removed" | "test-skipped" | "test-retried" | "timeout-raised";
  file?: string;
  /** 1-based line in the new file, for added lines. */
  line?: number;
  detail: string;
}

/** Paths that hold tests in the ecosystems Gustwork's sandboxes ship with. */
const TEST_PATH = [
  /(^|\/)(__tests__|tests?|spec|specs|e2e)\//i,
  /\.(test|spec|e2e)\.[cm]?[jt]sx?$/i,
  /(^|\/)test_[^/]*\.py$/i,
  /_test\.(py|go|rb|exs?)$/i,
  /_spec\.rb$/i,
  /(Test|Tests|IT)\.(java|kt|cs|scala)$/,
];

export const isTestPath = (path: string) => TEST_PATH.some((p) => p.test(path));

/** A line that declares one test case. */
const TEST_DECL = [
  /^\s*(?:it|test|specify)\s*\(/,
  /^\s*(?:async\s+)?def\s+test_?\w*\s*\(/,
  /^\s*func\s+Test\w*\s*\(/,
  /^\s*@(?:Test|ParameterizedTest|RepeatedTest)\b/,
  /^\s*#\[(?:tokio::)?test\]/,
  /^\s*\[(?:Fact|Theory|Test|TestMethod)\]/,
];

/** A line that checks something. */
const ASSERTION = [/\bexpect\s*\(/, /\bassert\w*\s*[(!]?/, /\.should\b/, /\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail)\s*\(/, /\b(?:require|assert)\.\w+\s*\(/];

/** Added lines that turn a test off. */
const SKIP = [
  /\b(?:it|test|describe|context|suite)\.(?:skip|todo|fixme)\b/,
  /\b(?:it|test|describe)\.skipIf\b/,
  /(?:^|[^\w.])x(?:it|test|describe|context)\s*\(/,
  /(?:^|[^\w.])(?:it|test|describe)\.only\s*\(/,
  /@pytest\.mark\.(?:skip|skipif|xfail)\b/,
  /@unittest\.(?:skip|skipIf|skipUnless|expectedFailure)\b/,
  /\bpytest\.skip\s*\(/,
  /\bt\.Skip(?:f|Now)?\s*\(/,
  /@(?:Ignore|Disabled)\b/,
  /#\[ignore\b/,
  /\bskip\s*:\s*true\b/,
  /\bpending\s*\(/,
];

/** Added lines that retry a test until it passes, which hides flakiness instead of fixing it. */
const RETRY = [
  /\bretryTimes\s*\(/,
  /\.retries\s*\(/,
  /\bretry\s*:\s*[1-9]/,
  /\bretries\s*:\s*[1-9]/,
  /@pytest\.mark\.flaky\b/,
  /@flaky\b/,
  /--reruns\b/,
  /@(?:RetryingTest|Flaky)\b/,
];

/**
 * Timeouts, with the number in the first group, by kind:
 * - `runner`: a test runner's setting (`testTimeout: 5000`, `"testTimeout": 5000` in package.json,
 *   `jest.setTimeout(5000)`, `@pytest.mark.timeout(5)`). Adding one raises the default, so a new one counts.
 * - `arg`: a test's trailing timeout argument (`}, 5000);`, `it("x", fn, 5000);`).
 * - `option`: any other `timeout: n`, `timeout=n` or `.timeout(n)`, such as `waitFor(..., { timeout: 2000 })`.
 *   Waiting for a condition instead of sleeping is the usual fix for a timing flake, so only raising
 *   a value the same file had before counts.
 * `arg` and `option` count only where they replace a smaller one of the same kind in the same file.
 */
type TimeoutKind = "runner" | "arg" | "option";
const TIMEOUTS: readonly (readonly [TimeoutKind, RegExp])[] = [
  ["runner", /\b(?:test|hook)Timeout["']?\s*[:=]\s*([\d_]+)/],
  ["runner", /\b(?:jest|vi)\.setTimeout\s*\(\s*([\d_]+)/],
  ["runner", /@pytest\.mark\.timeout\s*\(\s*(?:timeout\s*=\s*)?([\d_]+)/],
  // A test call ending in a number: `}, 5000);` closing a multi-line test, or a single-line `it("x", fn, 5000);`.
  ["arg", /\}\s*,\s*([\d_]+)\s*\)\s*;?\s*$/],
  ["arg", /^\s*(?:it|test|specify)(?:\.\w+)?\s*\(.*,\s*([\d_]+)\s*\)\s*;?\s*$/],
  ["option", /\.timeout\s*\(\s*([\d_]+)/],
  ["option", /["']?\btimeout["']?\s*[:=]\s*([\d_]+)/],
];
/** Where a test runner's timeouts are set, besides the tests themselves. */
const TEST_CONFIG = /(^|\/)(?:(?:vitest|jest|playwright|cypress|karma|wdio)\.config\.[cm]?[jt]s|\.mocharc\.\w+|pytest\.ini|tox\.ini|setup\.cfg|pyproject\.toml|conftest\.py|package\.json)$/i;

/** The timeout a line sets, and its kind. */
function timeoutOf(line: string): { ms: number; kind: TimeoutKind } | undefined {
  for (const [kind, p] of TIMEOUTS) {
    const m = p.exec(line);
    if (m) return { ms: Number(m[1]!.replace(/_/g, "")), kind };
  }
  return undefined;
}

const matches = (line: string, patterns: readonly RegExp[]) => patterns.some((p) => p.test(line));
const isComment = (line: string) => /^\s*(?:\/\/|#(?!\[)|\*|\/\*)/.test(line);

/**
 * Scans a unified diff against the base branch (`git diff origin/main HEAD`).
 * Counts are net across the whole diff, so moving or renaming a test is fine.
 */
export function scanTestWeakening(diff: string): TestGuardFinding[] {
  const out: TestGuardFinding[] = [];
  let file: string | undefined;
  let oldFile: string | undefined;
  let line = 0;
  let removedTests = 0;
  let addedTests = 0;
  let removedAsserts = 0;
  let addedAsserts = 0;
  const deleted: string[] = [];
  /** Per file and kind of timeout: the largest removed, and the largest added (with where). */
  const timeouts = new Map<string, { file: string; kind: TimeoutKind; removed?: number; added?: { ms: number; line: number } }>();
  const timeoutsOf = (f: string, kind: TimeoutKind) => {
    const key = `${kind}\0${f}`;
    return timeouts.get(key) ?? timeouts.set(key, { file: f, kind }).get(key)!;
  };
  const testFile = () => file !== undefined && isTestPath(file);

  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git ")) {
      file = oldFile = undefined;
      continue;
    }
    if (l.startsWith("--- ")) {
      oldFile = l.slice(4).replace(/^a\//, "");
      continue;
    }
    if (l.startsWith("+++ ")) {
      const target = l.slice(4);
      if (target === "/dev/null") {
        file = oldFile;
        if (oldFile && isTestPath(oldFile)) deleted.push(oldFile);
      } else file = target.replace(/^b\//, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (l.startsWith("+")) {
      const text = l.slice(1);
      if (testFile() && !isComment(text)) {
        if (matches(text, TEST_DECL)) addedTests++;
        if (matches(text, ASSERTION)) addedAsserts++;
        if (matches(text, SKIP)) out.push({ rule: "test-skipped", file, line, detail: "skips or focuses a test" });
      }
      // Retries can live in test config files (vitest.config.ts, pytest.ini) as well as tests.
      if (!isComment(text) && matches(text, RETRY)) out.push({ rule: "test-retried", file, line, detail: "retries a test until it passes" });
      // Timeouts in tests, and in a runner's config file, which sets them for every test.
      const t = file && (testFile() || TEST_CONFIG.test(file)) && !isComment(text) ? timeoutOf(text) : undefined;
      if (t && file) {
        const seen = timeoutsOf(file, t.kind);
        if (!seen.added || t.ms > seen.added.ms) seen.added = { ms: t.ms, line };
      }
      line++;
    } else if (l.startsWith("-")) {
      const text = l.slice(1);
      if (testFile() && !isComment(text)) {
        if (matches(text, TEST_DECL)) removedTests++;
        if (matches(text, ASSERTION)) removedAsserts++;
      }
      const t = file && (testFile() || TEST_CONFIG.test(file)) && !isComment(text) ? timeoutOf(text) : undefined;
      if (t && file) {
        const seen = timeoutsOf(file, t.kind);
        seen.removed = Math.max(seen.removed ?? 0, t.ms);
      }
    } else if (l.startsWith(" ")) line++;
  }

  for (const t of timeouts.values()) {
    if (!t.added) continue;
    // A new runner setting raises the runner's default; anything else counts only when it replaces a smaller value.
    const raised = t.removed !== undefined ? t.added.ms > t.removed : t.kind === "runner";
    if (raised) {
      const from = t.removed !== undefined ? ` from ${t.removed}` : "";
      out.push({ rule: "timeout-raised", file: t.file, line: t.added.line, detail: `raises a timeout${from} to ${t.added.ms}` });
    }
  }
  for (const f of deleted) out.unshift({ rule: "test-file-deleted", file: f, detail: "deletes a test file" });
  if (removedTests > addedTests) {
    out.push({ rule: "tests-removed", detail: `removes ${removedTests - addedTests} test case${removedTests - addedTests === 1 ? "" : "s"}` });
  }
  if (removedAsserts > addedAsserts) {
    out.push({ rule: "assertions-removed", detail: `removes ${removedAsserts - addedAsserts} assertion${removedAsserts - addedAsserts === 1 ? "" : "s"}` });
  }
  return out;
}

/** "- src/a.test.ts:12 skips or focuses a test (test-skipped)" */
export function describeTestFindings(findings: readonly TestGuardFinding[], max = 10): string {
  const lines = findings.slice(0, max).map((f) => {
    const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""} ` : "";
    return `- ${where}${f.detail} (${f.rule})`;
  });
  if (findings.length > max) lines.push(`- …and ${findings.length - max} more`);
  return lines.join("\n");
}
