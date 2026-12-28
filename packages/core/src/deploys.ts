/**
 * Following agent PRs past merge (docs/deploys.md). Gustwork never deploys,
 * promotes or rolls back anything: it reads what the team's deploy system
 * reports (GitHub deployment statuses, or POST /api/v1/deployments) and matches
 * each deploy to the run whose pull request it ships, by merge commit SHA.
 * Pure functions only; the web app stores and shows the results.
 */

import { REPO_PATH } from "./code-host";

export const DEPLOY_STATUSES = ["queued", "in_progress", "success", "failure", "rolled_back"] as const;
export type DeployStatus = (typeof DEPLOY_STATUSES)[number];
export const isDeployStatus = (s: unknown): s is DeployStatus => typeof s === "string" && (DEPLOY_STATUSES as readonly string[]).includes(s);

/** A deploy failed or was undone: someone should look at it. */
export const isBadDeploy = (s: DeployStatus) => s === "failure" || s === "rolled_back";

export const DEPLOY_STATUS_LABEL: Record<DeployStatus, string> = {
  queued: "Deploy queued",
  in_progress: "Deploying",
  success: "Deployed",
  failure: "Deploy failed",
  rolled_back: "Rolled back",
};

/** One deploy report, from any source, after validation. */
export interface DeployReport {
  repo: string; // "owner/name", lower case
  sha: string; // full 40-character commit SHA, lower case
  environment: string;
  status: DeployStatus;
  url: string | null;
  /** Where the deploy's logs are, when the deploy system says. */
  logUrl: string | null;
  description: string | null;
  /** The deploy system's own id for this deploy (GitHub deployment id), so later statuses update the same row. */
  externalId: string | null;
  /** A pull request number the reporter names directly, used when the merge SHA isn't known yet. */
  pr: number | null;
}

const REPO = REPO_PATH;
const SHA = /^[0-9a-f]{40}$/i;

/** Only http(s) links are kept: they are shown as links and given to agents. */
export function safeUrl(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  try {
    const u = new URL(v.trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString().slice(0, 2000) : null;
  } catch {
    return null;
  }
}

const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

/**
 * Validates the body of POST /api/v1/deployments:
 * `{ repo, sha, environment, status, url?, logUrl?, description?, id?, pr? }`.
 * Returns the report, or the first problem in a sentence the caller can read.
 */
export function parseDeployReport(body: unknown): { ok: true; report: DeployReport } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Send a JSON object." };
  const b = body as Record<string, unknown>;
  if (typeof b.repo !== "string" || !REPO.test(b.repo)) return { ok: false, error: 'repo must look like "owner/name".' };
  if (typeof b.sha !== "string" || !SHA.test(b.sha)) return { ok: false, error: "sha must be a full 40-character commit SHA." };
  const environment = text(b.environment, 100);
  if (!environment) return { ok: false, error: "environment is required, for example \"production\"." };
  if (!isDeployStatus(b.status)) return { ok: false, error: `status must be one of ${DEPLOY_STATUSES.join(", ")}.` };
  if (b.url !== undefined && b.url !== null && !safeUrl(b.url)) return { ok: false, error: "url must be an http(s) URL." };
  if (b.logUrl !== undefined && b.logUrl !== null && !safeUrl(b.logUrl)) return { ok: false, error: "logUrl must be an http(s) URL." };
  if (b.id !== undefined && b.id !== null && !(typeof b.id === "string" || typeof b.id === "number")) return { ok: false, error: "id must be a string." };
  if (b.pr !== undefined && b.pr !== null && !(Number.isInteger(b.pr) && (b.pr as number) > 0)) return { ok: false, error: "pr must be a pull request number." };
  return {
    ok: true,
    report: {
      repo: b.repo.toLowerCase(),
      sha: b.sha.toLowerCase(),
      environment,
      status: b.status,
      url: safeUrl(b.url),
      logUrl: safeUrl(b.logUrl),
      description: text(b.description, 500),
      externalId: b.id === undefined || b.id === null ? null : String(b.id).slice(0, 200),
      pr: typeof b.pr === "number" ? b.pr : null,
    },
  };
}

/** Production, as most deploy systems name it. Gustwork shows "Live in production" for these. */
export function isProduction(environment: string): boolean {
  const e = environment.trim().toLowerCase();
  return e === "prod" || e === "live" || e.startsWith("production");
}

export interface DeployRow {
  environment: string;
  status: DeployStatus;
  updatedAt: Date;
}

/** The latest report per environment, newest first. */
export function latestPerEnvironment<T extends DeployRow>(rows: readonly T[]): T[] {
  const latest = new Map<string, T>();
  for (const r of rows) {
    const cur = latest.get(r.environment);
    if (!cur || r.updatedAt > cur.updatedAt) latest.set(r.environment, r);
  }
  return [...latest.values()].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
}

/**
 * What a run's deploys add up to, stored on the run (`runs.deploy_status`) so lists can filter on it.
 * Rolled back or failed anywhere wins over everything else, because it needs someone.
 */
export function summarizeDeploys(rows: readonly DeployRow[]): DeployStatus | null {
  const latest = latestPerEnvironment(rows).map((r) => r.status);
  for (const s of ["rolled_back", "failure", "in_progress", "queued", "success"] as const) if (latest.includes(s)) return s;
  return null;
}

/**
 * "Live in production" for a plan: every pull request its hand-off opened has a
 * successful production deploy as its latest production report.
 */
export function liveInProduction(prs: readonly { deploys: readonly DeployRow[] }[]): boolean {
  if (prs.length === 0) return false;
  return prs.every((pr) => {
    const prod = latestPerEnvironment(pr.deploys).filter((d) => isProduction(d.environment));
    return prod.length > 0 && prod.every((d) => d.status === "success");
  });
}

/** One finished deploy, for the success and rollback rates. `agent` means it shipped a PR Gustwork opened. */
export interface DeployOutcome {
  repo: string;
  agent: boolean;
  status: DeployStatus;
}

export interface DeployRates {
  repo: string;
  agent: { deploys: number; succeeded: number; failed: number; rolledBack: number };
  human: { deploys: number; succeeded: number; failed: number; rolledBack: number };
}

/** Per repository, agent vs human: counts of finished deploys (queued and in-progress ones are left out). */
export function deployRates(rows: readonly DeployOutcome[]): DeployRates[] {
  const empty = () => ({ deploys: 0, succeeded: 0, failed: 0, rolledBack: 0 });
  const byRepo = new Map<string, DeployRates>();
  for (const r of rows) {
    if (r.status === "queued" || r.status === "in_progress") continue;
    const entry = byRepo.get(r.repo) ?? { repo: r.repo, agent: empty(), human: empty() };
    const side = r.agent ? entry.agent : entry.human;
    side.deploys++;
    if (r.status === "success") side.succeeded++;
    if (r.status === "failure") side.failed++;
    if (r.status === "rolled_back") side.rolledBack++;
    byRepo.set(r.repo, entry);
  }
  return [...byRepo.values()].sort((a, b) => b.agent.deploys + b.human.deploys - (a.agent.deploys + a.human.deploys) || a.repo.localeCompare(b.repo));
}

/** "82%", or null when there is nothing to divide. */
export const percent = (n: number, of: number) => (of ? `${Math.round((100 * n) / of)}%` : null);

/**
 * The question for "Investigate with an agent": a plan run (research, then a proposed fix plan)
 * seeded with the change, the deploy and the plan it implemented. All of it is passed to the
 * agent inside an untrusted-data block by the engine, because the deploy description and
 * links come from outside Gustwork.
 */
export function investigationQuestion(input: {
  repo: string;
  pr: { number: number; url: string; mergeSha: string | null };
  deploy: { environment: string; status: DeployStatus; url: string | null; logUrl: string | null; description: string | null; at: Date };
  planTitle: string | null;
}): string {
  const { pr, deploy } = input;
  const what = deploy.status === "rolled_back" ? "was rolled back" : "failed";
  const lines = [
    `A deploy to ${deploy.environment} ${what} (${deploy.at.toISOString()}). It shipped pull request #${pr.number} (${pr.url}) in ${input.repo}, which Gustwork opened${input.planTitle ? ` to implement the plan "${input.planTitle}"` : ""}.`,
    pr.mergeSha ? `The change is merge commit ${pr.mergeSha}: read it with \`git show ${pr.mergeSha}\` (fetch it first if the clone doesn't have it).` : `Read the change in the pull request's commits.`,
    deploy.url ? `Deploy: ${deploy.url}` : null,
    deploy.logUrl ? `Deploy logs: ${deploy.logUrl}` : null,
    deploy.description ? `The deploy system said: ${deploy.description}` : null,
    "",
    "Find the most likely reason this change broke the deploy, then write a plan for a fix: what to change, how to test it, and how to make sure it doesn't happen again.",
    "Do not trigger, promote, retry or roll back any deploy. A person decides what ships.",
  ];
  return lines.filter((l) => l !== null).join("\n");
}
