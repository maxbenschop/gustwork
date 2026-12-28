import { z } from "zod";
import { sh } from "./snapshot";
import { isTestPath } from "./test-guard";

/**
 * Test selection: before a push, run only the tests the change can affect, so
 * the agent hears about a broken test in seconds instead of after a CI round.
 * Selection only decides what runs in the sandbox. CI still runs everything.
 *
 * Selectors, in the order `select: auto` tries them:
 * 1. A coverage map (which files each test touched), built on the base branch
 *    by the `map-tests` blueprint or uploaded from the team's CI.
 * 2. The test runner's own graph: `vitest --changed`, `jest --findRelatedTests`,
 *    `pytest --testmon`.
 * 3. Paths: `foo.ts` → `foo.test.ts`, `test_foo.py`, `foo_test.go`, plus a
 *    changed directory's `__tests__`.
 * When none of these can answer (or one fails), the team's `full` command runs,
 * or nothing does, and the run says which and why.
 */

/** Where the `map-tests` blueprint expects `tests.map` to write the coverage map. */
export const TEST_MAP_FILE = ".gustwork/test-map.json";
export const DEFAULT_MAX_TEST_FILES = 200;
export const DEFAULT_TESTS_TIMEOUT_SECONDS = 900;
export const DEFAULT_MAP_TIMEOUT_SECONDS = 3600;
/** `tests.finished` reason when selection worked and found no test the change affects. */
export const NO_AFFECTED_TESTS = "No test depends on the changed files";

/** At most this many selected tests (and why) are kept on the run's event. */
export const MAX_REPORTED_TESTS = 500;

export const testsSchema = z
  .strictObject({
    /** auto: coverage map, then the runner's graph, then paths. command: `selector` picks. off: never run tests here. */
    select: z.enum(["auto", "command", "off"]).default("auto"),
    /** Runs the selected tests. `{files}` is replaced by the selected test files, `{dirs}` by their directories (`./pkg`). */
    run: z.string().min(1),
    /** Runs every test, when selection can't answer or picks more than `maxFiles`. Without it, no tests run then. */
    full: z.string().min(1).optional(),
    /** With `select: command`: prints the test files to run, one per line. Gets the same environment as checks. */
    selector: z.string().min(1).optional(),
    maxFiles: z.number().int().positive().max(10_000).default(DEFAULT_MAX_TEST_FILES),
    timeoutSeconds: z.number().positive().max(3600).default(DEFAULT_TESTS_TIMEOUT_SECONDS),
    /** For the `map-tests` blueprint: writes a coverage map to `$GUSTWORK_TEST_MAP_PATH`. */
    map: z.string().min(1).optional(),
    mapTimeoutSeconds: z.number().positive().max(6 * 3600).default(DEFAULT_MAP_TIMEOUT_SECONDS),
  })
  .refine((t) => t.select !== "command" || t.selector, { message: "select: command needs a selector command", path: ["selector"] });

export type TestsConfig = z.infer<typeof testsSchema>;

// ── Coverage maps ─────────────────────────────────────────────────────────

/**
 * Which repository files each test file touched, at one commit. Stored compactly: every
 * path once in `files`, and each test as indexes into it.
 */
export interface TestMap {
  version: 1;
  files: string[];
  tests: Record<string, number[]>;
}

export const MAX_MAP_TESTS = 200_000;
export const MAX_MAP_FILES = 1_000_000;

const mapPath = z
  .string()
  .min(1)
  .max(1024)
  .transform((p) => p.replace(/\\/g, "/").replace(/^\.\//, ""))
  .refine((p) => !p.startsWith("/") && !p.split("/").includes(".."), { message: "paths must be relative to the repository root" });

/** `{ version: 1, tests: { "a.test.ts": ["a.ts", "b.ts"] } }`, the format teams write. */
const plainMap = z.strictObject({ version: z.literal(1), tests: z.record(mapPath, z.array(mapPath)) });
/** The stored format, so a map read back from Gustwork can be uploaded again. */
const compactMap = z.strictObject({ version: z.literal(1), files: z.array(mapPath), tests: z.record(mapPath, z.array(z.number().int().nonnegative())) });

/** Validates a coverage map in either format and returns it compact. Throws an Error with a readable reason. */
export function parseTestMap(input: unknown): TestMap {
  try {
    return readTestMap(typeof input === "string" ? JSON.parse(input) : input);
  } catch (err) {
    if (err instanceof z.ZodError) throw new Error(z.prettifyError(err));
    if (err instanceof SyntaxError) throw new Error(`not JSON: ${err.message}`);
    throw err;
  }
}

function readTestMap(raw: unknown): TestMap {
  const isCompact = raw && typeof raw === "object" && "files" in raw;
  let files: string[];
  let tests: Record<string, number[]>;
  if (isCompact) {
    const m = compactMap.parse(raw);
    for (const ids of Object.values(m.tests)) {
      if (ids.some((i) => i >= m.files.length)) throw new Error("a test lists a file index past the end of files");
    }
    files = m.files;
    tests = m.tests;
  } else {
    const m = plainMap.parse(raw);
    const index = new Map<string, number>();
    files = [];
    tests = {};
    for (const [test, covered] of Object.entries(m.tests)) {
      tests[test] = [...new Set(covered)].map((f) => {
        let i = index.get(f);
        if (i === undefined) index.set(f, (i = files.push(f) - 1));
        return i;
      });
    }
  }
  const count = Object.keys(tests).length;
  if (count === 0) throw new Error("the map lists no tests");
  if (count > MAX_MAP_TESTS) throw new Error(`the map lists ${count} tests; at most ${MAX_MAP_TESTS} are kept`);
  if (files.length > MAX_MAP_FILES) throw new Error(`the map lists ${files.length} files; at most ${MAX_MAP_FILES} are kept`);
  return { version: 1, files, tests };
}

/**
 * Tests whose covered files include a changed file. A changed file no test covered
 * is `unmapped`: it is new since the map, or no test reaches it, so the caller matches it by path.
 */
export function selectByMap(map: TestMap, changed: string[]): { selected: Map<string, string>; unmapped: string[] } {
  const changedSet = new Set(changed);
  const hit = new Set<string>();
  const selected = new Map<string, string>();
  for (const [test, ids] of Object.entries(map.tests)) {
    const touched = ids.map((i) => map.files[i]!).filter((f) => changedSet.has(f));
    if (!touched.length) continue;
    touched.forEach((f) => hit.add(f));
    selected.set(test, `covers ${describeFiles(touched)}`);
  }
  // A changed test file always runs, and needs no coverage to explain it.
  const unmapped = changed.filter((f) => !hit.has(f) && !isTestPath(f));
  return { selected, unmapped };
}

const describeFiles = (files: string[]) => (files.length <= 2 ? files.join(", ") : `${files.slice(0, 2).join(", ")} and ${files.length - 2} more`);

// ── Files that can change every test ────────────────────────────────────

/** Changing one of these can change the result of any test: selection gives way to the full run. */
const GLOBAL = [
  /(^|\/)package\.json$/,
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|poetry\.lock|uv\.lock|Pipfile\.lock|go\.sum|Gemfile\.lock|Cargo\.lock)$/,
  /(^|\/)pnpm-workspace\.yaml$/,
  /(^|\/)tsconfig[^/]*\.json$/,
  /(^|\/)(vitest|vite|jest|babel)\.(config|workspace)\.[cm]?[jt]s$/,
  /(^|\/)vitest\.(workspace|projects)\.[cm]?[jt]s$/,
  /(^|\/)(jest\.config\.json|\.babelrc|babel\.config\.json)$/,
  /(^|\/)(pytest\.ini|tox\.ini|setup\.cfg|setup\.py|pyproject\.toml|conftest\.py|requirements[^/]*\.txt)$/,
  /(^|\/)(go\.mod|Cargo\.toml|Gemfile)$/,
  /^\.gustwork\/config\.yml$/,
];

/** The changed files that can affect every test, such as a lockfile or a test runner's config. */
export const globalChanges = (changed: string[]) => changed.filter((f) => GLOBAL.some((p) => p.test(f)));

// ── Matching by path ─────────────────────────────────────────────────────

/** Directory names that hold source or tests but say nothing about what they are for. */
const ROOT_SEGMENTS = new Set(["src", "lib", "app", "source", "test", "tests", "__tests__", "spec", "specs", "e2e", "testing"]);

const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const nameOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const normalDir = (p: string) =>
  dirOf(p)
    .split("/")
    .filter((s) => s && !ROOT_SEGMENTS.has(s))
    .join("/");

/** The name a source file has without its extension: `foo` for `foo.ts`, `foo.tsx`, `foo.py`. */
const stemOf = (p: string) => nameOf(p).replace(/\.[^.]+$/, "");

/** The source file name a test is named after: `foo` for `foo.test.ts`, `test_foo.py`, `foo_test.go`, `FooTest.java`. */
export function subjectOf(testPath: string): string | undefined {
  const name = nameOf(testPath);
  const m =
    /^(.+?)\.(?:test|spec|e2e)\.[cm]?[jt]sx?$/i.exec(name) ??
    /^test_(.+)\.py$/i.exec(name) ??
    /^(.+)_(?:test|spec)\.(?:py|go|rb|exs?)$/i.exec(name) ??
    /^(.+?)(?:Test|Tests|IT)\.(?:java|kt|cs|scala)$/.exec(name);
  return m?.[1];
}

/**
 * Tests found from the changed files' paths alone, each with why it was picked:
 * - a test named after a changed file, in the same directory, its `__tests__`, or a mirrored tree
 *   (`src/a/foo.ts` ↔ `test/a/foo.test.ts`); or the only test with that name anywhere;
 * - every test under a changed file's directory's `__tests__`;
 * - every `_test.go` file in a changed Go file's package.
 */
export function selectByPath(changed: string[], allFiles: string[]): Map<string, string> {
  const tests = allFiles.filter(isTestPath);
  const bySubject = new Map<string, string[]>();
  for (const t of tests) {
    const s = subjectOf(t)?.toLowerCase();
    if (s) bySubject.set(s, [...(bySubject.get(s) ?? []), t]);
  }
  const selected = new Map<string, string>();
  const add = (t: string, why: string) => !selected.has(t) && selected.set(t, why);
  for (const f of changed) {
    if (isTestPath(f)) continue;
    const dir = dirOf(f);
    const candidates = bySubject.get(stemOf(f).toLowerCase()) ?? [];
    const near = candidates.filter((t) => {
      const td = dirOf(t);
      return td === dir || td === `${dir ? `${dir}/` : ""}__tests__` || normalDir(t) === normalDir(f);
    });
    if (near.length) near.forEach((t) => add(t, `named after ${f}`));
    else if (candidates.length === 1) add(candidates[0]!, `the only test named after ${f}`);
    const underTests = `${dir ? `${dir}/` : ""}__tests__/`;
    for (const t of tests) if (t.startsWith(underTests)) add(t, `in the __tests__ of ${dir || "the repository root"}`);
    if (f.endsWith(".go")) for (const t of tests) if (t.endsWith("_test.go") && dirOf(t) === dir) add(t, `in the Go package of ${f}`);
  }
  return selected;
}

// ── The test runner's own graph ──────────────────────────────────────────

export type NativeRunner = "vitest" | "jest" | "pytest";

/**
 * Which runner at the repository root knows its own dependency graph. Only the root counts:
 * the listing command runs there. Repos whose runner lives elsewhere use `select: command`.
 */
export function detectRunner(o: { packageJson?: string; hasTestmonData: boolean }): NativeRunner | undefined {
  if (o.packageJson) {
    try {
      const pkg = JSON.parse(o.packageJson) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      if (deps.vitest) return "vitest";
      if (deps.jest) return "jest";
    } catch {
      // Not JSON: no Node runner to ask.
    }
  }
  return o.hasTestmonData ? "pytest" : undefined;
}

/** The command that lists the affected test files, without running them. */
export function listCommand(runner: NativeRunner, o: { base: string; changed: string[] }): string {
  switch (runner) {
    case "vitest":
      return `npx --no-install vitest list --filesOnly --json --changed ${sh(o.base)}`;
    case "jest":
      return `npx --no-install jest --listTests --findRelatedTests ${o.changed.map(sh).join(" ")}`;
    case "pytest":
      return "python -m pytest --testmon --collect-only -q";
  }
}

/** The test files in a listing command's output, relative to `root` (the clone). */
export function parseListing(runner: NativeRunner, stdout: string, root: string): string[] {
  const rel = (p: string) => {
    const clean = p.trim();
    const prefix = root.endsWith("/") ? root : `${root}/`;
    return clean.startsWith(prefix) ? clean.slice(prefix.length) : clean.replace(/^\.\//, "");
  };
  let files: string[];
  if (runner === "vitest") {
    const start = stdout.indexOf("[");
    if (start < 0) throw new Error("vitest printed no list");
    const rows = JSON.parse(stdout.slice(start)) as { file?: string }[];
    files = rows.map((r) => r.file ?? "").filter(Boolean);
  } else if (runner === "jest") {
    files = stdout.split("\n").filter((l) => l.trim().startsWith("/") || /\.[cm]?[jt]sx?$/.test(l.trim()));
  } else {
    // "tests/test_a.py::test_one", one per line, then a summary line.
    files = stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.includes("::"))
      .map((l) => l.slice(0, l.indexOf("::")));
  }
  return [...new Set(files.map(rel).filter((f) => f && !f.startsWith("/") && !f.startsWith("..")))];
}

// ── Choosing ──────────────────────────────────────────────────────────────

export type SelectorName = "coverage map" | NativeRunner | "paths" | "command";

export interface SelectedTest {
  path: string;
  why: string;
}

export type Selection =
  | { kind: "selected"; by: SelectorName; tests: SelectedTest[]; note?: string }
  /** Selection can't answer: run `full` when the repo has one. */
  | { kind: "full"; reason: string; by?: SelectorName };

/** What `chooseTests` may ask about the clone. The engine implements it with commands in the sandbox. */
export interface SelectionSource {
  changed: string[];
  /** Tracked and untracked files. */
  files(): Promise<string[]>;
  /** The newest coverage map at or before the merge base, if any. */
  map(): Promise<{ commit: string; behind: number; map: TestMap } | undefined>;
  runner(): Promise<NativeRunner | undefined>;
  /** Runs a runner's listing; throws with the reason when it fails. */
  native(runner: NativeRunner): Promise<string[]>;
  /** Runs `tests.selector`; throws with the reason when it fails. */
  command(): Promise<string[]>;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).trim().split("\n").slice(0, 6).join("\n");

/**
 * Picks the tests to run for a change. Every answer says why: either each test's
 * reason, or why the full suite (or nothing) runs instead. Never throws for a
 * selector's failure: that is a reason to fall back.
 */
export async function chooseTests(cfg: Pick<TestsConfig, "select" | "maxFiles">, src: SelectionSource): Promise<Selection> {
  const { changed } = src;
  const global = globalChanges(changed);
  if (global.length) return { kind: "full", reason: `${describeFiles(global)} changed, which can affect every test` };
  const files = new Set(await src.files());
  const changedTests = changed.filter((f) => isTestPath(f) && files.has(f));

  let picked: Selection;
  if (cfg.select === "command") {
    try {
      const listed = await src.command();
      picked = { kind: "selected", by: "command", tests: listed.map((path) => ({ path, why: "listed by the selector command" })) };
    } catch (err) {
      return { kind: "full", by: "command", reason: `the selector command failed: ${errorText(err)}` };
    }
  } else {
    picked = await auto(src, files, changed);
    if (picked.kind === "full") return picked;
  }

  // Changed test files run whatever the selector said: they are what the agent just wrote.
  const tests = new Map(picked.tests.filter((t) => files.has(t.path)).map((t) => [t.path, t.why]));
  for (const t of changedTests) if (!tests.has(t)) tests.set(t, "changed in this run");
  if (tests.size > cfg.maxFiles) return { kind: "full", by: picked.by, reason: `${tests.size} test files were selected, more than maxFiles (${cfg.maxFiles})` };
  return { ...picked, tests: [...tests].map(([path, why]) => ({ path, why })).sort((a, b) => a.path.localeCompare(b.path)) };
}

async function auto(src: SelectionSource, files: Set<string>, changed: string[]): Promise<Selection> {
  const found = await src.map().catch(() => undefined);
  if (found) {
    const { selected, unmapped } = selectByMap(found.map, changed);
    const byPath = unmapped.length ? selectByPath(unmapped, [...files]) : new Map<string, string>();
    for (const [t, why] of byPath) if (!selected.has(t)) selected.set(t, `${why} (not in the coverage map)`);
    const age = found.behind ? `, ${found.behind} ${found.behind === 1 ? "commit" : "commits"} behind the base` : "";
    return {
      kind: "selected",
      by: "coverage map",
      tests: [...selected].map(([path, why]) => ({ path, why })),
      note: `coverage map from ${found.commit.slice(0, 7)}${age}`,
    };
  }
  const runner = await src.runner();
  if (runner) {
    try {
      const listed = await src.native(runner);
      return { kind: "selected", by: runner, tests: listed.map((path) => ({ path, why: `depends on a changed file (${runner})` })) };
    } catch (err) {
      return { kind: "full", by: runner, reason: `${runner} could not list the affected tests: ${errorText(err)}` };
    }
  }
  return { kind: "selected", by: "paths", tests: [...selectByPath(changed, [...files])].map(([path, why]) => ({ path, why })) };
}

/** The `run` command for these test files: `{files}` and `{dirs}` filled in, shell-quoted. Files are appended when neither appears. */
export function testCommand(run: string, files: string[]): string {
  const quoted = files.map(sh).join(" ");
  const dirs = [...new Set(files.map((f) => `./${dirOf(f)}`.replace(/\/$/, "")))].map(sh).join(" ");
  if (!run.includes("{files}") && !run.includes("{dirs}")) return `${run} ${quoted}`;
  return run.replaceAll("{files}", quoted).replaceAll("{dirs}", dirs);
}
