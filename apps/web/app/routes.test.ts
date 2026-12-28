import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * A missing page must answer 404 (HALL-143). Once a loading.tsx fallback streams, the response has
 * started with 200, and a later notFound() only swaps in the "Not found" screen. So every notFound()
 * of a page needs a layout that makes the same check with no loading.tsx above it, while every
 * page keeps a skeleton (AGENTS.md, "Loading states").
 */

const APP = join(dirname(fileURLToPath(import.meta.url)), "(app)");

function pages(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? pages(join(dir, e.name)) : e.name === "page.tsx" ? [join(dir, e.name)] : [],
  );
}

/** `dir` and its parents up to app/(app), nearest first. */
function upTo(dir: string): string[] {
  const out = [dir];
  while (dir !== APP) out.push((dir = dirname(dir)));
  return out;
}

const has = (dir: string, file: string) => existsSync(join(dir, file));
const callsNotFound = (file: string) => existsSync(file) && /\bnotFound\(\)/.test(readFileSync(file, "utf8"));
const isGroup = (dir: string) => /^\(.+\)$/.test(basename(dir));
const isDynamic = (dir: string) => basename(dir).startsWith("[");
const name = (path: string) => relative(APP, path) || ".";

/**
 * Where a page's notFound() must also be checked: the segment of the nearest dynamic parameter
 * (the record the address names), or the page's own segment when there is none. Route groups
 * such as (index) don't count as segments.
 */
function guardDir(page: string): string {
  let segment = dirname(page);
  while (isGroup(segment) && segment !== APP) segment = dirname(segment);
  return upTo(segment).find(isDynamic) ?? segment;
}

const all = pages(APP);

describe("app routes", () => {
  it("finds the pages", () => {
    expect(all.length).toBeGreaterThan(30);
  });

  it("answers unknown addresses with 404: no loading.tsx above the catch-all", () => {
    const missing = join(APP, "[...missing]");
    expect(upTo(missing).filter((d) => has(d, "loading.tsx")).map(name)).toEqual([]);
  });

  it("gives every page a skeleton", () => {
    const bare = all.filter((p) => !p.includes("[...missing]") && !upTo(dirname(p)).some((d) => has(d, "loading.tsx")));
    expect(bare.map(name)).toEqual([]);
  });

  it("checks every page's notFound() in a layout that sits above all skeletons", () => {
    const problems = all
      .filter((p) => callsNotFound(p) && upTo(dirname(p)).some((d) => has(d, "loading.tsx")))
      .flatMap((p) => {
        const guard = guardDir(p);
        if (!callsNotFound(join(guard, "layout.tsx"))) return [`${name(p)}: no notFound() in ${name(guard)}/layout.tsx`];
        const above = upTo(guard).slice(1).filter((d) => has(d, "loading.tsx"));
        return above.length ? [`${name(p)}: ${name(guard)}/layout.tsx is inside ${above.map((d) => `${name(d)}/loading.tsx`).join(", ")}`] : [];
      });
    expect(problems).toEqual([]);
  });
});
