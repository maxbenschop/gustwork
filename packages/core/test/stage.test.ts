import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STAGE_CHANGES_CMD, stageChangesCmd } from "../src/index";

// Runs the exact command commitAndPush uses in a real git repo.
describe("STAGE_CHANGES_CMD", () => {
  let dir: string;
  const sh = (cmd: string) => execFileSync("sh", ["-c", cmd], { cwd: dir, encoding: "utf8" });
  const staged = () => sh("git diff --cached --name-status").trim().split("\n").filter(Boolean).sort();
  const write = (path: string, body = "x\n") => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), body);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gustwork-stage-"));
    sh("git init -q && git config user.email t@t && git config user.name t");
    write("README.md");
    sh("git add -A && git commit -q -m init");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("commits a new .gustwork/config.yml and leaves scratch files out", () => {
    write(".gustwork/config.yml", "checks:\n  - pnpm lint\n");
    write(".gustwork/plan.md");
    write(".gustwork/notes.md");
    write(".gustwork/question.md");
    write("AGENTS.md");
    sh(STAGE_CHANGES_CMD);
    expect(staged()).toEqual(["A\t.gustwork/config.yml", "A\tAGENTS.md"]);
  });

  it("commits config even when the repo gitignores .gustwork/", () => {
    write(".gitignore", ".gustwork/\n");
    sh("git add -A && git commit -q -m ignore");
    write(".gustwork/config.yml");
    write(".gustwork/plan.md");
    sh(STAGE_CHANGES_CMD);
    expect(staged()).toEqual(["A\t.gustwork/config.yml"]);
  });

  it("stages edits to and deletion of committed config files", () => {
    write(".gustwork/lint.sh");
    write(".gustwork/config.yml");
    sh("git add -A && git commit -q -m config");
    write(".gustwork/lint.sh", "changed\n");
    rmSync(join(dir, ".gustwork/config.yml"));
    sh(STAGE_CHANGES_CMD);
    expect(staged()).toEqual(["D\t.gustwork/config.yml", "M\t.gustwork/lint.sh"]);
  });

  it("succeeds with nothing under .gustwork", () => {
    write("src/a.ts");
    sh(STAGE_CHANGES_CMD);
    expect(staged()).toEqual(["A\tsrc/a.ts"]);
  });

  // gustwork#206: a workspace with directories has a sparse checkout.
  it("in a sparse checkout, stages what the agent did outside the workspace's directories instead of failing", () => {
    write("services/payments/a.rb");
    write("services/search/b.rb");
    sh("git add -A && git commit -q -m services && git sparse-checkout set --cone services/payments .gustwork");
    write("services/payments/a.rb", "changed\n");
    write("services/search/new.rb");
    write(".gustwork/plan.md");
    // The plain command is what git refuses here.
    expect(() => execFileSync("sh", ["-c", STAGE_CHANGES_CMD], { cwd: dir, stdio: "ignore" })).toThrow();
    sh(stageChangesCmd(true));
    expect(staged()).toEqual(["A\tservices/search/new.rb", "M\tservices/payments/a.rb"]);
  });
});
