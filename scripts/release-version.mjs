#!/usr/bin/env node
// The release version lives in package.json and the Helm chart (version and appVersion,
// which picks the image tags). See docs/releases.md.
//
//   node scripts/release-version.mjs 1.4.0          set it everywhere
//   node scripts/release-version.mjs --check 1.4.0  fail unless it is set everywhere (the release workflow)
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/;

const files = [
  {
    path: "package.json",
    read: (s) => [JSON.parse(s).version],
    write: (s, v) => s.replace(/^(\s*"version":\s*)"[^"]*"/m, `$1"${v}"`),
  },
  {
    path: "docker/helm/gustwork/Chart.yaml",
    read: (s) => [s.match(/^version:\s*"?([^"\s]+)"?/m)?.[1], s.match(/^appVersion:\s*"?([^"\s]+)"?/m)?.[1]],
    write: (s, v) => s.replace(/^version:.*$/m, `version: ${v}`).replace(/^appVersion:.*$/m, `appVersion: "${v}"`),
  },
];

const args = process.argv.slice(2);
const check = args[0] === "--check";
const version = (check ? args[1] : args[0])?.replace(/^v/, "");
if (!version || !SEMVER.test(version)) {
  console.error("usage: release-version.mjs [--check] X.Y.Z[-pre]");
  process.exit(2);
}

let ok = true;
for (const f of files) {
  const path = resolve(root, f.path);
  const text = readFileSync(path, "utf8");
  if (check) {
    const found = f.read(text);
    if (found.some((v) => v !== version)) {
      console.error(`${f.path}: ${found.join(", ")}, expected ${version}`);
      ok = false;
    }
  } else {
    writeFileSync(path, f.write(text, version));
    console.log(`${f.path}: ${version}`);
  }
}
if (!ok) {
  console.error(`Run \`node scripts/release-version.mjs ${version}\` and commit before tagging.`);
  process.exit(1);
}
