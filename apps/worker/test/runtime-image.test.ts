import { readdirSync, readFileSync, existsSync } from "node:fs";
import { builtinModules } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/*
 * The worker and console images are what the release scan (.github/workflows/release.yml) checks
 * for critical vulnerabilities. They install production dependencies only and leave pnpm in the
 * build stage, because pnpm's bundled packages and drizzle-kit's esbuild binaries failed that scan
 * (HALL-80). These tests keep it that way, and catch the one thing `--prod` makes fragile: a
 * workspace package that imports something it lists only under devDependencies.
 */

const ROOT = join(import.meta.dirname, "../../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

/** The Dockerfile's instructions, comments dropped, split into stages at each FROM. */
function stages(dockerfile: string): string[][] {
  const out: string[][] = [];
  for (const line of read(dockerfile).split("\n").map((l) => l.trim())) {
    if (!line || line.startsWith("#")) continue;
    if (/^FROM\s/i.test(line)) out.push([]);
    out.at(-1)?.push(line);
  }
  return out;
}

describe.each(["apps/worker/Dockerfile", "apps/console/Dockerfile"])("%s", (dockerfile) => {
  it("installs production dependencies only", () => {
    const install = stages(dockerfile)[0]!.find((l) => l.includes("pnpm install"));
    expect(install).toMatch(/--prod\b/);
  });

  it("pins every image it copies from to an exact version", () => {
    for (const line of stages(dockerfile).flat()) {
      const from = /--from=([^\s]+)/.exec(line)?.[1];
      if (from && from.includes(":")) expect(from).toMatch(/:\d+\.\d+\.\d+/);
    }
  });
});

describe.each(["apps/web/Dockerfile", "apps/worker/Dockerfile", "apps/console/Dockerfile"])("%s", (dockerfile) => {
  // Node 25 and later don't ship corepack: without this the build stops at `corepack: not found` (gustwork#314).
  it("installs a pinned corepack before it enables it", () => {
    const build = stages(dockerfile)[0]!.join("\n");
    expect(build).toMatch(/npm install -g corepack@\d+\.\d+\.\d+ && corepack enable/);
    expect(build.match(/corepack enable/g)).toHaveLength(1);
  });

  // The scan found 22 high advisories in the packages npm itself is made of, which come with Node (gustwork#433).
  it("takes npm out of the final image, and runs no package manager there", () => {
    const final = stages(dockerfile).at(-1)!;
    const removal = "RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx";
    expect(final).toContain(removal);
    for (const line of final) if (line !== removal) expect(line).not.toMatch(/\b(npm|npx|pnpm|corepack)\b/);
  });
});

describe("apps/worker/Dockerfile", () => {
  // The slim base image has neither. git skips the certificates without a word, and then no code host over HTTPS works.
  it("installs git, and the certificate authorities git needs, in the final image (gustwork#422)", () => {
    const install = stages("apps/worker/Dockerfile").at(-1)!.find((l) => l.includes("apt-get install"));
    expect(install).toMatch(/ git\b/);
    expect(install).toMatch(/ ca-certificates\b/);
  });
});

// Linux drops a signal that process 1 doesn't listen for, so a stop while the worker starts was lost (gustwork#453).
describe("the worker's container", () => {
  it("has tini as process 1, with Docker Compose and with the Helm chart", () => {
    expect(stages("apps/worker/Dockerfile").at(-1)!.join("\n")).toMatch(/exec tini -- node .*gustwork-worker/);
    expect(stages("apps/worker/Dockerfile").at(-1)!.at(-1)).toBe('CMD ["gustwork-worker"]');
    expect(read("docker/helm/gustwork/templates/worker.yaml")).toContain("command: [gustwork-worker]\n");
  });
});

// The harness depends on the CLIs' flags and output, so a new release must not get in with a rebuild (gustwork#368).
describe("docker/sandbox/Dockerfile", () => {
  it.each([
    ["@anthropic-ai/claude-code", "CLAUDE_CODE_VERSION"],
    ["@openai/codex", "CODEX_VERSION"],
  ])("installs %s at an exact version, which a build can override", (cli, arg) => {
    const lines = stages("docker/sandbox/Dockerfile")[0]!;
    expect(lines.join("\n")).toContain(`${cli}@\${${arg}}`);
    expect(lines.find((l) => l.startsWith(`ARG ${arg}=`))).toMatch(/=\d+\.\d+\.\d+$/);
  });
});

type Manifest = { name: string; dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };

/** Entry points only tests import; their imports may be development dependencies. */
const TEST_ONLY = new Set(["packages/db/src/testing.ts", "packages/sandbox/src/conformance.ts"]);

function workspacePackages(): Map<string, { dir: string; manifest: Manifest }> {
  const out = new Map<string, { dir: string; manifest: Manifest }>();
  for (const group of ["apps", "packages"]) {
    for (const name of readdirSync(join(ROOT, group))) {
      const dir = `${group}/${name}`;
      if (!existsSync(join(ROOT, dir, "package.json"))) continue;
      const manifest = JSON.parse(read(`${dir}/package.json`)) as Manifest;
      out.set(manifest.name, { dir, manifest });
    }
  }
  return out;
}

function sources(dir: string): string[] {
  if (!existsSync(join(ROOT, dir))) return [];
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(`${dir}/${e.name}`) : /\.tsx?$/.test(e.name) ? [`${dir}/${e.name}`] : [],
  );
}

const IMPORT = /^\s*(?:import|export)\s+(?!type\b)(?:[^"';]*?\bfrom\s*)?["']([^"'.][^"']*)["']|\bimport\(\s*["']([^"'.][^"']*)["']\s*\)/gm;

describe("production dependencies of the worker and console images", () => {
  it("cover every package their code imports at runtime", () => {
    const packages = workspacePackages();
    const closure = new Set<string>();
    const todo = ["@gustwork/worker", "@gustwork/console"];
    while (todo.length) {
      const name = todo.pop()!;
      if (closure.has(name)) continue;
      closure.add(name);
      for (const dep of Object.keys(packages.get(name)?.manifest.dependencies ?? {})) if (packages.has(dep)) todo.push(dep);
    }

    const missing: string[] = [];
    for (const name of closure) {
      const { dir, manifest } = packages.get(name)!;
      const declared = new Set([name, ...Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies })]);
      for (const file of [...sources(`${dir}/src`), ...sources(`${dir}/scripts`)]) {
        if (TEST_ONLY.has(file)) continue;
        for (const m of read(file).matchAll(IMPORT)) {
          const spec = (m[1] ?? m[2])!;
          const [first = spec] = spec.split("/");
          if (spec.startsWith("node:") || builtinModules.includes(first)) continue;
          const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : first;
          if (!declared.has(pkg)) missing.push(`${file} imports ${pkg}, which ${name} does not list under dependencies`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});

// Nobody can run this workflow before a release, so what would leave one half done is checked here (gustwork#424).
describe(".github/workflows/release.yml", () => {
  const jobs = read(".github/workflows/release.yml").split(/^jobs:$/m)[1]!.split(/^ {2}(?=[\w-]+:$)/m).slice(1);
  const name = (job: string) => job.slice(0, job.indexOf(":"));
  const job = (wanted: string) => jobs.find((j) => name(j) === wanted) ?? "";

  it("gives every job a time limit", () => {
    expect(jobs.filter((j) => !/^ {4}timeout-minutes: \d+$/m.test(j)).map(name)).toEqual([]);
  });

  it("builds each platform on a runner of its own kind, not in an emulator", () => {
    expect(job("build")).toContain("{ arch: arm64, runner: ubuntu-24.04-arm }");
    expect(jobs.filter((j) => j.includes("setup-qemu")).map(name)).toEqual([]);
  });

  it("tags the images in one job, when every one of them is there for both platforms", () => {
    const images = /^ {8}name: \[(.+)\]$/m.exec(job("build"))?.[1]?.split(", ") ?? [];
    expect(images).toHaveLength(4);
    expect(job("build")).toContain("push-by-digest=true");
    expect(jobs.filter((j) => j.includes("--tag")).map(name)).toEqual(["publish"]);
    expect(job("publish")).toContain("needs: [version, build]");
    expect(job("publish")).toContain(`IMAGES: ${images.join(" ")}\n`);
  });
});
