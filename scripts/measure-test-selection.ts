/**
 * Measures test selection on this repository (docs/test-selection.md, "Measurements").
 *
 * For each recent commit on the base branch, takes the files it changed and times, against the
 * current tree: the full suite, the tests vitest relates to those files (`vitest related`, what
 * `select: auto` asks vitest for), and the tests matched by path alone. Prints a JSON summary.
 *
 *   packages/db/node_modules/.bin/tsx scripts/measure-test-selection.ts [--commits 30] [--base origin/main]
 *
 * It replays old diffs on today's code: a file that no longer exists is left out of the diff.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { globalChanges, selectByPath } from "../packages/core/src/test-select";
import { isTestPath } from "../packages/core/src/test-guard";

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : fallback;
};
const COMMITS = Number(arg("commits", "30"));
const BASE = arg("base", "origin/main");
const root = process.cwd();
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

/** Workspace packages whose `test` script runs vitest. */
const packages = ["packages", "apps"]
  .flatMap((d) => readdirSync(join(root, d)).map((p) => `${d}/${p}`))
  .filter((p) => {
    const f = join(root, p, "package.json");
    return existsSync(f) && /vitest/.test(JSON.parse(readFileSync(f, "utf8")).scripts?.test ?? "");
  });
const packageOf = (file: string) => packages.find((p) => file.startsWith(`${p}/`));

/** Runs vitest in one package; returns wall time and how many test files ran. */
function vitest(pkg: string, args: string[]) {
  const started = performance.now();
  const r = spawnSync("npx", ["vitest", ...args, "--passWithNoTests", "--reporter=dot"], { cwd: join(root, pkg), encoding: "utf8", env: { ...process.env, CI: "1" } });
  const ms = performance.now() - started;
  const out = `${r.stdout}\n${r.stderr}`;
  // "Test Files  3 passed | 1 skipped (4)": the total is in parentheses.
  const files = Number(/Test Files\s+[^\n]*\((\d+)\)/.exec(out)?.[1] ?? 0);
  return { ms, files, ok: r.status === 0 };
}

const tracked = git("ls-files").split("\n").filter(Boolean);
const trackedSet = new Set(tracked);
const totalTests = tracked.filter((f) => packageOf(f) && isTestPath(f)).length;

console.error(`Full suite: ${packages.length} packages, ${totalTests} test files`);
const full = packages.map((p) => ({ pkg: p, ...vitest(p, ["run"]) }));
const fullMs = full.reduce((s, r) => s + r.ms, 0);
const fullFiles = full.reduce((s, r) => s + r.files, 0);
console.error(`  ${Math.round(fullMs)} ms, ${fullFiles} files`);

type Row = { commit: string; changed: number; global: string[]; related: { files: number; ms: number }; paths: { files: number; ms: number } };
const rows: Row[] = [];
const commits = git("log", "--no-merges", "--format=%H", `-n${COMMITS}`, BASE).split("\n").filter(Boolean);
for (const c of commits) {
  const changed = git("diff-tree", "--no-commit-id", "--name-only", "-r", "--diff-filter=d", `${c}^`, c)
    .split("\n")
    .filter((f) => f && trackedSet.has(f));
  const global = globalChanges(changed);
  const code = changed.filter((f) => packageOf(f));
  // vitest related, per package, with the package's changed files.
  const related = { files: 0, ms: 0 };
  const paths = { files: 0, ms: 0 };
  const byPkg = new Map<string, string[]>();
  for (const f of code) byPkg.set(packageOf(f)!, [...(byPkg.get(packageOf(f)!) ?? []), f]);
  for (const [pkg, files] of byPkg) {
    const rel = files.map((f) => f.slice(pkg.length + 1));
    const r = vitest(pkg, ["related", "--run", ...rel]);
    related.files += r.files;
    related.ms += r.ms;
  }
  // Paths: the selector's own matches plus changed tests, run per package.
  const picked = new Set([...selectByPath(code, tracked).keys(), ...code.filter(isTestPath)]);
  const pickedByPkg = new Map<string, string[]>();
  for (const t of picked) {
    const pkg = packageOf(t);
    if (pkg) pickedByPkg.set(pkg, [...(pickedByPkg.get(pkg) ?? []), t.slice(pkg.length + 1)]);
  }
  for (const [pkg, files] of pickedByPkg) {
    const r = vitest(pkg, ["run", ...files]);
    paths.files += r.files;
    paths.ms += r.ms;
  }
  rows.push({ commit: c.slice(0, 7), changed: changed.length, global, related, paths });
  console.error(`${c.slice(0, 7)}  ${String(changed.length).padStart(3)} changed  related ${related.files} files ${Math.round(related.ms)} ms  paths ${paths.files} files ${Math.round(paths.ms)} ms${global.length ? `  (global: ${global.join(", ")})` : ""}`);
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const p90 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * 0.9))]!;
// What `select: auto` does: a global change (lockfile, package.json, config) runs the full suite.
const auto = rows.map((r) => (r.global.length ? { files: fullFiles, ms: fullMs } : r.related));
const summary = {
  commits: rows.length,
  totalTestFiles: totalTests,
  full: { files: fullFiles, ms: Math.round(fullMs) },
  auto: {
    fullRuns: rows.filter((r) => r.global.length).length,
    medianFiles: median(auto.map((r) => r.files)),
    medianMs: Math.round(median(auto.map((r) => r.ms))),
    p90Ms: Math.round(p90(auto.map((r) => r.ms))),
    meanShareOfFiles: Number((auto.reduce((s, r) => s + r.files, 0) / auto.length / fullFiles).toFixed(3)),
  },
  relatedOnly: { medianFiles: median(rows.map((r) => r.related.files)), medianMs: Math.round(median(rows.map((r) => r.related.ms))) },
  paths: { medianFiles: median(rows.map((r) => r.paths.files)), medianMs: Math.round(median(rows.map((r) => r.paths.ms))) },
  rows,
};
console.log(JSON.stringify(summary, null, 2));
