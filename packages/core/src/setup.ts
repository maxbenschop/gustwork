/**
 * The setup checklist owners see after first-run setup (Admin → Setup, and on Home until it's
 * done). Pure functions: the web app gathers the facts from the database and this module decides
 * what each step shows. Every step is verified from live data (a provider exists, the App is
 * installed...), never from a "done" flag someone clicked; only skipping is stored.
 */
// Types only: the client bundle imports this module (`@gustwork/core/setup`), and readiness.ts pulls in yaml and zod.
import { formatUsd } from "./budgets";
import { codeHostTerms, isBitbucket, type CodeHostKind } from "./code-host";
import { DEFAULT_PRICES } from "./prices";
import { agentProblem, type ProviderKind, type ProviderShape } from "./provider-kinds";
import type { Gate, ReadinessFix, ReadinessLevel, ReadinessReport } from "./readiness";

/** READINESS_LEVEL_LABEL, lower-cased for a sentence. */
const LEVEL: Record<ReadinessLevel, string> = { not_ready: "not ready", supervised: "supervised", ready: "ready" };

export const SETUP_STEP_IDS = ["github", "model", "budget", "sign_in", "approvals", "invite", "workspace", "first_run", "integrations"] as const;
export type SetupStepId = (typeof SETUP_STEP_IDS)[number];
export const isSetupStepId = (s: string): s is SetupStepId => (SETUP_STEP_IDS as readonly string[]).includes(s);

export interface SetupStepInfo {
  id: SetupStepId;
  title: string;
  description: string;
  /** Optional steps never hold up "setup complete". */
  optional: boolean;
  /** Steps that must be done (not just skipped) before this one can be. */
  needs: readonly SetupStepId[];
}

export const SETUP_STEPS: readonly SetupStepInfo[] = [
  {
    id: "github",
    title: "Connect GitHub",
    description: "Create Gustwork's GitHub App in one click, then install it on the repositories agents may work on.",
    optional: false,
    needs: [],
  },
  {
    id: "model",
    title: "Add a model",
    description: "Pick a provider, paste a key and test the connection. Everyone in the organization can use it.",
    optional: false,
    needs: [],
  },
  {
    id: "budget",
    title: "Set a monthly budget",
    description: "Decide how much agents may spend on models each month. Gustwork alerts you at 80% and 100%, so the bill never comes as a surprise.",
    optional: false,
    needs: [],
  },
  {
    id: "sign_in",
    title: "Choose how your team signs in",
    description: "Email links, or single sign-on with Google Workspace, Okta, Entra ID or any OpenID Connect provider. Test it before turning it on.",
    optional: false,
    needs: [],
  },
  {
    id: "approvals",
    title: "Choose how plans are approved",
    description: "Decide whether a plan needs a teammate's approval before an agent starts on it. Each workspace can change this later.",
    optional: false,
    needs: [],
  },
  {
    id: "invite",
    title: "Invite people",
    description: "Invite the people you plan with and pick each one's role, or let anyone with your company's email domain join.",
    optional: false,
    needs: [],
  },
  {
    id: "workspace",
    title: "Create your first workspace",
    description: "Pick a repository the App can reach. Gustwork checks how ready it is for agents and shows what to fix first.",
    optional: false,
    needs: ["github"],
  },
  {
    id: "first_run",
    title: "Hand off a first task",
    description: "Send a small starter task to an agent, without waiting for approval. It ends with a draft pull request for you to review.",
    optional: false,
    needs: ["model", "workspace"],
  },
  {
    id: "integrations",
    title: "Connect Slack, issue trackers and docs",
    description: "Optional. Start work from Slack and GitHub issues, and let research and plans read your team's docs.",
    optional: true,
    needs: [],
  },
];

/** The newest readiness report of the first workspace, reduced to what the checklist shows. */
export interface SetupReadiness {
  workspace: string;
  level: ReadinessLevel;
  /** The gate to fix first, if any isn't good. */
  first: { label: string; value: string; fix: ReadinessFix | null } | null;
}

/** What the checklist is computed from. Gathered fresh on every page load. */
export interface SetupFacts {
  /** The install's code host (docs/code-hosts.md). GitHub when absent. */
  host?: CodeHostKind;
  /** How runs reach the code host: GitHub's App or GitLab's access token ("app"), a personal GitHub token (development only), or not at all. */
  github: "app" | "token" | "none";
  /**
   * Repositories the App is installed on, or projects the GitLab token reaches. Null when unknown: only Admin → Setup asks GitHub,
   * other pages don't, and GitHub may be unreachable. Unknown is never "done" on its own.
   */
  installedRepos: number | null;
  models: number;
  /** Why no enabled provider can run agents (`modelProblem`). Null or absent: at least one works, or nothing was checked yet. */
  modelProblem?: string | null;
  /** The organization's monthly budget (a `budgets` row with scope "org"), or null when there is none. Absent means none. */
  orgBudget?: { amountUsd: number; alertAt: readonly number[]; blocks: boolean } | null;
  /** Enabled single sign-on providers, and whether email sign-in links can be delivered. */
  signIn: { sso: number; email: boolean };
  people: number;
  /**
   * The answer to "Should plans need a teammate's approval before an agent starts?": 1 for yes, 0 for
   * no, null before anyone answered. Workspaces left on Automatic follow it (approvals.ts).
   */
  planApprovals: number | null;
  /** Open invitations, and whether the shared invite link is on. */
  invites: { pending: number; link: boolean };
  workspaces: number;
  /** Null before the first workspace has a report (the worker computes it within a minute or so), or when `firstWorkspaceHidden`. */
  readiness: SetupReadiness | null;
  /** The person looking can't open the first workspace, so the checklist says nothing about it (gustwork#412). */
  firstWorkspaceHidden?: boolean;
  /** The newest hand-off run, if any, and the first draft PR any run opened; its address only for people who can open its workspace. */
  latestRun: { id: string; status: string } | null;
  firstPr: { url: string | null; at: Date } | null;
  /** Slack, issue trackers (GitHub issue webhooks) and docs sources connected. */
  integrations: number;
}

export type SetupState = "done" | "skipped" | "todo" | "waiting";

export interface SetupStep extends SetupStepInfo {
  state: SetupState;
  /** One line under the title: what was verified, or what to fix. */
  detail: string;
  /**
   * True when the state was decided from live data. False when it couldn't be checked here
   * (GitHub not asked) and comes from an earlier check instead: never record those as completed.
   */
  verified: boolean;
}

export interface SetupChecklist {
  steps: SetupStep[];
  /** The step to work on now: the first one still to do. */
  next: SetupStep | null;
  /** Every required step is done or skipped. */
  complete: boolean;
  done: number;
  total: number;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Gates in the order to fix them for a first hand-off: what lets an agent check its own work first. */
const FIX_ORDER: readonly Gate["id"][] = ["local_checks", "types_lint", "ci_reliability", "test_selection", "ci_speed", "coverage", "rules", "agent_outcomes"];

/** The gate to fix first: missing before needs work, then by FIX_ORDER. Unknown gates are never suggested. */
export function firstReadinessFix(report: ReadinessReport): Gate | null {
  const rank = (g: Gate) => (g.status === "missing" ? 0 : 1) * 100 + FIX_ORDER.indexOf(g.id);
  return [...report.gates].filter((g) => g.status === "missing" || g.status === "needs_work").sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

/** Reduces a stored report to what the checklist shows. */
export function setupReadiness(workspace: string, report: ReadinessReport): SetupReadiness {
  const g = firstReadinessFix(report);
  return { workspace, level: report.level, first: g ? { label: g.label, value: g.value, fix: g.action?.kind === "agent" ? g.action.fix : null } : null };
}

/**
 * What is wrong when agents can run on none of the enabled providers: they can't run on such a
 * provider at all (`agentProblem`), or the last system check failed for it. One without either (it
 * works, or was added since) is enough to run agents on, so then there is no problem.
 */
export function modelProblem(enabled: readonly ({ id: string; name: string } & Pick<ProviderShape, "kind" | "protocol" | "settings">)[], failed: readonly { id: string; problem: string }[] | undefined): string | null {
  const problems = enabled.map((p) => ({ name: p.name, problem: agentProblem(p)?.message.replace(/\.$/, "") ?? failed?.find((f) => f.id === p.id)?.problem }));
  if (!problems.length || problems.some((p) => p.problem === undefined)) return null;
  return problems.map((p) => `${p.name}: ${p.problem}`).join("; ");
}

/** `done: null` means "couldn't check here". */
function verify(id: SetupStepId, f: SetupFacts): { done: boolean | null; detail: string } {
  const t = codeHostTerms(f.host);
  switch (id) {
    case "github":
      if (f.host === "azure-devops") {
        if (f.github === "none") return { done: false, detail: "Runs can't clone or open pull requests until Azure DevOps is connected." };
        if (f.installedRepos === null) return { done: null, detail: "Azure DevOps is connected. Open setup to check which repositories it can reach." };
        if (f.installedRepos === 0) return { done: false, detail: "Gustwork's identity can't reach any repository yet. Add it to the projects agents may work on." };
        return { done: true, detail: `Azure DevOps can reach ${plural(f.installedRepos, "repository", "repositories")}.` };
      }
      if (f.host === "gitlab") {
        if (f.github === "none") return { done: false, detail: "Runs can't clone or open merge requests until GitLab is connected." };
        if (f.installedRepos === null) return { done: null, detail: "GitLab is connected. Open setup to check which projects the token can reach." };
        if (f.installedRepos === 0) return { done: false, detail: "The token can't reach any project yet. Add its group or project to the projects agents may work on." };
        return { done: true, detail: `The GitLab token can reach ${plural(f.installedRepos, "project")}.` };
      }
      if (isBitbucket(f.host)) {
        if (f.github === "none") return { done: false, detail: "Runs can't clone or open pull requests until Bitbucket is connected." };
        if (f.installedRepos === null) return { done: null, detail: "Bitbucket is connected. Open setup to check which repositories the token can reach." };
        if (f.installedRepos === 0) return { done: false, detail: "The token can't reach any repository yet. Give it access to the repositories agents may work on." };
        return { done: true, detail: `The Bitbucket token can reach ${plural(f.installedRepos, "repository", "repositories")}.` };
      }
      if (f.github === "app") {
        if (f.installedRepos === null) return { done: null, detail: "The GitHub App is connected. Open setup to check which repositories it can reach." };
        if (f.installedRepos === 0) return { done: false, detail: "The App exists but isn't installed on any repository yet. Install it to continue." };
        return { done: true, detail: `The GitHub App can reach ${plural(f.installedRepos, "repository", "repositories")}.` };
      }
      if (f.github === "token") return { done: false, detail: "Connected with a personal token, which is for development only. Create the GitHub App to replace it." };
      return { done: false, detail: "Runs can't clone or open pull requests until GitHub is connected." };
    case "model":
      if (f.models > 0 && f.modelProblem) return { done: false, detail: `${f.modelProblem}.` };
      return f.models > 0 ? { done: true, detail: `${plural(f.models, "provider")} enabled.` } : { done: false, detail: "Agents need at least one model to run on." };
    case "budget": {
      const b = f.orgBudget;
      if (!b) return { done: false, detail: "No monthly budget yet. Agents spend without limit, and nobody is told how much." };
      const levels = [...b.alertAt].sort((x, y) => x - y).map((n) => `${n}%`);
      const alerts = levels.length ? `Alerts at ${levels.join(" and ")}` : "No alerts";
      return { done: true, detail: `Agents may spend ${formatUsd(b.amountUsd)} a month. ${alerts}; ${b.blocks ? "new sessions and hand-offs stop at 100%" : "work continues past 100%"}.` };
    }
    case "sign_in": {
      const ways = [f.signIn.sso ? `single sign-on (${plural(f.signIn.sso, "provider")})` : "", f.signIn.email ? "email links" : ""].filter(Boolean);
      return ways.length
        ? { done: true, detail: `People sign in with ${ways.join(" or ")}.` }
        : { done: false, detail: "Nobody but you can sign in yet: add a single sign-on provider, or set up email on Admin → Security so Gustwork can send sign-in links." };
    }
    case "approvals":
      if (f.planApprovals == null) return { done: false, detail: "Not chosen yet. Until you choose, every plan needs 1 approval once a second person joins." };
      return f.planApprovals > 0
        ? { done: true, detail: "Plans need a teammate's approval before an agent starts." }
        : { done: true, detail: "Plans go to an agent without waiting for approval." };
    case "invite": {
      if (f.people > 1) return { done: true, detail: `${plural(f.people, "person", "people")} in the organization.` };
      if (f.invites.pending > 0) return { done: true, detail: `${plural(f.invites.pending, "invitation")} sent.` };
      if (f.invites.link) return { done: true, detail: "The invite link is on." };
      return { done: false, detail: "Only you so far." };
    }
    case "workspace": {
      if (f.workspaces === 0) return { done: false, detail: "No workspaces yet." };
      const r = f.readiness;
      if (f.firstWorkspaceHidden) return { done: true, detail: `${plural(f.workspaces, "workspace")}.` };
      if (!r) return { done: true, detail: `${plural(f.workspaces, "workspace")}. Checking how ready the repository is for agents…` };
      const first = r.first ? ` Fix first: ${r.first.label} (${r.first.value}).` : "";
      return { done: true, detail: `${r.workspace} is ${LEVEL[r.level]} for agents.${first}` };
    }
    case "first_run":
      if (f.firstPr) return { done: true, detail: f.firstPr.url ? `Draft ${t.change} opened: ${f.firstPr.url}` : `Draft ${t.change} opened.` };
      if (f.latestRun && (f.latestRun.status === "queued" || f.latestRun.status === "running")) return { done: false, detail: `An agent is working on it. The draft ${t.change} appears here when it opens.` };
      if (f.latestRun && (f.latestRun.status === "failed" || f.latestRun.status === "needs_human")) return { done: false, detail: `The last run didn't open a ${t.change}. Open the run to see why, then try again.` };
      return { done: false, detail: `No ${t.changes} from Gustwork yet.` };
    case "integrations":
      return f.integrations > 0 ? { done: true, detail: `${plural(f.integrations, "integration")} connected.` } : { done: false, detail: "Nothing connected yet." };
  }
}

/**
 * Computes every step's state from live facts plus the steps someone chose to skip.
 * `seenDone` holds the steps an earlier, fully verified check saw done: a step that can't
 * be checked now (GitHub, outside Admin → Setup) falls back to it.
 */
/** The steps as this install's code host words them: "Connect GitLab", "merge request". */
export function setupStepsFor(host: CodeHostKind = "github"): readonly SetupStepInfo[] {
  if (host === "github") return SETUP_STEPS;
  if (isBitbucket(host)) {
    return SETUP_STEPS.map((s) => {
      if (s.id === "github") {
        const token = host === "bitbucket" ? "a workspace, project or repository access token" : "an HTTP access token";
        return { ...s, title: "Connect Bitbucket", description: `Paste ${token}. Gustwork clones, pushes and opens pull requests with it, and agents never see it.` };
      }
      if (s.id === "workspace") return { ...s, description: s.description.replace("the App can reach", "the token can reach") };
      // Bitbucket has no issues: work starts from Jira there.
      return { ...s, description: s.description.replace("GitHub issues", "Jira") };
    });
  }
  if (host === "azure-devops") {
    return SETUP_STEPS.map((s) => {
      if (s.id === "github") return { ...s, title: "Connect Azure DevOps", description: "Sign in with a service principal, a managed identity or a personal access token. Gustwork clones, pushes and opens pull requests with it, and agents never see it." };
      return { ...s, description: s.description.replace("GitHub issues", "Azure Boards work items") };
    });
  }
  return SETUP_STEPS.map((s) => {
    if (s.id === "github") return { ...s, title: "Connect GitLab", description: "Paste an access token. Gustwork clones, pushes and opens merge requests with it, and agents never see it." };
    return { ...s, description: s.description.replace("pull request", "merge request").replace("GitHub issues", "GitLab issues") };
  });
}

export function setupChecklist(facts: SetupFacts, skipped: ReadonlySet<SetupStepId> = new Set(), seenDone: ReadonlySet<SetupStepId> = new Set()): SetupChecklist {
  const all = setupStepsFor(facts.host);
  const verified = new Map(all.map((s) => [s.id, verify(s.id, facts)] as const));
  const isDone = (id: SetupStepId) => verified.get(id)!.done ?? seenDone.has(id);
  const steps: SetupStep[] = all.map((s) => {
    const v = verified.get(s.id)!;
    let state: SetupState;
    if (isDone(s.id)) state = "done";
    else if (skipped.has(s.id)) state = "skipped";
    else if (s.needs.some((n) => !isDone(n))) state = "waiting";
    else state = "todo";
    // "connect GitHub and add a model": lower-case each title's first letter only.
    const waitingOn = s.needs.filter((n) => !isDone(n)).map((n) => all.find((x) => x.id === n)!.title.replace(/^./, (c) => c.toLowerCase()));
    const detail = state === "waiting" ? `${v.detail} First: ${waitingOn.join(" and ")}.` : v.detail;
    return { ...s, state, detail, verified: v.done !== null };
  });
  const counted = steps.filter((s) => !s.optional);
  return {
    steps,
    next: steps.find((s) => s.state === "todo") ?? steps.find((s) => s.state === "waiting") ?? null,
    complete: counted.every((s) => s.state === "done" || s.state === "skipped"),
    done: counted.filter((s) => s.state === "done").length,
    total: counted.length,
  };
}

/** The steps to record as completed: done, and decided from live data (never from an earlier check or an unknown). */
export const completedSteps = (checklist: SetupChecklist): SetupStepId[] => checklist.steps.filter((s) => s.state === "done" && s.verified).map((s) => s.id);

/**
 * Whether setup is complete going only by what was recorded (the `setup_steps` rows): every step
 * that counts was seen done at some point, or skipped. One cheap read, for the app frame, which
 * renders for everyone on every refresh and only needs to know whether to keep Setup in view.
 * It can lag `setupChecklist`: a step is recorded when Home or Admin → Setup next shows the
 * checklist, and a step that came undone later (the only model was removed) still counts here.
 */
export const setupRecordedComplete = (rows: readonly { step: string; completedAt: unknown; skippedAt: unknown }[]): boolean => {
  const settled = new Set(rows.filter((r) => r.completedAt || r.skippedAt).map((r) => r.step));
  return SETUP_STEPS.filter((s) => !s.optional).every((s) => settled.has(s.id));
};

/** "12 min", "2 h 5 min", "3 days". */
export function formatDuration(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  return `${Math.round(h / 24)} days`;
}

// ── Models ──────────────────────────────────────────────────────────────────

export interface ProviderPreset {
  id: string;
  name: string;
  /** What the provider is: an API endpoint, or a cloud platform with fields of its own (provider-kinds.ts). */
  kind: ProviderKind;
  protocol: "anthropic" | "openai";
  baseUrl: string;
  /** Suggested models, comma separated, exactly as the provider names them. Empty: the person types them. */
  models: string;
  keyRequired: boolean;
  hint: string;
  available: boolean;
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "anthropic",
    kind: "api",
    name: "Anthropic",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com",
    models: "claude-sonnet-5-5, claude-opus-5-5",
    keyRequired: true,
    hint: "Create a key in the Claude Console under API keys.",
    available: true,
  },
  {
    id: "openai",
    kind: "api",
    name: "OpenAI",
    protocol: "openai",
    baseUrl: "https://api.openai.com/v1",
    models: "",
    keyRequired: true,
    hint: "Create a key under API keys in the OpenAI platform, and list the models your account can use.",
    available: true,
  },
  {
    id: "compatible",
    kind: "api",
    name: "OpenAI-compatible",
    protocol: "openai",
    baseUrl: "http://localhost:11434/v1",
    models: "",
    keyRequired: false,
    hint: "vLLM, Ollama, LM Studio or LiteLLM: the server URL ending in /v1. Agents need the server's Responses API. Leave the key empty if the server has none.",
    available: true,
  },
  {
    id: "bedrock",
    kind: "bedrock",
    name: "Amazon Bedrock",
    protocol: "anthropic",
    baseUrl: "",
    models: "",
    keyRequired: false,
    hint: "Claude models through your AWS account, with the worker's IAM role or an access key. List model or inference profile ids.",
    available: true,
  },
  {
    id: "vertex",
    kind: "vertex",
    name: "Google Vertex AI",
    protocol: "anthropic",
    baseUrl: "",
    models: "",
    keyRequired: false,
    hint: "Claude models through your Google Cloud project, with the worker's service account or a service account key. Gemini models work for reviews only.",
    available: true,
  },
  {
    id: "azure",
    kind: "azure_openai",
    name: "Azure OpenAI",
    protocol: "openai",
    baseUrl: "",
    models: "",
    keyRequired: false,
    hint: "Your Azure OpenAI resource, with the worker's Entra ID identity or an API key. List deployment names.",
    available: true,
  },
];

/**
 * Rough token use per run, before prompt caching (which usually cuts input cost a lot):
 * a plan reads part of the repository; an implementation is a long agent loop.
 */
const TYPICAL = {
  plan: { input: 200_000, output: 10_000 },
  implement: { input: 1_500_000, output: 30_000 },
  // review-pr: four reviewers (correctness, tests, security, api-design), each reading the diff and the files around it.
  review: { input: 4 * 60_000, output: 4 * 4_000 },
} as const;

export interface CostEstimate {
  model: string;
  plan: number;
  implement: number;
  /** One automatic review of a pull request (blueprints/review-pr.yaml). */
  review: number;
}

/** A rough cost per plan and per implementation run, or null when the model's price isn't known. */
export function estimateRunCost(model: string): CostEstimate | null {
  const p = DEFAULT_PRICES[model.trim()];
  if (!p) return null;
  const cost = (t: { input: number; output: number }) => (t.input * p.input + t.output * p.output) / 1_000_000;
  return { model: model.trim(), plan: cost(TYPICAL.plan), implement: cost(TYPICAL.implement), review: cost(TYPICAL.review) };
}

/** One plan, its hand-off and the automatic review of the pull request, in USD. Null when the model's price isn't known. */
export function handOffCost(model: string): number | null {
  const c = estimateRunCost(model);
  return c ? c.plan + c.implement + c.review : null;
}

/** Working days in a month, and plans handed off per person per working day, behind the suggested budget. */
export const BUDGET_WORKING_DAYS = 22;
export const BUDGET_HAND_OFFS_PER_DAY = 1;
/** Below this a budget's 80% alert fires after a handful of runs. */
export const MIN_SUGGESTED_BUDGET = 50;

/**
 * The monthly budget the setup step suggests: one plan and hand-off per person per working day on
 * `model`, at list prices before prompt caching, reviews included. That is the sizing guide's
 * "ten hand-offs a day, roughly $1,000 a month on Sonnet 5.5" scaled to the team
 * (docs/install/sizing-and-cost.md), rounded up to an amount people would type.
 * Null when the model's price isn't known (a self-hosted model, a name we have no price for).
 */
export function suggestMonthlyBudget(people: number, model: string | null | undefined): number | null {
  const each = model ? handOffCost(model) : null;
  if (each === null || !Number.isFinite(people)) return null;
  const raw = Math.max(1, Math.floor(people)) * BUDGET_HAND_OFFS_PER_DAY * BUDGET_WORKING_DAYS * each;
  const step = raw <= 100 ? 10 : raw <= 1000 ? 50 : raw <= 10_000 ? 500 : 5000;
  return Math.max(MIN_SUGGESTED_BUDGET, Math.ceil(raw / step) * step);
}

export const formatEstimate = (n: number) => (n < 0.01 ? "under $0.01" : n < 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(n < 10 ? 2 : 0)}`);

// ── First run ───────────────────────────────────────────────────────────────

/**
 * Small, low-risk tasks for the first hand-off that work on almost any codebase. When the
 * readiness report names a gate an agent can fix (setupReadiness().first.fix), the setup page
 * suggests that fix first and these come after it.
 */
export const STARTER_TASKS = [
  {
    id: "missing-test",
    title: "Add a missing test",
    instructions:
      "Find one small, pure function in this repository that has no test, and add a focused test for it using the test framework the repository already uses. Don't change the function itself. Keep the change under 100 lines.",
  },
  {
    id: "readme-run",
    title: "Document how to run the tests",
    instructions:
      "Check how this repository's tests are run (package scripts, Makefile, CI config). If the README doesn't explain it, add a short \"Running the tests\" section with the exact commands. Change nothing else.",
  },
  {
    id: "typos",
    title: "Fix typos in comments and docs",
    instructions:
      "Fix spelling mistakes and obvious typos in comments and Markdown documentation only. Don't touch code, identifiers or string literals that a program reads. Keep the change small.",
  },
] as const;
export type StarterTaskId = (typeof STARTER_TASKS)[number]["id"];

/** The plan a starter task is handed off as: short and explicit, so the agent stays in scope. */
export function starterPlan(task: (typeof STARTER_TASKS)[number]): string {
  return `# ${task.title}\n\nA first task, handed off from Gustwork's setup checklist to try the whole flow.\n\n## Task\n\n${task.instructions}\n\n## Done when\n\n- The change is small and limited to what the task asks.\n- Existing tests still pass.\n- A draft pull request explains what changed and why.\n`;
}
