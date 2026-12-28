import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkBlueprint, checkBlueprintFiles, formatProblems, parseBlueprint, readRepoBlueprints, REPO_BLUEPRINTS_DIR, type BlueprintCheck } from "../src/index";

const problems = (res: BlueprintCheck) => (res.ok ? [] : res.problems.map((p) => `${p.line}:${p.column} ${p.message}`));

describe("checkBlueprint", () => {
  it("reports schema problems on the line they are on", () => {
    const res = checkBlueprint(`name: upgrade
use: implement
steps:
  - { id: sandbox, kind: provision }
  - id: bump
    kind: run
    cmdd: npm install
  - { id: ci, kind: ci_loop, maxRounds: 9 }
  - { id: x, kind: deploy }
`);
    expect(problems(res)).toEqual([
      "5:5 steps[1].cmd: is required",
      '7:5 steps[1].cmdd: unknown option "cmdd"',
      "8:41 steps[2].maxRounds: Too big: expected number to be <=5",
      "9:20 steps[3].kind: must be one of provision, clone, agent, docs, run, checks, push, open_pr, ci_loop, stack, restack, address, test_map, review",
    ]);
  });

  it("says a value has the wrong type, not that it is missing", () => {
    expect(problems(checkBlueprint("name: x\nuse: plan\nsteps:\n  - { id: a, kind: clone, createBranch: maybe }\n"))).toEqual([
      "4:41 steps[0].createBranch: Invalid input: expected boolean, received string",
    ]);
  });

  it("reports YAML syntax errors with their line", () => {
    expect(problems(checkBlueprint("name: x\nuse: plan\nsteps:\n  - { id: a, kind: clone\n"))).toEqual([
      "5:1 Flow map in block collection must be sufficiently indented and end with a }",
    ]);
    expect(problems(checkBlueprint("name: x\nuse: plan\nsteps: [{ id: a, kind: clone }]\n---\nname: y\n"))).toEqual(["4:1 a file holds one blueprint; remove the extra ---"]);
    expect(problems(checkBlueprint(""))).toEqual(["1:1 a blueprint is a YAML mapping with name, use and steps"]);
  });

  it("points at a duplicate step id", () => {
    expect(problems(checkBlueprint("name: x\nuse: plan\nsteps:\n  - { id: a, kind: provision }\n  - { id: a, kind: clone }\n"))).toEqual(['5:11 steps[1].id: duplicate step id "a"']);
  });

  it("keeps reviewer names to plain preset names", () => {
    expect(problems(checkBlueprint('name: x\nuse: review\nsteps:\n  - { id: r, kind: review, reviewers: ["../../secrets"] }\n'))).toEqual([
      "4:40 steps[0].reviewers[0]: reviewer names use lowercase letters, digits and dashes",
    ]);
  });

  it("lets only server blueprints choose the sandbox image", () => {
    const src = "name: x\nuse: implement\nsteps:\n  - id: s\n    kind: provision\n    image: attacker/image\n";
    expect(checkBlueprint(src).ok).toBe(true);
    expect(problems(checkBlueprint(src, { origin: "repo" }))).toEqual([
      "6:12 steps[0].image: blueprints in a repository can't choose the sandbox image; the workspace's environment does",
    ]);
  });

  it("accepts an owning team", () => {
    const res = checkBlueprint("name: x\nuse: plan\nowner: payments\nsteps: [{ id: a, kind: clone }]\n");
    expect(res.ok && res.blueprint.owner).toBe("payments");
  });

  it("formats problems the way editors and CI logs link them", () => {
    expect(() => parseBlueprint("name: x\nuse: nope\nsteps: [{ id: a, kind: clone }]\n")).toThrow(/blueprint:2:6: use: Invalid option/);
    expect(formatProblems("a.yaml", [{ line: 3, column: 1, message: "m" }])).toBe("a.yaml:3:1: m");
  });
});

describe("checkBlueprintFiles", () => {
  it("rejects a second blueprint with the same name", () => {
    const res = checkBlueprintFiles([
      { path: "b.yaml", source: "use: plan\nname: x\nsteps: [{ id: a, kind: clone }]\n" },
      { path: "a.yaml", source: "name: x\nuse: plan\nsteps: [{ id: a, kind: clone }]\n" },
    ]);
    expect(res.map((r) => [r.path, r.blueprint?.name, r.problems])).toEqual([
      ["a.yaml", "x", []],
      ["b.yaml", undefined, [{ line: 2, column: 7, message: 'name: "x" is already used by a.yaml' }]],
    ]);
  });
});

describe("readRepoBlueprints", () => {
  it("reads .gustwork/blueprints at the ref and checks them as repo blueprints", async () => {
    const asked: unknown[] = [];
    const forge = {
      readFiles: async (input: { repo: string; ref: string; dir: string; match: (n: string) => boolean }) => {
        asked.push({ ...input, match: ["a.yaml", "b.yml", "README.md"].filter(input.match) });
        return [
          { path: ".gustwork/blueprints/ok.yaml", content: "name: ok\nuse: plan\nsteps: [{ id: a, kind: clone }]\n" },
          { path: ".gustwork/blueprints/image.yaml", content: "name: img\nuse: plan\nsteps: [{ id: a, kind: provision, image: x }]\n" },
        ];
      },
    };
    const files = await readRepoBlueprints(forge, "acme/api", "main");
    expect(asked).toEqual([{ repo: "acme/api", ref: "main", dir: REPO_BLUEPRINTS_DIR, match: ["a.yaml", "b.yml"] }]);
    expect(files.map((f) => [f.path, f.name ?? null, f.problems.length, f.source.length > 0])).toEqual([
      [".gustwork/blueprints/image.yaml", null, 1, true],
      [".gustwork/blueprints/ok.yaml", "ok", 0, true],
    ]);
  });
});

describe("example blueprints in docs/blueprint-examples", () => {
  const dir = fileURLToPath(new URL("../../../docs/blueprint-examples", import.meta.url));

  it("are the four documented examples, all valid as repo blueprints", async () => {
    const names = (await readdir(dir)).sort();
    expect(names).toEqual(["deprecate-api.yaml", "fix-flaky-test.yaml", "framework-migration.yaml", "upgrade-dependency.yaml"]);
    const files = await Promise.all(names.map(async (n) => ({ path: n, source: await readFile(`${dir}/${n}`, "utf8") })));
    for (const c of checkBlueprintFiles(files, { origin: "repo" })) {
      expect(c.problems, c.path).toEqual([]);
      expect(`${c.name}.yaml`).toBe(c.path);
    }
  });
});

describe("docs/install/sizing-and-cost.md", () => {
  const read = (p: string) => readFile(fileURLToPath(new URL(`../../../${p}`, import.meta.url)), "utf8");
  const step = async (name: string, kind: string) => (await read(`blueprints/${name}.yaml`).then((s) => parseBlueprint(s))).steps.find((s) => s.kind === kind) as Record<string, unknown> | undefined;
  /** "api-design" is written "API design" in the docs. */
  const listed = (reviewers: unknown) => (reviewers as string[]).map((r) => (r === "api-design" ? "API design" : r)).join(", ");
  const words = ["", "one", "two", "three", "four", "five", "six"];

  it("names the reviewers implement-plan and review-pr really run, and the CI fix attempts", async () => {
    const page = (await read("docs/install/sizing-and-cost.md")).replace(/\s+/g, " ");
    const agent = (await step("implement-plan", "review"))!.reviewers as string[];
    const auto = (await step("review-pr", "review"))!.reviewers as string[];
    expect(page).toContain(`**Preset reviewers**: ${words[agent.length]} on every agent pull request (${listed(agent)})`);
    expect(page).toContain(`which run ${words[auto.length]} reviewers (${listed(auto)})`);
    const rounds = (await step("implement-plan", "ci_loop"))!.maxRounds as number;
    expect(page).toContain(`**CI fix attempts**: ${words[rounds - 1]} per run, at most, so CI runs at most ${rounds === 2 ? "twice" : `${words[rounds]} times`} (\`maxRounds: ${rounds}\``);
  });
});
