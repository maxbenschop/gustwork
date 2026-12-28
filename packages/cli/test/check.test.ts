import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/index";

async function run(args: string[], files: Record<string, string>, env: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "gustwork-cli-"));
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  let out = "";
  let err = "";
  const code = await main(args.map((a) => a.replace("$DIR", dir)), { env, out: (s) => void (out += s), err: (s) => void (err += s) });
  return { code, out: out.replaceAll(dir, "$DIR"), err: err.replaceAll(dir, "$DIR") };
}

const good = "name: good\nuse: plan\nsteps: [{ id: a, kind: clone }]\n";
const bad = "name: bad\nuse: plan\nsteps:\n  - { id: a, kind: clone, createBranch: maybe }\n";

describe("gustwork blueprint check", () => {
  it("passes valid blueprints", async () => {
    const r = await run(["blueprint", "check", "$DIR"], { "good.yaml": good, "notes.md": "ignored" });
    expect(r).toEqual({ code: 0, out: "ok  $DIR/good.yaml (good)\n\nAll 1 blueprints valid\n", err: "" });
  });

  it("fails with file:line:column for each problem", async () => {
    const r = await run(["blueprint", "check", "$DIR"], { "good.yaml": good, "bad.yml": bad });
    expect(r.code).toBe(1);
    expect(r.out).toContain("$DIR/bad.yml:4:41: steps[0].createBranch: Invalid input: expected boolean, received string\n");
    expect(r.out).toContain("1 of 2 blueprints invalid");
  });

  it("annotates the pull request on GitHub Actions", async () => {
    const r = await run(["blueprint", "check", "$DIR"], { "bad.yaml": bad }, { GITHUB_ACTIONS: "true" });
    expect(r.out).toContain("::error file=$DIR/bad.yaml,line=4,col=41::steps[0].createBranch:");
  });

  it("checks repo rules unless --server is given", async () => {
    const img = "name: img\nuse: plan\nsteps: [{ id: a, kind: provision, image: x }]\n";
    expect((await run(["blueprint", "check", "$DIR"], { "img.yaml": img })).code).toBe(1);
    expect((await run(["blueprint", "check", "--server", "$DIR"], { "img.yaml": img })).code).toBe(0);
  });

  it("fails on a missing path and explains usage", async () => {
    expect(await run(["blueprint", "check", "$DIR/nope"], {})).toEqual({ code: 1, out: "", err: "$DIR/nope: no such file or directory\n" });
    expect((await run(["deploy"], {})).code).toBe(2);
  });
});
