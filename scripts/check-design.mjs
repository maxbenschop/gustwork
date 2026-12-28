#!/usr/bin/env node
/**
 * pnpm check:design: the machine-checkable rules from docs/design/README.md.
 *
 *   raw-colour      No hex, rgb(), hsl() (or other colour-function) literals in apps/web outside
 *                   apps/web/app/globals.css. Components use tokens: var(--signal), var(--text-3)...
 *   retired-brand   No old brand values anywhere in apps/web, globals.css included:
 *                   #1d63ed, #1550c5, #6f9bff, #a82c00 (and their rgb() forms). Cannot be escaped.
 *   unknown-token   No var(--name) whose --name is defined nowhere in apps/web (a CSS declaration,
 *                   an inline-style key or a next/font variable), e.g. the retired --brand.
 *   bare-kbd        No hand-written <kbd> in .tsx outside components/Kbd.tsx: keys are drawn with
 *                   <Kbd keys="mod+k" />, so they look the same everywhere and say ⌘ or Ctrl
 *                   for the device. New shortcuts are listed in apps/web/lib/shortcuts.ts.
 *   page-max        No inline `--page-max` (style={{ "--page-max": … }}) in .ts/.tsx: a page picks a width
 *                   class: `page-read` (full width, readable text and fields) or `page-form` (a 640px create form).
 *   dialog-in-p     No <dialog> or <SomethingDialog> inside a <p> in .tsx. The HTML parser closes the <p>
 *                   at the dialog, so React fails to hydrate the page. Use a <div> with the same class.
 *                   Goes by name: a component that renders a dialog should end in "Dialog".
 *   allow-reason    A `design-allow:` escape must give a reason.
 *
 * Escape a genuine exception (an SVG brand asset embedded as data, a third-party brand colour) with
 * a comment on the same line, or alone on the line above:  // design-allow: <reason>
 *
 * Skipped: test files, generated files (an "@generated" or "DO NOT EDIT" header), node_modules,
 * .next and other build output, *.d.ts. Comments are not checked; only code and copy.
 * No dependencies. Exits 1 when anything is found.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// An optional directory argument checks another tree laid out like apps/web (used to test this script).
const WEB = process.argv[2] ? resolve(process.argv[2]) : join(ROOT, "apps", "web");
const TOKENS_FILE = join(WEB, "app", "globals.css");
const GUIDE = "docs/design/README.md";

const SKIP_DIRS = new Set(["node_modules", ".next", ".turbo", "dist", "build", "out", "coverage", "__tests__", "__snapshots__", "test", "tests", "e2e"]);
const TEST_FILE = /\.(test|spec|stories)\.[cm]?[jt]sx?$/;
const CODE_EXT = /\.(tsx?|css)$/;
const ASSET_EXT = /\.svg$/; // checked for retired brand values only: SVG assets carry their own colours.

/** Old brand values and what replaces them. */
const RETIRED = [
  { re: /#1d63ed\b|rgba?\(\s*29\s*,\s*99\s*,\s*237\b/gi, was: "old comet blue", fix: "use var(--signal) for accents, var(--signal-text) for links, var(--primary) for primary buttons" },
  { re: /#1550c5\b/gi, was: "old comet blue, hover", fix: "use var(--signal-text-hover) for links, var(--primary-hover) for buttons" },
  { re: /#6f9bff\b|rgba?\(\s*111\s*,\s*155\s*,\s*255\b/gi, was: "old comet blue, dark mode", fix: "use var(--signal); its dark value is set once in globals.css" },
  { re: /#a82c00\b/gi, was: "old orange warn", fix: "use var(--warn-fg) (amber). Orange is Signal and reads as running" },
];

/** Old brand token names, removed from globals.css. */
const RETIRED_TOKENS = {
  "--brand": "var(--signal) for graphics and the logo, var(--signal-text) for text",
  "--brand-hover": "var(--signal-text-hover) for links, var(--primary-hover) for buttons",
  "--brand-tint": "var(--ember)",
  "--on-brand": "var(--on-primary)",
};

const VAR_USE = /var\(\s*(--[\w-]+)\s*([,)])/g;
const VAR_DEF = /(?:^|[\s{;("'`,])(--[\w-]+)\s*["'`]?\s*:|["'`](--[\w-]+)["'`]/g;

const HEX = /(?<![\w/&#])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9a-zA-Z_-])/g;
const URL_HEX = /%23(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})(?![0-9a-fA-F])/g; // # escaped inside data: URIs
const COLOUR_FN = /(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\s*\(/gi;
const PAGE_MAX = /--page-max\b/g;
// From a <p> to the first dialog in it, stopping at the end of that <p> or the start of another.
const DIALOG_IN_P = /<p(?=[\s>])(?:(?!<\/p>|<p[\s>])[\s\S])*?(<(?:dialog|[A-Z][\w.]*Dialog)(?=[\s/>]))/g;
const ALLOW = /design-allow:(.*)$/;
const reasonOf = (m) => m[1].replace(/\*\/.*$/, "").trim(); // drop the comment's own closer

// ── Files ──────────────────────────────────────────────────────────────────────────────────────

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".") && name !== ".") continue;
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) {
      if (!SKIP_DIRS.has(name)) yield* walk(path);
    } else if ((CODE_EXT.test(name) || ASSET_EXT.test(name)) && !TEST_FILE.test(name) && !name.endsWith(".d.ts")) {
      yield path;
    }
  }
}

const isGenerated = (text) => /@generated|DO NOT EDIT|auto-generated/i.test(text.split("\n", 5).join("\n"));

/**
 * Blank out comments, keeping every other character (and so every line and column) in place.
 * CSS has only block comments. In TS, "//" after ":" is a URL, not a comment.
 */
function stripComments(text, css) {
  const out = text.split("");
  let i = 0;
  let quote = null; // ', ", `
  const blank = (from, to) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (quote) {
      if (c === "\\") i += 2;
      else if (c === quote || (c === "\n" && quote !== "`")) (quote = null), i++;
      else i++;
      continue;
    }
    if (c === "/" && n === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end === -1 ? text.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (!css && c === "/" && n === "/" && text[i - 1] !== ":") {
      const end = text.indexOf("\n", i);
      const stop = end === -1 ? text.length : end;
      blank(i, stop);
      i = stop;
    } else {
      if (c === "'" || c === '"' || (c === "`" && !css)) quote = c;
      i++;
    }
  }
  return out.join("");
}

// ── Token lookup, so a fix can name the exact token ────────────────────────────────────────────

/** Light-mode token values from globals.css: hex (lowercased, 6 digits) to token names. */
function readTokens() {
  const byHex = new Map();
  let css;
  try {
    css = readFileSync(TOKENS_FILE, "utf8");
  } catch {
    return byHex;
  }
  // The first :root block holds the light values; dark values are redefined later.
  const root = css.match(/:root\s*\{([\s\S]*?)\n\}/);
  if (!root) return byHex;
  for (const m of root[1].matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-fA-F]{3,8})\b/g)) {
    const hex = normHex(m[2]);
    if (!byHex.has(hex)) byHex.set(hex, []);
    byHex.get(hex).push(m[1]);
  }
  return byHex;
}

function normHex(hex) {
  let h = hex.replace(/^(#|%23)/, "").toLowerCase();
  if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
  return "#" + h.slice(0, 6);
}

const BRAND_HEX = {
  "#e2470f": "Signal",
  "#c2410c": "Signal Text",
  "#fdeee7": "Ember",
  "#111318": "Ink",
};

function colourFix(literal, tokens) {
  const hex = literal.startsWith("#") || literal.startsWith("%23") ? normHex(literal) : null;
  const names = hex && tokens.get(hex);
  if (names) return `use var(${names[0]})${names.length > 1 ? ` (or ${names.slice(1).map((n) => `var(${n})`).join(", ")})` : ""}`;
  if (hex && BRAND_HEX[hex]) return `this is ${BRAND_HEX[hex]}: use its token from globals.css (see the Colour section of ${GUIDE})`;
  if (!hex) return "use a token; for transparency use color-mix(in srgb, var(--token) 24%, transparent)";
  return "use the token for this role from apps/web/app/globals.css (var(--text-3), var(--border)...); if none fits, add one there for light and dark";
}

// ── Check ──────────────────────────────────────────────────────────────────────────────────────

function lineCol(text, index) {
  let line = 1;
  let last = -1;
  for (let k = text.indexOf("\n"); k !== -1 && k < index; k = text.indexOf("\n", k + 1)) line++, (last = k);
  return [line, index - last];
}

function allowed(rawLines, line) {
  const here = rawLines[line - 1]?.match(ALLOW);
  if (here) return reasonOf(here) ? true : "empty";
  const above = rawLines[line - 2];
  const prev = above?.match(ALLOW);
  if (prev && /^\s*(\/\/|\/\*|\{\s*\/\*|\*)/.test(above)) return reasonOf(prev) ? true : "empty";
  return false;
}

const violations = [];
const tokens = readTokens();

const files = [];
for (const path of walk(WEB)) {
  const raw = readFileSync(path, "utf8");
  if (isGenerated(raw)) continue;
  const css = path.endsWith(".css");
  const svg = path.endsWith(".svg");
  files.push({ path, raw, css, svg, code: svg ? raw : stripComments(raw, css) });
}
const scanned = files.length;

// Every custom property defined anywhere in apps/web: CSS declarations, inline-style keys, next/font variables.
const defined = new Set();
for (const f of files) if (!f.svg) for (const m of f.code.matchAll(VAR_DEF)) defined.add(m[1] ?? m[2]);

for (const { path, raw, css, svg, code } of files) {
  const rel = relative(ROOT, path).split(sep).join("/");
  const rawLines = raw.split("\n");
  const seen = new Set(); // one report per position, even when two rules match

  const report = (rule, index, found, fix, escapable = true) => {
    const [line, col] = lineCol(code, index);
    const key = `${line}:${col}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (escapable) {
      const a = allowed(rawLines, line);
      if (a === true) return;
      if (a === "empty") {
        violations.push({ file: rel, line, col, rule: "allow-reason", found: "design-allow:", fix: "say why, e.g. // design-allow: GitHub's brand colour" });
        return;
      }
    }
    violations.push({ file: rel, line, col, rule, found, fix });
  };

  for (const r of RETIRED) {
    for (const m of code.matchAll(r.re)) report("retired-brand", m.index, m[0], `${r.was} is retired: ${r.fix}`, false);
  }

  if (svg) continue;

  if (path !== TOKENS_FILE) {
    for (const m of code.matchAll(HEX)) {
      // "#123" with digits only is usually a PR or issue number, unless it is a whole string ("#000").
      if (/^#\d{3,4}$/.test(m[0]) && !/["'`]/.test(code[m.index - 1] ?? "")) continue;
      // In-page links (href="#add") are not colours.
      if (/href=["'{`]*$/.test(code.slice(Math.max(0, m.index - 8), m.index))) continue;
      report("raw-colour", m.index, m[0], colourFix(m[0], tokens));
    }
    for (const m of code.matchAll(URL_HEX)) report("raw-colour", m.index, m[0], colourFix(m[0], tokens) + "; or use the brand file from docs/design/brand/");
    for (const m of code.matchAll(COLOUR_FN)) report("raw-colour", m.index, m[0].replace(/\s+/g, "") + "…)", colourFix(m[0], tokens));
  }

  for (const m of code.matchAll(VAR_USE)) {
    const name = m[1];
    if (defined.has(name) || m[2] === ",") continue; // a fallback value is deliberate
    const fix = RETIRED_TOKENS[name] ? `retired with the old brand: use ${RETIRED_TOKENS[name]}` : "not defined in apps/web: use a token from globals.css, or define this one there for light and dark";
    report("unknown-token", m.index, `var(${name})`, fix);
  }

  if (path.endsWith(".tsx") && !path.endsWith(`${sep}components${sep}Kbd.tsx`)) {
    for (const m of code.matchAll(/<kbd[\s>]/g)) report("bare-kbd", m.index, "<kbd>", 'use <Kbd keys="…" /> from components/Kbd.tsx; list new shortcuts in lib/shortcuts.ts');
  }

  if (path.endsWith(".tsx")) {
    for (const m of code.matchAll(DIALOG_IN_P)) {
      report("dialog-in-p", m.index + m[0].length - m[1].length, `${m[1]}> in <p>`, "make the <p> a <div> with the same class: HTML does not allow a dialog in a paragraph, so the page fails to hydrate");
    }
  }

  if (!css) {
    for (const m of code.matchAll(PAGE_MAX)) report("page-max", m.index, "--page-max", 'add className "page-read" (readable text and fields) or "page-form" (640px create form) to the .page element; no per-page widths');
  }
}

// ── Output ─────────────────────────────────────────────────────────────────────────────────────

if (violations.length === 0) {
  console.log(`check:design: ${scanned} files in apps/web follow the design rules.`);
  process.exit(0);
}

const byRule = {};
for (const v of violations) byRule[v.rule] = (byRule[v.rule] ?? 0) + 1;
const byFile = new Map();
for (const v of violations) {
  if (!byFile.has(v.file)) byFile.set(v.file, []);
  byFile.get(v.file).push(v);
}

for (const [file, list] of byFile) {
  console.log(`\n${file}`);
  for (const v of list.sort((a, b) => a.line - b.line || a.col - b.col)) {
    console.log(`  ${file}:${v.line}:${v.col}  ${v.rule.padEnd(13)}  ${v.found}  ->  ${v.fix}`);
  }
}

const summary = Object.entries(byRule)
  .map(([rule, n]) => `${n} ${rule}`)
  .join(", ");
console.log(`\ncheck:design: ${violations.length} problems in ${byFile.size} of ${scanned} files (${summary}).`);
console.log(`Rules and rationale: ${GUIDE}. A genuine exception takes a "design-allow: <reason>" comment on the line.`);
process.exit(1);
