#!/usr/bin/env node
/**
 * The release gate from docs/e2e.md: a release is tagged only after the nightly end-to-end
 * suite has been green on preview for a week. preview is the default branch, where scheduled
 * workflows run, and everything on main was promoted from it.
 *
 *   GITHUB_TOKEN=… GITHUB_REPOSITORY=owner/name node scripts/e2e-release-gate.mjs
 *
 * Looks at the scheduled runs of .github/workflows/e2e.yml on preview. Passes when the newest
 * `GUSTWORK_E2E_GATE_NIGHTS` (7) finished runs all succeeded and the newest is no older than
 * `GUSTWORK_E2E_GATE_MAX_AGE_HOURS` (36), so a suite that stopped running doesn't count as green.
 * No dependencies: the release workflow runs it before anything is installed.
 */

const HOUR = 3_600_000;

/**
 * @param {{ conclusion: string | null, status: string, created_at: string, html_url: string }[]} runs newest first
 * @param {{ nights?: number, maxAgeHours?: number, now?: Date }} [opts]
 * @returns {{ ok: boolean, reason: string, considered: { conclusion: string | null, created_at: string, html_url: string }[] }}
 */
export function evaluateGate(runs, opts = {}) {
  const nights = opts.nights ?? 7;
  const maxAgeHours = opts.maxAgeHours ?? 36;
  const now = opts.now ?? new Date();
  // A run still in progress says nothing yet; a cancelled or skipped one is not a pass.
  const finished = runs.filter((r) => r.status === "completed").sort((a, b) => b.created_at.localeCompare(a.created_at));
  const considered = finished.slice(0, nights);
  if (considered.length < nights) return { ok: false, reason: `Only ${considered.length} finished nightly run${considered.length === 1 ? "" : "s"} on preview; ${nights} green in a row are needed.`, considered };
  const age = (now.getTime() - new Date(considered[0].created_at).getTime()) / HOUR;
  if (age > maxAgeHours) return { ok: false, reason: `The newest nightly run is ${Math.round(age)} hours old (limit ${maxAgeHours}): the suite has stopped running.`, considered };
  const bad = considered.filter((r) => r.conclusion !== "success");
  if (bad.length) {
    return { ok: false, reason: `${bad.length} of the last ${nights} nightly runs did not pass. Newest: ${bad[0].html_url} (${bad[0].conclusion ?? "no conclusion"}, ${bad[0].created_at.slice(0, 10)}).`, considered };
  }
  return { ok: true, reason: `The last ${nights} nightly runs on preview all passed (${considered.at(-1).created_at.slice(0, 10)} to ${considered[0].created_at.slice(0, 10)}).`, considered };
}

const positive = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback);

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  if (!repo || !token) throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN are required.");
  const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
  const branch = process.env.GUSTWORK_E2E_GATE_BRANCH ?? "preview";
  const res = await fetch(`${api}/repos/${repo}/actions/workflows/e2e.yml/runs?branch=${encodeURIComponent(branch)}&event=schedule&per_page=30`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
  });
  if (!res.ok) throw new Error(`Couldn't list the e2e workflow's runs: ${res.status} ${(await res.text()).slice(0, 300)}`);
  const { workflow_runs: runs } = await res.json();
  const gate = evaluateGate(runs, { nights: positive(process.env.GUSTWORK_E2E_GATE_NIGHTS, 7), maxAgeHours: positive(process.env.GUSTWORK_E2E_GATE_MAX_AGE_HOURS, 36) });
  const lines = [`End-to-end release gate: ${gate.ok ? "open" : "closed"}. ${gate.reason}`, ...gate.considered.map((r) => `- ${r.created_at.slice(0, 16).replace("T", " ")}  ${r.conclusion ?? "no conclusion"}  ${r.html_url}`)];
  console.log(lines.join("\n"));
  process.exit(gate.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(2);
  });
}
