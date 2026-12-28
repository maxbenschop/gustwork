import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { paths } from "../src/env";

/**
 * Gustwork stages with `git add -A` after running the fixture's checks and tests in the sandbox.
 * Anything those leave behind lands in the agent's pull request, and a file under py/tally fails
 * the changelog job for a change that never touched Python.
 */
let dir: string;
const run = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const git = (...args: string[]) => run("git", "-c", "user.name=t", "-c", "user.email=t@gustwork.test", ...args);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "gustwork-e2e-fixture-test-"));
  cpSync(paths.fixture, dir, { recursive: true });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("has no compiled Python in what gets published", () => {
  expect(git("ls-files").split("\n").filter((f) => /__pycache__|\.pyc$/.test(f))).toEqual([]);
});

it("leaves the working tree clean after the sandbox check and the Python tests", () => {
  const check = /run: ([^,\s]+)/.exec(run("cat", ".gustwork/config.yml"))![1]!;
  run(check);
  run("./scripts/test.sh", "py/tests/test_report.py");
  expect(git("status", "--porcelain", "--ignored")).toBe("");
});

it("passes the changelog job for a change that doesn't touch py/tally, even if Python is imported the usual way", () => {
  git("checkout", "-q", "-b", "gustwork/change");
  writeFileSync(join(dir, "src/extra.ts"), "export const extra = 1;\n");
  // An agent running python3 by hand writes __pycache__; the .gitignore keeps it out of the commit.
  execFileSync("python3", ["-c", "import tally.report"], { cwd: join(dir, "py"), env: { ...process.env, PYTHONDONTWRITEBYTECODE: "" } });
  git("add", "-A", "--", ".");
  git("commit", "-q", "-m", "change");
  expect(git("diff", "--name-only", "main", "HEAD")).toBe("src/extra.ts");
  expect(run("./scripts/check-changelog.sh", "main")).toContain("nothing to check");
});
