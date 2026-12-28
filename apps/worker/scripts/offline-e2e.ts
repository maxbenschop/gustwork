/**
 * Drives one full run on an install with no route to the internet, for scripts/offline-e2e.sh
 * (docs/air-gapped.md). It runs in the worker image, inside the compose network, next to the
 * web app, the worker, Postgres and the stand-ins from scripts/offline-e2e/stubs.mjs: a GitHub
 * Enterprise Server with Gustwork's GitHub App installed on acme/demo, and a model server.
 *
 *   offline-e2e.ts prepare   before the worker starts: configure the install and hand off a plan
 *   offline-e2e.ts verify    once the worker runs: follow the run and check what everyone saw
 *
 * The run is a hand-off of a plan as one pull request (blueprint implement-plan): sandbox, clone
 * through the git gateway, agent, local checks, push, draft PR, CI, reviewers. The "agent" is a
 * custom harness that asks the model one question with curl, so no vendor CLI is involved.
 *
 * Wherever the product has an HTTP API this uses it, as the `gustwork` CLI would: the admin API
 * (docs/config-as-code.md) for the provider and the environment, /api/v1/handoffs to hand off,
 * /api/v1/runs to follow the run. Four things have no API and are done on the database, with the
 * helpers the web app itself uses; each says so where it happens.
 */
import { createHash } from "node:crypto";
import { connect } from "node:net";
import { createSession, installOrganization, SESSION_COOKIE } from "@gustwork/auth";
import { BLUEPRINT_SYNC_QUEUE } from "@gustwork/core";
import { apiTokens, environmentFiles, environments, orgDb, pullRequests, resolverDb, runs, sealSecret, users, workspaces } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { PgBoss } from "pg-boss";

const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; scripts/offline-e2e.sh sets it`);
  return value;
};
const WEB = process.env.GUSTWORK_E2E_WEB ?? "http://web:3000";
const WORKER = process.env.GUSTWORK_E2E_WORKER ?? "http://worker:9464";
const STUBS = process.env.GUSTWORK_E2E_STUBS_URL ?? "http://stubs:8080";
const TOKEN = need("GUSTWORK_E2E_TOKEN");
const OWNER = need("GUSTWORK_OWNER_EMAIL");
const MODEL = process.env.STUB_MODEL ?? "stub-model";
const PROVIDER = "Local model server";
const ENVIRONMENT = "offline";
const REPO = "acme/demo";
const NPMRC = `registry=${STUBS}/npm/\n`;
/** What the agent asks the model: how the model server tells the agent's call from the reviewers'. */
const AGENT_QUESTION = "offline agent";

let failed = 0;
const check = (label: string, pass: boolean, detail = "") => {
  if (!pass) failed++;
  console.log(`${pass ? "ok  " : "FAIL"} ${label}${pass || !detail ? "" : `\n     ${detail}`}`);
  return pass;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async <T>(seconds: number, probe: () => Promise<T | undefined | null | false>): Promise<T | undefined> => {
  for (const deadline = Date.now() + seconds * 1000; ; await sleep(1000)) {
    const value = await probe().catch(() => undefined);
    if (value) return value;
    if (Date.now() > deadline) return undefined;
  }
};
const status = (url: string, headers: Record<string, string> = {}) =>
  fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(30_000) }).then((r) => r.status, (e: unknown) => String(e));

/** The CLI's API (apps/web/app/api/v1), as the owner. */
async function api<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${WEB}/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) as T };
  } catch {
    return { status: res.status, body: text as T };
  }
}
/** An API call that must succeed for the rest to make sense. */
async function must<T>(what: string, method: string, path: string, body?: unknown): Promise<T> {
  const r = await api<T>(method, path, body);
  if (r.status >= 300) throw new Error(`${what}: ${method} /api/v1${path} answered ${r.status} ${JSON.stringify(r.body).slice(0, 500)}`);
  return r.body;
}

/** The install's only organization and a database handle scoped to it, as `gustwork auth link` gets them. */
async function organization() {
  const id = await until(60, () => installOrganization(resolverDb()));
  if (!id) throw new Error("Gustwork did not set itself up: no organization after a minute (GUSTWORK_OWNER_EMAIL)");
  const db = orgDb(id);
  const [owner] = await db.select().from(users).where(eq(users.email, OWNER));
  if (!owner) throw new Error(`no user ${OWNER} in the organization`);
  return { id, db, owner };
}

interface RunJson {
  id: string;
  status: string;
  blueprint: string;
  branch: string | null;
  prUrl: string | null;
  error: string | null;
  url: string;
  finishedAt: string | null;
  workspace: { id: string } | null;
  session: { id: string } | null;
}

async function prepare() {
  // 1. The network really has no way out: neither by name nor by address.
  const refused = (p: Promise<unknown>) => p.then(() => false, () => true);
  check("an outside name cannot be reached", await refused(fetch("https://example.com", { signal: AbortSignal.timeout(5000) })));
  check(
    "an outside address cannot be reached",
    await refused(
      new Promise<void>((resolve, reject) => {
        const s = connect({ host: "1.1.1.1", port: 443, timeout: 5000 }, () => (s.destroy(), resolve()));
        s.on("timeout", () => (s.destroy(), reject(new Error("timeout"))));
        s.on("error", reject);
      }),
    ),
  );

  // 2. The web app is up without it: live, ready (database and migrations), and serving pages.
  for (const path of ["/api/health/live", "/api/health/ready", "/api/health", "/sign-in"]) {
    const got = await status(`${WEB}${path}`);
    check(`web answers ${path}`, got === 200, `status ${got}`);
  }

  // 3. First-run setup happened on boot, from GUSTWORK_OWNER_EMAIL (.env.example, "First-run setup").
  const org = await organization();
  // No API: a CLI token comes from `gustwork login`, which a person approves in a browser. This
  // saves one for the owner the way that approval does (createApiToken in apps/web/lib/tokens.ts).
  await org.db.insert(apiTokens).values({ userId: org.owner.id, name: "offline-e2e", tokenHash: createHash("sha256").update(TOKEN).digest("hex"), scopes: ["read", "write", "admin"], expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) });
  const me = await api<{ user?: { email?: string }; email?: string }>("GET", "/me");
  check("the owner from GUSTWORK_OWNER_EMAIL can use the API", me.status === 200 && JSON.stringify(me.body).includes(OWNER), `${me.status} ${JSON.stringify(me.body).slice(0, 200)}`);

  // 4. The model provider and the environment, through the admin API. The environment allows no
  // hosts at all: a run may reach the model gateway and the git gateway, nothing else.
  await must("add the model provider", "PUT", `/admin/providers/${encodeURIComponent(PROVIDER)}`, {
    protocol: "openai",
    baseUrl: `${STUBS}/v1`,
    models: [MODEL],
    apiKey: { secretRef: "model-key" },
    secrets: { "model-key": need("STUB_MODEL_KEY") },
  });
  await must("add the environment", "PUT", `/admin/environments/${ENVIRONMENT}`, {
    image: need("GUSTWORK_SANDBOX_IMAGE"),
    allowedHosts: [],
    // No warm pool: this test runs one cold-started sandbox and removes everything afterwards.
    poolSize: 0,
    default: true,
  });
  const [environment] = await org.db.select().from(environments).where(eq(environments.name, ENVIRONMENT));
  if (!environment) throw new Error("the environment the admin API created is not in the database");
  check("the environment allows no hosts", Array.isArray(environment.allowedHosts) && environment.allowedHosts.length === 0, JSON.stringify(environment.allowedHosts));
  // No API: config files are only in Admin → Environments (setEnvironmentFiles in apps/web/app/actions.ts).
  // Stored the same way: one row per file, the content sealed with the organization's key.
  await org.db.insert(environmentFiles).values({ environmentId: environment.id, path: "~/.npmrc", contentEnc: await sealSecret(org.db, org.id, NPMRC) });

  // 5. A workspace for the repository on the internal forge. No API: workspaces are created in the
  // web app (createWorkspace in apps/web/app/actions.ts), which also asks a worker to read the
  // repository's own blueprints; so does this.
  const [workspace] = await org.db.insert(workspaces).values({ name: "Offline demo", repo: REPO, baseBranch: "main", createdBy: org.owner.id }).returning();
  const boss = new PgBoss(need("DATABASE_URL"));
  boss.on("error", (err) => console.error("[pg-boss]", err));
  await boss.start();
  await boss.createQueue(BLUEPRINT_SYNC_QUEUE, { policy: "stately" }).catch(() => {});
  await boss.send(BLUEPRINT_SYNC_QUEUE, { workspaceId: workspace!.id, organizationId: org.id }, { singletonKey: workspace!.id });
  await boss.stop({ graceful: false });

  // 6. Hand off a plan as one pull request, as `gustwork handoff plan.md` does.
  const handoff = await api<{ run: RunJson | null; blocked?: string }>("POST", "/handoffs", {
    workspace: REPO,
    plan: "# Add a note\n\nWrite NOTES.md saying how this change was made.",
    title: "Add a note",
    stack: false,
    model: MODEL,
    environment: environment.id,
  });
  const run = handoff.body.run;
  if (!check("the plan was handed off through the API", handoff.status === 201 && !!run, `${handoff.status} ${JSON.stringify(handoff.body).slice(0, 500)}`) || !run) return;
  check("the hand-off is the single pull request blueprint", run.blueprint === "implement-plan", run.blueprint);

  // No API: /api/v1/handoffs always uses the default harness (the Codex CLI for an OpenAI-compatible
  // provider); only the hand-off form in the web app takes another one. The worker is not running
  // yet (scripts/offline-e2e.sh starts it after this), so the queued run still has to pick its agent.
  const agent = [
    `curl -fsS -H 'content-type: application/json' -H "authorization: Bearer $GUSTWORK_API_KEY"`,
    `-d "{\\"model\\":\\"$GUSTWORK_MODEL\\",\\"messages\\":[{\\"role\\":\\"user\\",\\"content\\":\\"${AGENT_QUESTION}\\"}]}"`,
    `"$GUSTWORK_BASE_URL/chat/completions" -o /tmp/answer.json`,
    `&& jq -r '.choices[0].message.content' /tmp/answer.json > NOTES.md`,
    // Proof that the environment's config file reached the sandbox.
    `&& cp ~/.npmrc npmrc.txt`,
  ].join(" ");
  const patched = await org.db.update(runs).set({ harness: `custom:${agent}` }).where(eq(runs.id, run.id)).returning({ status: runs.status });
  check("the run waits for a worker", patched[0]?.status === "queued", `status ${patched[0]?.status}`);
}

interface StubState {
  requests: string[];
  unknown: string[];
  unauthorized: string[];
  tokensMinted: { repositories: string[] | null; permissions: Record<string, string> | null }[];
  pulls: { number: number; head: string; base: string; draft: boolean; title: string }[];
  reviews: { pr: number; body: string; comments?: unknown[] }[];
  checks: string[];
  statuses: string[];
  chat: { model: string; reviewer: boolean; user: string }[];
  git: string[];
  branches: string[];
  files: Record<string, string[]>;
  bot: string;
}
const stubState = async () => (await (await fetch(`${STUBS}/_state`)).json()) as StubState;

async function verify() {
  const ready = await until(120, async () => (await status(`${WORKER}/health/ready`)) === 200);
  check("the worker is ready (database, migrations, sandboxes, queue)", !!ready, `status ${await status(`${WORKER}/health/ready`)}`);

  // 1. The run, followed the way `gustwork watch` follows it.
  const mine = await must<RunJson[]>("list runs", "GET", "/runs");
  const queued = mine[0];
  if (!queued) throw new Error("the API lists no run: did `prepare` hand one off?");
  type RunEvent = { type: string; [key: string]: unknown };
  const events: RunEvent[] = [];
  let after = 0;
  let run = queued;
  for (const deadline = Date.now() + 8 * 60_000; Date.now() < deadline; await sleep(1000)) {
    const detail = await must<{ run: RunJson; events: { id: number; event: RunEvent }[] }>("follow the run", "GET", `/runs/${queued.id}?after=${after}`);
    run = detail.run;
    for (const e of detail.events) (events.push(e.event), (after = Math.max(after, e.id)));
    if (run.finishedAt && detail.events.length === 0) break;
  }
  const succeeded = check("the run succeeded", run.status === "succeeded", `status ${run.status}: ${run.error ?? "no error recorded"}`);
  if (!succeeded) for (const e of events) console.log(`     ${JSON.stringify(e).slice(0, 400)}`);
  const blocked = events.filter((e) => e.type === "egress.blocked");
  check("the sandbox tried no host outside the network", blocked.length === 0, JSON.stringify(blocked));
  const localChecks = events.filter((e) => e.type === "check.finished");
  check("the repository's local checks ran in the sandbox and passed", localChecks.length > 0 && localChecks.every((e) => e.ok === true), JSON.stringify(localChecks));
  const branch = run.branch ?? "";

  // 2. What the forge and the model server saw.
  let state = await stubState();
  const pull = state.pulls.find((p) => p.head === branch);
  check("a draft pull request was opened on the internal forge", !!pull && pull.base === "main" && pull.draft === true, JSON.stringify(state.pulls));
  check("the run links to that pull request", !!pull && run.prUrl === `${STUBS}/${REPO}/pull/${pull.number}`, String(run.prUrl));
  check("the run's branch was pushed through the git gateway", state.branches.includes(branch) && state.git.some((g) => g.includes("git-receive-pack")), `${state.branches.join(", ")} | ${state.git.join(", ")}`);
  check("the agent's change is on the branch", !!state.files[branch]?.includes("NOTES.md"), JSON.stringify(state.files[branch]));
  check("CI status was read from the forge: check runs and commit statuses", state.checks.length > 0 && state.statuses.length > 0, `${state.checks.length} check-run reads, ${state.statuses.length} status reads`);
  check("run tokens asked to read commit statuses", state.tokensMinted.some((t) => t.permissions?.statuses === "read"), JSON.stringify(state.tokensMinted));
  const review = state.reviews.find((r) => r.pr === pull?.number);
  check("the reviewers' review was posted, with a line comment", !!review && review.body.includes("Gustwork review") && (review.comments?.length ?? 0) > 0, JSON.stringify(state.reviews).slice(0, 300));
  check("the agent reached the model server from the sandbox, through the model gateway", state.chat.some((c) => !c.reviewer && c.user === AGENT_QUESTION && c.model === MODEL), JSON.stringify(state.chat));
  const reviewers = state.chat.filter((c) => c.reviewer).length;
  check("the reviewers reached the model server", reviewers === 3, `${reviewers} reviewer calls`);
  // The model server refuses any key but the provider's, and a sandbox only ever holds its run's own key.
  check("Gustwork acted as its GitHub App: tokens for this repository only", state.tokensMinted.length > 0 && state.tokensMinted.every((t) => t.repositories === null || t.repositories.join() === "demo"), JSON.stringify(state.tokensMinted));
  const npmrc = state.files[branch]?.includes("npmrc.txt")
    ? ((await (await fetch(`${STUBS}/_file?ref=${encodeURIComponent(branch)}&path=npmrc.txt`)).json()) as { content: string }).content
    : "";
  check("the environment's ~/.npmrc was written into the sandbox", npmrc === NPMRC, JSON.stringify(npmrc));

  // 3. The worker's timers keep talking to the forge after the run: the review inbox syncs the pull
  // request every minute.
  const org = await organization();
  const synced = await until(150, async () => (await org.db.select().from(pullRequests).where(eq(pullRequests.repo, REPO)))[0]?.syncedAt);
  const [inbox] = await org.db.select().from(pullRequests).where(eq(pullRequests.repo, REPO));
  check("the review inbox synced the pull request from the forge", !!synced && !inbox?.syncError, `synced ${String(inbox?.syncedAt)}, error ${String(inbox?.syncError)}`);

  // 4. Pages a signed-in person opens, rendered by the server. No API: signing in takes a browser
  // (a sign-in link ends in a form). This starts a session the way signing in does (lib/auth.ts).
  const session = await createSession(org.db, org.owner.id, { method: "email_link", userAgent: "offline-e2e" });
  const cookie = { cookie: `${SESSION_COOKIE}=${session.token}` };
  const pages = ["/", "/runs", "/reviews", "/admin/setup", "/admin/models", "/admin/environments", "/admin/system"];
  if (run.workspace && run.session) pages.push(`/w/${run.workspace.id}/s/${run.session.id}`);
  for (const path of pages) {
    const got = await status(`${WEB}${path}`, cookie);
    check(`web serves ${path}`, got === 200, `status ${got}`);
  }

  // 5. Everything asked of the forge and the model server, here and by the pages above, was
  // something they could answer and carried a credential they accept.
  state = await stubState();
  check("every request to the forge and the model server carried Gustwork's credential", state.unauthorized.length === 0, state.unauthorized.join(", "));
  check("the forge and the model server knew every request", state.unknown.length === 0, state.unknown.join(", "));
  console.log("\nRequests to the internal forge and model server:");
  const counts = new Map<string, number>();
  for (const r of state.requests) {
    // Ids, commit ids and branch names differ per run.
    const key = r.replace(/[0-9a-f]{40}/g, "<sha>").replace(/\/pulls\/\d+/g, "/pulls/<n>").replace(/\/branches\/.+$/, "/branches/<branch>");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const [request, n] of [...counts].sort()) console.log(`  ${String(n).padStart(3)}  ${request}`);
}

const phase = process.argv[2];
if (phase !== "prepare" && phase !== "verify") {
  console.error("Usage: offline-e2e.ts prepare|verify");
  process.exit(2);
}
await (phase === "prepare" ? prepare() : verify()).catch((err: unknown) => {
  failed++;
  console.log(`FAIL ${phase} could not finish\n     ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
});
if (failed) console.log(`\n${failed} check(s) failed`);
else if (phase === "verify") console.log("\nGustwork ran end to end with no route to the internet.");
process.exit(failed ? 1 : 0);
