import { resolve } from "node:path";

/**
 * Everything the suite reads from its environment (docs/e2e.md lists what each one is for).
 * Nothing here is read at import time by the product: the suite writes the install's own
 * `.env` from these in src/stack.ts.
 */

const here = import.meta.dirname;
const get = (key: string) => process.env[key]?.trim() || undefined;
const int = (key: string, fallback: number) => {
  const n = Number(get(key));
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

const PUBLIC_GITHUB = { web: "https://github.com", api: "https://api.github.com" };

/**
 * Where GitHub is: github.com, or a GitHub Enterprise Server. The suite's own settings
 * (GUSTWORK_E2E_GITHUB_URL, GUSTWORK_E2E_GITHUB_API_URL) come first, then the names Gustwork itself
 * reads (GITHUB_URL, GITHUB_API_URL). A web URL without an API URL gives the server's own
 * `<web>/api/v3`; an API URL from a less specific source never overrides that. `fromSettings` says
 * which of the two were given, so the install's `.env` only gets what somebody set.
 */
export function githubUrls(source: Record<string, string | undefined> = process.env) {
  const read = (key: string) => source[key]?.trim().replace(/\/+$/, "") || undefined;
  const derive = (web: string) => (web === PUBLIC_GITHUB.web ? PUBLIC_GITHUB.api : `${web}/api/v3`);
  const ownWeb = read("GUSTWORK_E2E_GITHUB_URL");
  const web = ownWeb ?? read("GITHUB_URL");
  const givenApi = read("GUSTWORK_E2E_GITHUB_API_URL") ?? (ownWeb ? undefined : read("GITHUB_API_URL"));
  return {
    web: web ?? PUBLIC_GITHUB.web,
    api: givenApi ?? (web ? derive(web) : PUBLIC_GITHUB.api),
    fromSettings: { web: web !== undefined, api: givenApi !== undefined || web !== undefined },
  };
}

const github = githubUrls();

export const paths = {
  root: resolve(here, "../.."),
  e2e: resolve(here, ".."),
  fixture: resolve(here, "../fixture"),
  /** The fresh install: docker-compose.yml, .env and the sign-in states of this run. */
  stack: resolve(here, "../.stack"),
  results: resolve(get("GUSTWORK_E2E_RESULTS") ?? resolve(here, "../results")),
};

/** The compose stack's database password (stack.ts writes it into the install's .env). */
export const POSTGRES_PASSWORD = "gustwork-e2e";

export const ports = {
  web: int("GUSTWORK_E2E_WEB_PORT", 3000),
  attach: int("GUSTWORK_E2E_ATTACH_PORT", 3200),
  ssh: int("GUSTWORK_E2E_SSH_PORT", 2222),
  postgres: int("GUSTWORK_E2E_POSTGRES_PORT", 5432),
  slack: int("GUSTWORK_E2E_SLACK_PORT", 3999),
};

export const env = {
  /**
   * "compose": the suite installs Gustwork with docker compose and removes it afterwards.
   * "external": Gustwork already runs at GUSTWORK_E2E_URL (a fresh, not yet set up install).
   */
  stack: (get("GUSTWORK_E2E_STACK") ?? "compose") as "compose" | "external",
  /** "build": images built from this checkout. Anything else is a published version: "1.4.2", "latest". */
  images: get("GUSTWORK_E2E_IMAGES") ?? "build",
  /**
   * Where a published version is pulled from, "registry.internal/gustwork". Unset: what the
   * published docker-compose.yml has (ghcr.io/maxbenschop).
   */
  registry: get("GUSTWORK_E2E_REGISTRY")?.replace(/\/+$/, ""),
  /** Leave the install running after the suite, to look around. */
  keep: get("GUSTWORK_E2E_KEEP") === "1",
  baseUrl: (get("GUSTWORK_E2E_URL") ?? `http://localhost:${ports.web}`).replace(/\/+$/, ""),
  databaseUrl: get("GUSTWORK_E2E_DATABASE_URL") ?? `postgres://gustwork:${POSTGRES_PASSWORD}@localhost:${ports.postgres}/gustwork`,
  /** External stacks only: files the web app and the worker log to, for the setup code and the report. */
  webLog: get("GUSTWORK_E2E_WEB_LOG"),
  workerLog: get("GUSTWORK_E2E_WORKER_LOG"),

  /** The fixture repository, "owner/name". Reset to e2e/fixture before every run. */
  repo: get("GUSTWORK_E2E_REPO") ?? "",
  /**
   * The suite's own GitHub access, as the people in the story: it resets the fixture, opens the
   * issue, and marks ready and merges the pull request. Never given to Gustwork.
   */
  githubToken: get("GUSTWORK_E2E_GITHUB_TOKEN") ?? "",
  /** github.com, or the GitHub Enterprise Server the fixture and Gustwork's App are on. */
  githubApi: github.api,
  githubWeb: github.web,

  model: {
    name: get("GUSTWORK_E2E_MODEL") ?? "claude-haiku-5-5",
    provider: get("GUSTWORK_E2E_MODEL_PROVIDER") ?? "Anthropic",
    protocol: (get("GUSTWORK_E2E_MODEL_PROTOCOL") ?? "anthropic") as "anthropic" | "openai",
    baseUrl: get("GUSTWORK_E2E_MODEL_BASE_URL") ?? "https://api.anthropic.com",
    apiKey: get("GUSTWORK_E2E_MODEL_API_KEY") ?? "",
  },

  /** Scenarios that run at the same time. Each starts a sandbox and an agent. */
  workers: int("GUSTWORK_E2E_WORKERS", 3),
  /** Minutes one scenario may take from start to finish. */
  scenarioMinutes: int("GUSTWORK_E2E_SCENARIO_MINUTES", 45),

  slack: {
    /** As the web app and the worker reach the mock from inside their containers. */
    apiUrl: get("GUSTWORK_E2E_SLACK_API_URL") ?? `http://host.docker.internal:${ports.slack}/api`,
    /** As the suite reaches it. */
    mockUrl: `http://127.0.0.1:${ports.slack}`,
    botToken: "xoxb-gustwork-e2e",
    signingSecret: get("GUSTWORK_SLACK_SIGNING_SECRET") ?? "gustwork-e2e-slack-signing-secret",
    channel: "C0E2EFIXTURE",
    channelName: "eng-fixture",
  },
  /** Signs the GitHub webhook deliveries the suite sends itself; the runner isn't reachable from GitHub. */
  webhookSecret: get("GITHUB_WEBHOOK_SECRET") ?? "gustwork-e2e-github-webhook-secret",
};

export const people = {
  owner: { name: "Olivia Owner", email: "olivia@e2e.gustwork.test", state: resolve(paths.stack, "owner.json") },
  reviewer: { name: "Ravi Reviewer", email: "ravi@e2e.gustwork.test", state: resolve(paths.stack, "reviewer.json") },
};

export const ORG_NAME = "Gustwork E2E";
export const WORKSPACE_NAME = "Tally";

/** What is missing before the suite can run at all. */
export function missingSettings(): string[] {
  const missing: string[] = [];
  if (!/^[\w.-]+\/[\w.-]+$/.test(env.repo)) missing.push("GUSTWORK_E2E_REPO (the fixture repository, owner/name)");
  if (!env.githubToken) missing.push("GUSTWORK_E2E_GITHUB_TOKEN (resets the fixture and merges as a person)");
  if (!env.model.apiKey) missing.push("GUSTWORK_E2E_MODEL_API_KEY (the model the agents use)");
  if (env.stack === "compose" && !process.env.GITHUB_APP_ID && !process.env.GITHUB_TOKEN) {
    missing.push("GITHUB_APP_ID with GITHUB_APP_PRIVATE_KEY (Gustwork's own GitHub App, installed on the fixture), or GITHUB_TOKEN");
  }
  return missing;
}
