import { CLOUD_SCOPES } from "@gustwork/forge-bitbucket";
import { READINESS_FIX_TITLE, STARTER_TASKS, codeHostTerms, daysLeft, handOffCost, formatDuration, isBitbucket, setupStepsFor, type CodeHostKind, type SetupStep } from "@gustwork/core";
import { decryptSecret, isHosted, organizationInstallations, providers, teams, trialOf, workspaces } from "@gustwork/db";
import { APP_EVENTS, installAppUrl, unreachableFromGitHub } from "@gustwork/forge-github";
import { unpricedModels } from "@gustwork/gateway/pricing";
import { asc, desc, eq } from "drizzle-orm";
import { Check, Circle, CircleCheck, CircleDashed, CircleMinus, ExternalLink, Lock, Sparkles } from "lucide-react";
import { cookies, headers } from "next/headers";
import Link from "next/link";
import { createWorkspace, startReadinessFix } from "@/app/actions";
import { AutoReviewChoice } from "@/components/AutoReviewChoice";
import { ActionForm, SubmitButton } from "@/components/forms";
import { ModelSelect } from "@/components/ModelSelect";
import { PageHeader } from "@/components/PageHeader";
import { ReadinessBadge } from "@/components/Readiness";
import { Badge } from "@/components/StatusPill";
import { BudgetSetup } from "@/components/setup/BudgetSetup";
import { LastDelivery, WebhookFeatures, deliverySummary } from "@/components/setup/WebhookFeatures";
import { ProviderSetup } from "@/components/setup/ProviderSetup";
import { inVisibleWorkspaces } from "@/lib/access";
import { currentUser, denial } from "@/lib/auth";
import { db } from "@/lib/db";
import { bitbucketWebhookUrl } from "@/lib/bitbucket-webhooks";
import { azureDevOpsConnection, bitbucketConnection, codeHost, codeHostKinds, gitlabConnection, repoField, storedAzureDevOps, storedBitbucket, storedGitLab } from "@/lib/code-host";
import { azureDevOpsWebhookUrl } from "@/lib/azure-devops-webhooks";
import { githubConnection, storedGitHubApp } from "@/lib/github";
import { githubDeliveryMode } from "@/lib/github-poll";
import { appSettingsPage } from "@/lib/github-webhook";
import { gitlabWebhookUrl } from "@/lib/gitlab-webhooks";
import type { FoundInstallations } from "@/lib/github-claim";
import { APPROVAL_COOKIE, FOUND_COOKIE } from "@/lib/github-hosted";
import { modelOptions } from "@/lib/policy";
import { STEP_PERMISSION, hostRepos, loadSetup, recordCompletions } from "@/lib/setup";
import { TRIAL_NOTICES } from "@/lib/trial";
import { ownership } from "@/lib/units";
import { addGitHubWebhook, disconnectAzureDevOps, disconnectBitbucket, disconnectGitHub, disconnectGitLab, releaseGitHubInstallation, reopenSetupStep, setPlanApprovals, setSetupHidden, skipSetupStep, startFirstRun } from "./actions";

export const metadata = { title: "Set up Gustwork" };

const NOTICES: Record<string, string> = {
  ...TRIAL_NOTICES,
  "github-installed": "The App is installed. Pick a repository for your first workspace below.",
  "github-updated": "The App's repositories were updated.",
  "github-claimed": "GitHub is connected. Pick a repository for your first workspace below.",
  "github-already": "That installation was already connected to this organization.",
  "github-needs-owner": "Only an owner of that GitHub account can connect its installation. Send them the link below.",
  "github-requested": "GitHub asked an owner of that account to approve the App. Once they have, press Connect GitHub again.",
  "github-found": "These installations of the Gustwork GitHub App are on accounts you own on GitHub and not connected to any Gustwork organization yet. Connect one below.",
  "github-none-found": "GitHub didn't show any unconnected installation of the Gustwork GitHub App on an account you own. Install it with Connect GitHub, or ask an owner of the account.",
  "gitlab-connected": "GitLab is connected. Pick a project for your first workspace below.",
  "gitlab-disconnected": "GitLab is disconnected. Runs can't clone or open merge requests until a code host is connected again.",
  "bitbucket-connected": "Bitbucket is connected. Pick a repository for your first workspace below.",
  "bitbucket-disconnected": "Bitbucket is disconnected. Runs can't clone or open pull requests until a code host is connected again.",
  "azure-devops-connected": "Azure DevOps is connected. Pick a repository for your first workspace below.",
  "azure-devops-disconnected": "Azure DevOps is disconnected. Runs can't clone or open pull requests until a code host is connected again.",
  "github-released": "Gustwork let go of that installation. Workspaces on its repositories are paused.",
};

export default async function SetupPage({ searchParams }: { searchParams: Promise<{ error?: string; notice?: string; host?: string }> }) {
  const sp = await searchParams;
  const setup = await loadSetup(true);
  await recordCompletions(setup.org.id, setup.checklist);
  const { checklist, org, facts } = setup;
  // "Connect GitLab instead" (or Bitbucket, or Azure DevOps) is open and nothing is connected yet: the page words itself for that host, like the form it shows.
  const chosen = sp.host === "gitlab" || sp.host === "bitbucket" || sp.host === "azure-devops" ? sp.host : null;
  const choosing = chosen && setup.host === "github" && !isHosted() && checklist.steps.some((s) => s.id === "github" && s.state === "todo" && facts.github === "none") ? chosen : null;
  const terms = codeHostTerms(choosing ?? setup.host);
  const chosenStep = choosing ? setupStepsFor(choosing).find((s) => s.id === "github")! : null;
  const denials = Object.fromEntries(await Promise.all(checklist.steps.map(async (s) => [s.id, await denial(STEP_PERMISSION[s.id])] as const)));
  const canHide = !(await denial("manage_members"));
  const firstPrAfter = facts.firstPr ? formatDuration(facts.firstPr.at.getTime() - org.createdAt.getTime()) : null;

  return (
    <div className="page page-read">
      <PageHeader
        kicker="Admin"
        title="Set up Gustwork"
        description={`From ${terms.name} to your first draft ${terms.change}. Each step checks itself.`}
        actions={
          canHide && (
            <form action={setSetupHidden.bind(null, !org.setupHiddenAt)}>
              <button className="btn">{org.setupHiddenAt ? "Show on Home" : "Hide from Home"}</button>
            </form>
          )
        }
      />

      {sp.error && (
        <div className="banner" data-tone="bad" role="alert">
          <CircleMinus size={18} />
          <div>
            <strong>That didn't work</strong>
            {sp.error}
          </div>
        </div>
      )}
      {sp.notice && NOTICES[sp.notice] && (
        <div className="banner" data-tone="ok" role="status">
          <CircleCheck size={18} />
          <div>{NOTICES[sp.notice]}</div>
        </div>
      )}

      <div className="setup-progress">
        <div className="setup-bar" role="progressbar" aria-valuemin={0} aria-valuemax={checklist.total} aria-valuenow={checklist.done} aria-label="Setup progress">
          <span style={{ width: `${(100 * checklist.done) / checklist.total}%` }} />
        </div>
        <strong>{checklist.complete ? "Setup is complete." : `${checklist.done} of ${checklist.total} required steps done`}</strong>
        {firstPrAfter && <span className="faint">First draft {terms.change} {firstPrAfter} after Gustwork first started.</span>}
      </div>

      {isHosted() && <TrialCard denied={denials.github ?? null} />}

      <ol className="setup-steps">
        {checklist.steps.map((step, i) => (
          <StepCard key={step.id} step={chosenStep && step.id === "github" ? { ...step, title: chosenStep.title, description: chosenStep.description, detail: `Runs can't clone or open ${terms.changes} until ${terms.name} is connected.` } : step} n={i + 1} current={checklist.next?.id === step.id} denied={denials[step.id] ?? null} beta={step.id === "github" && BETA_HOSTS.has(hostFamily(choosing ?? setup.host))}>
            {step.id === "github" && <GitHubStep chosen={chosen} asked={sp.host ?? null} />}
            {step.id === "model" && <ModelStep />}
            {step.id === "budget" && <BudgetStep />}
            {step.id === "sign_in" && <SignInStep />}
            {step.id === "approvals" && <ApprovalsStep chosen={facts.planApprovals} />}
            {step.id === "invite" && <InviteStep />}
            {step.id === "workspace" && <WorkspaceStep />}
            {step.id === "first_run" && <FirstRunStep />}
            {step.id === "integrations" && <IntegrationsStep />}
          </StepCard>
        ))}
      </ol>
    </div>
  );
}

/**
 * Hosted: the trial (HALL-56). Nothing runs until an owner proves a GitHub account, and one GitHub
 * account starts one trial, so signing up again with a new email doesn't give a fresh one.
 */
async function TrialCard({ denied }: { denied: string | null }) {
  const trial = await trialOf(db);
  return (
    <section id="trial" className="setup-step" data-state={trial ? "done" : "todo"} data-current={!trial || undefined} style={{ marginBottom: 16 }}>
      <div className="setup-step-head">
        {trial ? ICONS.done : ICONS.todo}
        <div className="grow">
          <h2 className="setup-step-title">Start your trial</h2>
          {trial ? (
            <p className="muted">
              Started {trial.startedAt.toLocaleDateString("en", { day: "numeric", month: "long", year: "numeric" })} with the GitHub account <strong>@{trial.githubLogin}</strong>.
            </p>
          ) : (
            <p className="muted">
              Gustwork starts runs once an owner verifies their GitHub account. Each GitHub account can start one trial. Gustwork only reads your account&apos;s id and username, and keeps no access to it.
            </p>
          )}
        </div>
        <span className="badge" data-tone={trial ? "ok" : "info"}>
          {trial ? "Started" : "To do"}
        </span>
      </div>
      {!trial && (
        <div className="setup-step-body">
          {denied ? (
            <p className="muted row">
              <Lock size={14} /> {denied}
            </p>
          ) : (
            <form method="post" action="/admin/setup/trial/start">
              <button className="btn btn-md btn-primary">Verify GitHub account</button>
            </form>
          )}
        </div>
      )}
    </section>
  );
}

const ICONS = {
  done: <CircleCheck size={20} color="var(--ok-fg)" />,
  skipped: <CircleMinus size={20} color="var(--text-4)" />,
  todo: <Circle size={20} color="var(--signal)" />,
  waiting: <CircleDashed size={20} color="var(--text-4)" />,
};
const LABEL = { done: "Done", skipped: "Skipped", todo: "To do", waiting: "Waiting" };
const TONE = { done: "ok", skipped: "neutral", todo: "info", waiting: "neutral" };

/** One step: what it is, whether it's verified, and its form while it's open. */
function StepCard({ step, n, current, denied, beta, children }: { step: SetupStep; n: number; current: boolean; denied: string | null; beta: boolean; children: React.ReactNode }) {
  const open = step.state === "todo" || step.state === "waiting" || (step.state === "done" && ["github", "approvals", "workspace", "first_run"].includes(step.id));
  return (
    <li id={step.id} className="setup-step" data-state={step.state} data-current={current || undefined}>
      <div className="setup-step-head">
        {ICONS[step.state]}
        <div className="grow">
          <h2 className="setup-step-title">
            <span className="faint">{n}.</span> {step.title}
            {step.optional && <span className="faint"> (optional)</span>} {beta && <Badge tone="neutral">Beta</Badge>}
          </h2>
          <p className="muted">{step.description}</p>
          <p className="setup-detail">{step.detail}</p>
        </div>
        <span className="badge" data-tone={TONE[step.state]}>
          {LABEL[step.state]}
        </span>
      </div>
      {open && (
        <div className="setup-step-body">
          {denied ? (
            <p className="muted row">
              <Lock size={14} /> {denied}
            </p>
          ) : (
            children
          )}
        </div>
      )}
      {!denied && step.state !== "done" && (
        <div className="setup-step-foot">
          {step.state === "skipped" ? (
            <form action={reopenSetupStep.bind(null, step.id)}>
              <button className="btn btn-ghost">Reopen this step</button>
            </form>
          ) : (
            <form action={skipSetupStep.bind(null, step.id)}>
              <button className="btn btn-ghost">Skip for now</button>
            </form>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * Hosted (HALL-50): one public GitHub App. "Connect GitHub" installs it (or changes an existing
 * installation's repositories) and claims the installation for this organization, which only an
 * owner of the GitHub account can do; anyone else gets a link to send to an owner. "Find
 * installations" (HALL-61) offers installations made outside that flow, once the admin has proved
 * on GitHub that they own the account.
 */
async function HostedGitHubStep() {
  const { repos, reposError } = await loadSetup(true);
  const installations = await organizationInstallations(db);
  const me = await currentUser();
  let found: FoundInstallations | null = null;
  try {
    const raw = (await cookies()).get(FOUND_COOKIE)?.value;
    found = raw ? (JSON.parse(decryptSecret(raw)) as FoundInstallations) : null;
  } catch {
    found = null;
  }
  // Only the admin who proved it, in this organization, while it is fresh; the pick route checks again.
  const claimable =
    found && me && found.userId === me.id && found.organizationId === me.organizationId && found.expiresAt > Date.now()
      ? found.installations.filter((f) => !installations.some((i) => i.installationId === f.installationId))
      : [];
  let approval: { link: string; account: string } | null = null;
  try {
    const raw = (await cookies()).get(APPROVAL_COOKIE)?.value;
    approval = raw ? (JSON.parse(decryptSecret(raw)) as { link: string; account: string }) : null;
  } catch {
    approval = null;
  }
  return (
    <div className="stack" style={{ gap: 12 }}>
      {installations.length > 0 ? (
        <ul className="stack" style={{ gap: 6 }}>
          {installations.map((i) => (
            <li key={i.installationId} className="row">
              <span className="grow">
                <strong>{i.account}</strong>{" "}
                <span className="muted">
                  {i.accountType === "User" ? "personal account" : "organization"}
                  {i.claimedByGithubLogin && `, connected by @${i.claimedByGithubLogin}`}
                  {i.suspendedAt && " (suspended on GitHub: no runs until it is unsuspended)"}
                </span>
              </span>
              <form action={releaseGitHubInstallation.bind(null, i.installationId)}>
                <button className="btn btn-ghost">Let go</button>
              </form>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">
          Install the Gustwork GitHub App on your GitHub organization or account. Only an owner of that GitHub account can connect it to Gustwork; if that isn&apos;t you, Gustwork gives you a link to send
          them.
        </p>
      )}
      {approval && (
        <div className="banner" data-tone="info" role="status">
          <div>
            Send this link to an owner of <strong>{approval.account}</strong> on GitHub. It works once, for this organization only:
            <input className="input code" readOnly value={approval.link} aria-label="Approval link" style={{ marginTop: 6 }} />
          </div>
        </div>
      )}
      {claimable.length > 0 && found && (
        <div className="stack" style={{ gap: 6 }}>
          <p className="muted">Installations on accounts you own on GitHub (signed in as @{found.github.login}):</p>
          <ul className="stack" style={{ gap: 6 }}>
            {claimable.map((c) => (
              <li key={c.installationId} className="row">
                <span className="grow">
                  <strong>{c.account.login}</strong> <span className="muted">{c.account.type === "User" ? "personal account" : "organization"}</span>
                </span>
                <form method="post" action="/admin/setup/github/pick">
                  <input type="hidden" name="installationId" value={c.installationId} />
                  <button className="btn btn-primary">Connect</button>
                </form>
              </li>
            ))}
          </ul>
        </div>
      )}
      {reposError && <p className="setup-error">{reposError}</p>}
      {repos && repos.length > 0 && <p className="muted">Repositories: {repos.slice(0, 8).map((r) => r.fullName).join(", ")}{repos.length > 8 && `, and ${repos.length - 8} more`}.</p>}
      <form method="post" action="/admin/setup/github/connect" className="row">
        <button className={`btn btn-md${installations.length ? "" : " btn-primary"}`}>{installations.length ? "Connect another account or change repositories" : "Connect GitHub"}</button>
      </form>
      <form method="post" action="/admin/setup/github/find" className="row">
        <button className="btn btn-ghost">Already installed on GitHub? Find installations</button>
      </form>
    </div>
  );
}

/**
 * The code host step: the install's default host, then its other hosts and "Connect another code
 * host" (gustwork#212). `chosen`: the person chose "Connect GitLab instead" (or Bitbucket, or Azure
 * DevOps), before anything says which host this install uses. `asked`: the `host` in the address,
 * which opens that host's form under the other hosts once the default is connected.
 */
async function GitHubStep({ chosen, asked }: { chosen: "gitlab" | "bitbucket" | "azure-devops" | null; asked: string | null }) {
  if (isHosted()) return <HostedGitHubStep />;
  const { host, conn } = await loadSetup(true);
  const row = await storedGitHubApp();
  const first =
    host === "gitlab" || (chosen === "gitlab" && !conn && !row) ? (
      <GitLabStep />
    ) : isBitbucket(host) || (chosen === "bitbucket" && !conn && !row) ? (
      <BitbucketStep />
    ) : host === "azure-devops" || (chosen === "azure-devops" && !conn && !row) ? (
      <AzureDevOpsStep />
    ) : (
      <GitHubAppStep />
    );
  return (
    <div className="stack" style={{ gap: 20 }}>
      {first}
      <OtherCodeHosts asked={asked} />
    </div>
  );
}

const HOST_LABELS: Record<"github" | "gitlab" | "bitbucket" | "azure-devops", string> = { github: "GitHub", gitlab: "GitLab", bitbucket: "Bitbucket", "azure-devops": "Azure DevOps" };
const hostFamily = (kind: CodeHostKind) => (isBitbucket(kind) ? "bitbucket" : kind);

/** Hosts no full run has worked against for real yet. docs/code-hosts.md says what beta means (gustwork#397). */
const BETA_HOSTS: ReadonlySet<keyof typeof HOST_LABELS> = new Set(["gitlab", "bitbucket", "azure-devops"] as const);

/**
 * The install's other code hosts (gustwork#212), each with its own step, and "Connect another code
 * host" for the ones not connected yet. Shown once the default host is connected: until then the
 * step above is the one to finish.
 */
async function OtherCodeHosts({ asked }: { asked: string | null }) {
  const kinds = await codeHostKinds();
  if (!(await codeHost(kinds[0])).connected) return null;
  const connected = new Set(kinds.map(hostFamily));
  const others = kinds.slice(1).map(hostFamily);
  const open = (Object.keys(HOST_LABELS) as (keyof typeof HOST_LABELS)[]).find((k) => k === asked && !connected.has(k)) ?? null;
  const notYet = (Object.keys(HOST_LABELS) as (keyof typeof HOST_LABELS)[]).filter((k) => !connected.has(k));
  const step = (kind: keyof typeof HOST_LABELS, another: boolean) =>
    kind === "gitlab" ? <GitLabStep another={another} /> : kind === "bitbucket" ? <BitbucketStep another={another} /> : kind === "azure-devops" ? <AzureDevOpsStep another={another} /> : <GitHubAppStep another={another} />;
  return (
    <section id="code-hosts" className="stack setup-hosts" style={{ gap: 16 }} aria-labelledby={others.length > 0 || open ? "code-hosts-title" : undefined} aria-label={others.length > 0 || open ? undefined : "Other code hosts"}>
      {(others.length > 0 || open) && (
        <h3 id="code-hosts-title" className="setup-subhead">
          Other code hosts
        </h3>
      )}
      {others.map((kind) => (
        <div key={kind} className="stack" style={{ gap: 8 }}>
          <div className="row">
            <strong>{HOST_LABELS[kind]}</strong>
            {BETA_HOSTS.has(kind) && <Badge tone="neutral">Beta</Badge>}
          </div>
          {step(kind, true)}
        </div>
      ))}
      {open ? (
        <div className="stack" style={{ gap: 8 }}>
          <div className="row">
            <strong>Connect {HOST_LABELS[open]}</strong>
            {BETA_HOSTS.has(open) && <Badge tone="neutral">Beta</Badge>}
          </div>
          {step(open, true)}
        </div>
      ) : (
        notYet.length > 0 && (
          <details>
            <summary className="link">Connect another code host</summary>
            <p className="hint" style={{ marginTop: 8 }}>
              For code on more than one host. Each workspace is on one host, chosen when it is made; the ones you have now stay on {HOST_LABELS[hostFamily(kinds[0]!)]}.
            </p>
            <div className="row" style={{ marginTop: 8 }}>
              {notYet.map((k) => (
                <Link key={k} href={`/admin/setup?host=${k}#code-hosts`} className="btn btn-md">
                  {HOST_LABELS[k]}
                </Link>
              ))}
            </div>
          </details>
        )
      )}
    </section>
  );
}

/** The install guide's section on running Gustwork where GitHub can't reach it (HALL-148). */
const LAPTOP_GUIDE = "https://github.com/maxbenschop/gustwork/blob/main/docs/install.md#trying-gustwork-on-a-laptop";

/**
 * Which GitHub features run without webhooks, and "Add webhook" once Gustwork has a public address
 * (HALL-148). Nothing while GitHub delivers webhooks.
 */
async function GitHubWebhooks() {
  const delivery = await githubDeliveryMode();
  if (!delivery || delivery.mode === "webhooks") return null;
  const { org } = await loadSetup();
  const address = (org.baseUrl || process.env.GUSTWORK_URL || "").replace(/\/+$/, "");
  const reachable = Boolean(address) && !unreachableFromGitHub(address);
  const settings = delivery.waiting ? await appSettingsPage() : null;
  return (
    <section className="stack" style={{ gap: 8 }} aria-labelledby="github-webhooks-title">
      <h3 id="github-webhooks-title" className="setup-subhead">
        Webhooks
      </h3>
      {delivery.waiting && APP_EVENTS.every((e) => delivery.subscribed.includes(e)) ? (
        <p>
          GitHub hasn&apos;t delivered a webhook yet
          {delivery.pollMinutes !== null && `, so Gustwork checks GitHub every ${delivery.pollMinutes} minute${delivery.pollMinutes === 1 ? "" : "s"} until it does`}. If nothing arrives, check on GitHub that the App&apos;s webhook is{" "}
          <strong>Active</strong>.{" "}
          {settings && (
            <a href={settings} className="link" target="_blank" rel="noreferrer">
              Open the App&apos;s settings <ExternalLink size={12} />
            </a>
          )}
        </p>
      ) : delivery.waiting ? (
        <p>
          Webhook added. On GitHub, open the App&apos;s settings, tick <strong>Active</strong>, subscribe to the events{" "}
          {APP_EVENTS.map((e, i) => (
            <span key={e}>
              {i > 0 && ", "}
              <code>{e}</code>
            </span>
          ))}{" "}
          and save. Each feature shows as on once GitHub delivers its events.{" "}
          {settings && (
            <a href={settings} className="link" target="_blank" rel="noreferrer">
              Open the App&apos;s settings <ExternalLink size={12} />
            </a>
          )}
        </p>
      ) : (
        <p className="muted">{deliverySummary(delivery, address)}</p>
      )}
      <WebhookFeatures delivery={delivery} labelledBy="github-webhooks-title" />
      <LastDelivery delivery={delivery} />
      {delivery.canAdd &&
        (reachable ? (
          <ActionForm action={addGitHubWebhook} success="Webhook added. Finish on GitHub." className="row">
            <SubmitButton className="btn btn-md" pendingLabel="Adding…">
              {delivery.waiting ? "Add webhook again" : "Add webhook"}
            </SubmitButton>
            <span className="hint">
              Sends GitHub&apos;s events to <code>{address}/api/webhooks/github</code>.
            </span>
          </ActionForm>
        ) : (
          <p className="hint">
            To turn everything on, run a tunnel to Gustwork, save its URL as Gustwork&apos;s address under{" "}
            <Link href="/admin/security" className="link">
              Security
            </Link>
            , then come back here to add the webhook. The{" "}
            <a href={LAPTOP_GUIDE} className="link" target="_blank" rel="noreferrer">
              install guide <ExternalLink size={12} />
            </a>{" "}
            has the steps.
          </p>
        ))}
    </section>
  );
}

/** GitHub with the App: the default host, or one of several (`another`, gustwork#212). */
async function GitHubAppStep({ another = false }: { another?: boolean }) {
  const conn = await githubConnection();
  const row = await storedGitHubApp();
  const { repos, error: reposError } = await hostRepos("github");
  if (conn?.kind === "app" && conn.source === "env") {
    return (
      <p className="muted">
        Connected with the App in <code>.env</code> (<code>GITHUB_APP_ID</code>). Manage its repositories on GitHub. To manage it here instead, remove those variables and create the App below.
        {reposError && <span className="setup-error"> {reposError}</span>}
      </p>
    );
  }
  if (row) {
    return (
      <div className="stack" style={{ gap: 12 }}>
        <p>
          <a href={row.htmlUrl} className="link" target="_blank" rel="noreferrer">
            {row.name} <ExternalLink size={12} />
          </a>{" "}
          <span className="muted">
            owned by {row.owner || "you"}
            {row.webUrl !== "https://github.com" && ` on ${row.webUrl}`}. Its private key is encrypted in Gustwork's database.
          </span>
        </p>
        {reposError && <p className="setup-error">{reposError}</p>}
        {repos && repos.length > 0 && <p className="muted">Repositories: {repos.slice(0, 8).map((r) => r.fullName).join(", ")}{repos.length > 8 && `, and ${repos.length - 8} more`}.</p>}
        <div className="row">
          <a href={installAppUrl(row.htmlUrl)} className={`btn btn-md${repos?.length ? "" : " btn-primary"}`}>
            {repos?.length ? "Change repositories" : "Install on repositories"}
          </a>
          <form action={disconnectGitHub}>
            <button className="btn btn-md btn-ghost">Disconnect</button>
          </form>
        </div>
        <GitHubWebhooks />
      </div>
    );
  }
  const h = await headers();
  const { org } = await loadSetup(true);
  const origin = (org.baseUrl || process.env.GUSTWORK_URL || "").replace(/\/+$/, "") || `${h.get("x-forwarded-proto") ?? "http"}://${h.get("x-forwarded-host") ?? h.get("host")}`;
  return (
    <form method="post" action="/admin/setup/github/start" className="setup-form">
      {conn?.kind === "token" && <p className="muted">A personal token (<code>GITHUB_TOKEN</code>) works for now. The App replaces it: its tokens last an hour and reach one repository each.</p>}
      <fieldset className="field choice">
        <legend>Create the App on</legend>
        <label className="choice-row">
          <input type="radio" name="owner" value="user" defaultChecked />
          <span>
            <strong>My GitHub account</strong>
            <span className="hint">For personal repositories, or to try Gustwork.</span>
          </span>
        </label>
        <label className="choice-row">
          <input type="radio" name="owner" value="org" />
          <span>
            <strong>An organization</strong>
            <span className="hint">You need to be an owner of the organization on GitHub. Enter its name:</span>
            <input name="org" className="input" placeholder="acme" pattern="[A-Za-z0-9][A-Za-z0-9\-]{0,38}" aria-label="GitHub organization" style={{ marginTop: 6, maxWidth: 260 }} />
          </span>
        </label>
      </fieldset>
      <details>
        <summary className="link">GitHub Enterprise Server</summary>
        <label className="field" style={{ marginTop: 8 }}>
          Server address
          <input name="server" className="input code" placeholder="https://github.acme.com" />
          <span className="hint">Leave empty for github.com.</span>
        </label>
      </details>
      <p className="hint">
        GitHub sends you back to <code>{origin}/admin/setup/github/callback</code> and delivers webhooks (automatic reviews, work from issues) to{" "}
        <code>{origin}/api/webhooks/github</code>. If that isn&apos;t the address people use to reach Gustwork, set it under{" "}
        <Link href="/admin/security" className="link">
          Security
        </Link>{" "}
        first. On localhost GitHub can&apos;t deliver webhooks, so Gustwork checks GitHub every few minutes instead; deploy status stays off until you add a webhook (see
        &ldquo;Trying Gustwork on a laptop&rdquo; in the{" "}
        <a href={LAPTOP_GUIDE} className="link" target="_blank" rel="noreferrer">
          install guide <ExternalLink size={12} />
        </a>
        ).
      </p>
      <div className="row">
        <button className="btn btn-md btn-primary">Create GitHub App</button>
        {another && (
          <Link href="/admin/setup#github" className="btn btn-md btn-ghost">
            Cancel
          </Link>
        )}
      </div>
      {!conn && !another && (
        <p className="hint">
          Code on GitLab or Bitbucket?{" "}
          <Link href="/admin/setup?host=gitlab#github" className="link">
            Connect GitLab instead
          </Link>{" "}
          or{" "}
          <Link href="/admin/setup?host=bitbucket#github" className="link">
            Connect Bitbucket instead
          </Link>
          . On Azure DevOps?{" "}
          <Link href="/admin/setup?host=azure-devops#github" className="link">
            Connect Azure DevOps instead
          </Link>
          .
        </p>
      )}
    </form>
  );
}

const AUTH_LABEL = { "service-principal": "a service principal", "managed-identity": "the worker's managed identity", pat: "a personal access token" } as const;

/**
 * Azure DevOps Services or Server (docs/code-hosts.md): a service principal, a managed identity
 * or a personal access token, its secret kept encrypted. Replaces the GitHub step like GitLab's.
 */
/** "expires on 2027-06-30: replace it before then", or "expired on …: replace it now" once that date has passed. */
function expiryNote(expiresOn: string): string {
  return daysLeft(expiresOn) < 0 ? `expired on ${expiresOn}: replace it now` : `expires on ${expiresOn}: replace it before then`;
}

async function AzureDevOpsStep({ another = false }: { another?: boolean }) {
  const { org } = await loadSetup(true);
  const azure = await azureDevOpsConnection();
  const { repos, error: reposError } = await hostRepos("azure-devops");
  const row = await storedAzureDevOps();
  const h = await headers();
  const origin = (org.baseUrl || process.env.GUSTWORK_URL || "").replace(/\/+$/, "") || `${h.get("x-forwarded-proto") ?? "http"}://${h.get("x-forwarded-host") ?? h.get("host")}`;
  const listed = repos && repos.length > 0 && (
    <p className="muted">
      Repositories: {repos.slice(0, 8).map((r) => r.fullName).join(", ")}
      {repos.length > 8 && `, and ${repos.length - 8} more`}.
    </p>
  );
  if (azure?.source === "env") {
    return (
      <div className="stack" style={{ gap: 8 }}>
        <p className="muted">
          Connected to {azure.web}/{azure.organization} with {AUTH_LABEL[azure.client.authKind]} from <code>.env</code> (<code>AZURE_DEVOPS_*</code>). To manage it here instead, remove those variables and connect below.
        </p>
        {reposError && <p className="setup-error">{reposError}</p>}
        {listed}
      </div>
    );
  }
  if (azure && row) {
    return (
      <div className="stack" style={{ gap: 12 }}>
        <p>
          <a href={`${row.webUrl}/${row.organization}`} className="link" target="_blank" rel="noreferrer">
            {`${row.webUrl}/${row.organization}`.replace(/^https?:\/\//, "")} <ExternalLink size={12} />
          </a>{" "}
          <span className="muted">
            as {row.username}, with {AUTH_LABEL[row.authKind]}.{row.authKind === "managed-identity" ? "" : " Its secret is encrypted in Gustwork's database."}
            {row.authKind === "managed-identity" ? "" : row.secretExpiresAt ? ` It ${expiryNote(row.secretExpiresAt)}.` : row.authKind === "pat" ? " Personal access tokens expire: replace it before then." : ""}
          </span>
        </p>
        {reposError && <p className="setup-error">{reposError}</p>}
        {listed}
        <p className="hint">
          Gustwork adds its service hooks (<code>{azureDevOpsWebhookUrl(origin)}</code>) to a repository and its project when you create a workspace for it. That needs Gustwork&apos;s identity in the project&apos;s Project Administrators group.
        </p>
        <div className="row">
          <form action={disconnectAzureDevOps}>
            <button className="btn btn-md btn-ghost">Disconnect</button>
          </form>
        </div>
      </div>
    );
  }
  return (
    <form method="post" action="/admin/setup/azure-devops/connect" className="setup-form">
      <label className="field">
        Organization
        <input name="organization" className="input code" required placeholder="acme" pattern="[A-Za-z0-9][A-Za-z0-9_.\-]{0,99}" />
        <span className="hint">The part after dev.azure.com/ in its address. On Azure DevOps Server, the collection (DefaultCollection).</span>
      </label>
      <fieldset className="field choice">
        <legend>Sign in with</legend>
        <label className="choice-row">
          <input type="radio" name="auth" value="service-principal" defaultChecked />
          <span>
            <strong>A service principal</strong>
            <span className="hint">
              A Microsoft Entra app registration added to the organization as a user. Gustwork asks Entra for a token that lasts an hour. Tenant, client id and a client secret:
            </span>
            <span className="stack" style={{ gap: 6, marginTop: 6, maxWidth: 420 }}>
              <input name="tenantId" className="input code" placeholder="Tenant id" aria-label="Tenant id" autoComplete="off" />
              <input name="clientId" className="input code" placeholder="Client (application) id" aria-label="Client id" autoComplete="off" />
              <input name="clientSecret" type="password" className="input code" placeholder="Client secret" aria-label="Client secret" autoComplete="off" />
              <span className="hint" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span aria-hidden>Secret expires on</span>
                <input name="secretExpiresAt" type="date" className="input" aria-label="Client secret expires on" style={{ maxWidth: 200 }} />
              </span>
            </span>
          </span>
        </label>
        <label className="choice-row">
          <input type="radio" name="auth" value="managed-identity" />
          <span>
            <strong>The managed identity of the machine Gustwork runs on</strong>
            <span className="hint">On an Azure VM, AKS or App Service, with that identity added to the organization. No secret to keep. For a user-assigned identity, its client id:</span>
            <input name="miClientId" className="input code" placeholder="Client id (optional)" aria-label="Managed identity client id" autoComplete="off" style={{ marginTop: 6, maxWidth: 420 }} />
          </span>
        </label>
        <label className="choice-row">
          <input type="radio" name="auth" value="pat" />
          <span>
            <strong>A personal access token</strong>
            <span className="hint">For Azure DevOps Server, or when neither of the above is possible. Scopes: Code (read, write &amp; manage), Build (read), Work Items (read &amp; write), Identity (read), Project and Team (read).</span>
            <input name="token" type="password" className="input code" placeholder="Personal access token" aria-label="Personal access token" autoComplete="off" style={{ marginTop: 6, maxWidth: 420 }} />
            <span className="hint" style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6 }}>
              <span aria-hidden>Token expires on</span>
              <input name="tokenExpiresAt" type="date" className="input" aria-label="Personal access token expires on" style={{ maxWidth: 200 }} />
            </span>
          </span>
        </label>
      </fieldset>
      <details>
        <summary className="link">Azure DevOps Server</summary>
        <label className="field" style={{ marginTop: 8 }}>
          Server address
          <input name="server" className="input code" placeholder="https://ado.acme.com/tfs" />
          <span className="hint">Leave empty for Azure DevOps Services (dev.azure.com).</span>
        </label>
      </details>
      <p className="hint">
        Agents never see the credential. With its expiry date filled in, owners get a reminder 30, 14 and 3 days before it runs out. Azure DevOps delivers service hooks (automatic reviews, work from work items) to <code>{azureDevOpsWebhookUrl(origin)}</code>. If that isn&apos;t the address people use to reach Gustwork, set it under{" "}
        <Link href="/admin/security" className="link">
          Security
        </Link>{" "}
        first.
      </p>
      <div className="row">
        <button className="btn btn-md btn-primary">Connect Azure DevOps</button>
        <Link href="/admin/setup#github" className="btn btn-md btn-ghost">
          {another ? "Cancel" : "Use GitHub instead"}
        </Link>
      </div>
    </form>
  );
}

/**
 * GitLab, on gitlab.com or a self-managed server (docs/code-hosts.md): one group or project
 * access token, kept encrypted. The default host replaces the GitHub step; another one sits under it (`another`).
 */
async function GitLabStep({ another = false }: { another?: boolean }) {
  const { org } = await loadSetup(true);
  const gitlab = await gitlabConnection();
  const { repos, error: reposError } = await hostRepos("gitlab");
  const row = await storedGitLab();
  const h = await headers();
  const origin = (org.baseUrl || process.env.GUSTWORK_URL || "").replace(/\/+$/, "") || `${h.get("x-forwarded-proto") ?? "http"}://${h.get("x-forwarded-host") ?? h.get("host")}`;
  const projects = repos && repos.length > 0 && (
    <p className="muted">
      Projects: {repos.slice(0, 8).map((r) => r.fullName).join(", ")}
      {repos.length > 8 && `, and ${repos.length - 8} more`}.
    </p>
  );
  if (gitlab?.source === "env") {
    return (
      <div className="stack" style={{ gap: 8 }}>
        <p className="muted">
          Connected to {gitlab.web} with the token in <code>.env</code> (<code>GITLAB_TOKEN</code>). To manage it here instead, remove that variable and paste a token below.
        </p>
        {reposError && <p className="setup-error">{reposError}</p>}
        {projects}
      </div>
    );
  }
  if (gitlab && row) {
    return (
      <div className="stack" style={{ gap: 12 }}>
        <p>
          <a href={row.webUrl} className="link" target="_blank" rel="noreferrer">
            {row.webUrl.replace(/^https?:\/\//, "")} <ExternalLink size={12} />
          </a>{" "}
          <span className="muted">
            as @{row.username}. The token is encrypted in Gustwork&apos;s database{row.tokenExpiresAt ? ` and ${expiryNote(row.tokenExpiresAt)}` : ""}.
          </span>
        </p>
        {reposError && <p className="setup-error">{reposError}</p>}
        {projects}
        <p className="hint">
          Gustwork adds its webhook (<code>{gitlabWebhookUrl(origin)}</code>) to a project when you create a workspace for it. To reach more projects, add the token&apos;s group or project to them in GitLab.
        </p>
        <div className="row">
          <form action={disconnectGitLab}>
            <button className="btn btn-md btn-ghost">Disconnect</button>
          </form>
        </div>
      </div>
    );
  }
  return (
    <form method="post" action="/admin/setup/gitlab/connect" className="setup-form">
      <label className="field">
        Access token
        <input name="token" type="password" className="input code" required autoComplete="off" placeholder="glpat-…" />
        <span className="hint">
          A group or project access token with the Maintainer role and the scopes <code>api</code> and <code>write_repository</code>. On gitlab.com&apos;s Free plan, which has neither, use the token of a service account. Gustwork works as the account the token belongs to, and agents never see the token.
        </span>
      </label>
      <label className="field">
        Server address
        <input name="server" className="input code" placeholder="https://gitlab.acme.com" />
        <span className="hint">Leave empty for gitlab.com. For a self-managed GitLab, its address.</span>
      </label>
      <p className="hint">
        GitLab delivers webhooks (automatic reviews, work from issues) to <code>{gitlabWebhookUrl(origin)}</code>. If that isn&apos;t the address people use to reach Gustwork, set it under{" "}
        <Link href="/admin/security" className="link">
          Security
        </Link>{" "}
        first.
      </p>
      <div className="row">
        <button className="btn btn-md btn-primary">Connect GitLab</button>
        <Link href="/admin/setup#github" className="btn btn-md btn-ghost">
          {another ? "Cancel" : "Use GitHub instead"}
        </Link>
      </div>
    </form>
  );
}

/**
 * Bitbucket Cloud, or a Bitbucket Data Center server (docs/code-hosts.md): one access token,
 * kept encrypted. The default host replaces the GitHub step; another one sits under it (`another`).
 */
async function BitbucketStep({ another = false }: { another?: boolean }) {
  const { org } = await loadSetup(true);
  const bitbucket = await bitbucketConnection();
  const { repos, error: reposError } = await hostRepos("bitbucket");
  const row = await storedBitbucket();
  const address = [bitbucket?.web, bitbucket?.workspace].filter(Boolean).join("/");
  const h = await headers();
  const origin = (org.baseUrl || process.env.GUSTWORK_URL || "").replace(/\/+$/, "") || `${h.get("x-forwarded-proto") ?? "http"}://${h.get("x-forwarded-host") ?? h.get("host")}`;
  const list = repos && repos.length > 0 && (
    <p className="muted">
      Repositories: {repos.slice(0, 8).map((r) => r.fullName).join(", ")}
      {repos.length > 8 && `, and ${repos.length - 8} more`}.
    </p>
  );
  if (bitbucket?.source === "env") {
    return (
      <div className="stack" style={{ gap: 8 }}>
        <p className="muted">
          Connected to {address} with the token in <code>.env</code> (<code>BITBUCKET_TOKEN</code>). To manage it here instead, remove that variable and paste a token below.
        </p>
        {reposError && <p className="setup-error">{reposError}</p>}
        {list}
      </div>
    );
  }
  if (bitbucket && row) {
    return (
      <div className="stack" style={{ gap: 12 }}>
        <p>
          <a href={address} className="link" target="_blank" rel="noreferrer">
            {address.replace(/^https?:\/\//, "")} <ExternalLink size={12} />
          </a>{" "}
          <span className="muted">
            as {row.username}. The token is encrypted in Gustwork&apos;s database{row.tokenExpiresAt ? ` and ${expiryNote(row.tokenExpiresAt)}` : ""}.
          </span>
        </p>
        {reposError && <p className="setup-error">{reposError}</p>}
        {list}
        <p className="hint">
          Gustwork adds its webhook (<code>{bitbucketWebhookUrl(origin)}</code>) to a repository when you create a workspace for it. To reach more repositories, give the token access to them in Bitbucket.
        </p>
        <div className="row">
          <form action={disconnectBitbucket}>
            <button className="btn btn-md btn-ghost">Disconnect</button>
          </form>
        </div>
      </div>
    );
  }
  return (
    <form method="post" action="/admin/setup/bitbucket/connect" className="setup-form">
      <label className="field">
        Access token
        <input name="token" type="password" className="input code" required autoComplete="off" />
        <span className="hint">
          On Bitbucket Cloud, a workspace or repository access token with the scopes {CLOUD_SCOPES.map((s, i) => (
            <span key={s}>
              {i > 0 && ", "}
              <code>{s}</code>
            </span>
          ))}
          . On Data Center, an HTTP access token with repository admin permission. Gustwork works as that token, and agents never see it.
        </span>
      </label>
      <label className="field">
        Workspace
        <input name="scope" className="input code" autoComplete="off" placeholder="acme" />
        <span className="hint">The Bitbucket Cloud workspace the token is for: the part after bitbucket.org/ in its address. Leave empty for Bitbucket Data Center.</span>
      </label>
      <label className="field">
        Server address
        <input name="server" className="input code" placeholder="https://bitbucket.acme.com" />
        <span className="hint">Leave empty for Bitbucket Cloud. For Bitbucket Data Center, its address.</span>
      </label>
      <label className="field">
        Expires on
        <input name="expiresAt" type="date" className="input" style={{ maxWidth: 200 }} />
        <span className="hint">The expiry date you chose when creating the token. Bitbucket doesn&apos;t tell Gustwork, so owners get a reminder 30, 14 and 3 days ahead only when it&apos;s filled in. Leave empty for a token that never expires.</span>
      </label>
      <p className="hint">
        Bitbucket delivers webhooks (automatic reviews, code search) to <code>{bitbucketWebhookUrl(origin)}</code>. If that isn&apos;t the address people use to reach Gustwork, set it under{" "}
        <Link href="/admin/security" className="link">
          Security
        </Link>{" "}
        first.
      </p>
      <div className="row">
        <button className="btn btn-md btn-primary">Connect Bitbucket</button>
        <Link href="/admin/setup#github" className="btn btn-md btn-ghost">
          {another ? "Cancel" : "Use GitHub instead"}
        </Link>
      </div>
    </form>
  );
}

async function ModelStep() {
  const [{ facts }, all, own] = await Promise.all([loadSetup(true), db.select().from(providers).orderBy(asc(providers.createdAt)), ownership("manage_models")]);
  if (all.length) {
    // A business unit's own provider is named only to who sees it under Models.
    const rows = all.filter((p) => own.sees(p.unitId));
    return (
      <p className="muted">
        {rows.length ? rows.map((p) => `${p.name} (${p.models.join(", ")})`).join("; ") : "Other business units have their own models"}. Manage them under <Link href="/admin/models" className="link">Models</Link>.
        {facts.modelProblem && " Fix the provider there, or add another one; saving starts a new check, which takes a few seconds."}
      </p>
    );
  }
  return <ProviderSetup hosted={isHosted()} />;
}

/**
 * gustwork#197: asked right after the model, so the first hand-off already counts against a budget.
 * The suggestion uses the first enabled model Gustwork has a list price for, and counts the people
 * here plus the ones invited.
 */
async function BudgetStep() {
  const { facts } = await loadSetup(true);
  const rows = await db.select().from(providers).where(eq(providers.enabled, true)).orderBy(asc(providers.createdAt));
  const models = rows.flatMap((p) => p.models);
  return (
    <BudgetSetup
      people={facts.people + facts.invites.pending}
      model={models.find((m) => handOffCost(m) !== null) ?? models[0] ?? null}
      unpriced={[...new Set(rows.flatMap(unpricedModels))]}
    />
  );
}

function SignInStep() {
  return (
    <p className="muted">
      Add single sign-on (Google Workspace, Okta, Entra ID or any OpenID Connect provider) and run a test sign-in before turning it on, or set up email so Gustwork can send sign-in links.{" "}
      <Link href="/admin/security" className="link">
        Open sign-in settings
      </Link>
    </p>
  );
}

/**
 * gustwork#193: asked before invitations go out, so the rule doesn't tighten under the owner when the
 * second person joins. No answer is preselected until someone chooses; afterwards the step stays open
 * so the answer can be changed.
 */
function ApprovalsStep({ chosen }: { chosen: number | null }) {
  const current = chosen === null ? undefined : chosen > 0 ? "yes" : "no";
  return (
    <form action={setPlanApprovals} className="setup-form">
      <fieldset className="field choice">
        <legend>Should plans need a teammate&apos;s approval before an agent starts?</legend>
        <label className="choice-row">
          <input type="radio" name="approvals" value="no" defaultChecked={current === "no"} required />
          <span>
            <strong>No, hand off without waiting</strong>
            <span className="hint">For small teams where everyone writes plans. Anyone who can hand off starts the agent, and every pull request is still reviewed before it merges.</span>
          </span>
        </label>
        <label className="choice-row">
          <input type="radio" name="approvals" value="yes" defaultChecked={current === "yes"} required />
          <span>
            <strong>Yes, one teammate approves each plan</strong>
            <span className="hint">Someone other than the author approves a plan version before anyone hands it off. Admins can still skip it with a reason.</span>
          </span>
        </label>
      </fieldset>
      <p className="hint">Workspaces left on Automatic follow this. A workspace can ask for more or fewer approvals in its settings, and workspaces that already set a number keep it.</p>
      <div className="row">
        <button className={chosen === null ? "btn btn-md btn-primary" : "btn btn-md"}>{chosen === null ? "Save answer" : "Change answer"}</button>
      </div>
    </form>
  );
}

async function InviteStep() {
  const { facts } = await loadSetup(true);
  return (
    <div className="row" style={{ gap: 12 }}>
      <Link href="/admin/people" className="btn btn-md btn-primary">
        Invite people
      </Link>
      <span className="hint">
        {facts.invites.link ? "The invite link is on." : "On People, invite by email with a role, or turn on the invite link for anyone with your company's email domain."}
      </span>
    </div>
  );
}

function IntegrationsStep() {
  return (
    <p className="muted">
      <Link href="/admin/integrations" className="link">
        Integrations
      </Link>{" "}
      connects Slack. Each workspace&apos;s Docs tab adds GitHub, Notion, Confluence or Google Drive docs; with the GitHub App&apos;s webhook, labelled issues and <code>/gustwork</code> comments start work.
    </p>
  );
}

async function WorkspaceStep() {
  const { repos, reposError, facts, firstWorkspace, host } = await loadSetup(true);
  const gitlab = host === "gitlab";
  const field = repoField(host);
  const azure = host === "azure-devops";
  if (firstWorkspace) {
    const r = facts.readiness;
    return (
      <div className="stack" style={{ gap: 8 }}>
        <p className="row" style={{ gap: 8 }}>
          <strong>{firstWorkspace.name}</strong>
          {r ? <ReadinessBadge level={r.level} /> : <span className="faint">Readiness report on its way…</span>}
        </p>
        {r?.first && (
          <p className="muted">
            Fix first: <strong>{r.first.label}</strong> ({r.first.value}).{r.first.fix ? " The next step can hand that fix to an agent." : ""}
          </p>
        )}
        {!firstWorkspace.teamId && (
          <p className="warn-note">
            This workspace has no team, so only admins can see it{facts.planApprovals ? " and approve its plans" : ""}.{" "}
            <Link href={`/w/${firstWorkspace.id}?tab=settings#ws-team-title`} className="link">
              Choose its team
            </Link>
          </p>
        )}
        <Link href={`/w/${firstWorkspace.id}?tab=readiness`} className="link">
          Open the readiness report
        </Link>
      </div>
    );
  }
  const [existing, teamRows, me] = await Promise.all([db.select({ repo: workspaces.repo }).from(workspaces), db.select({ id: teams.id, name: teams.name }).from(teams).orderBy(asc(teams.name)), currentUser()]);
  // The team the organization started with (gustwork#315), or the person's own once there are more.
  const teamId = (teamRows.find((t) => me.teams.includes(t.id)) ?? teamRows[0])?.id ?? null;
  const taken = new Set(existing.map((w) => w.repo));
  const choices = (repos ?? []).filter((r) => !taken.has(r.fullName));
  return (
    <ActionForm action={createWorkspace} keepValues inlineError className="setup-form">
      <input type="hidden" name="next" value="/admin/setup" />
      {choices.length > 0 ? (
        <label className="field">
          Repository
          <select name="pick" className="select" required defaultValue="">
            <option value="" disabled>
              {gitlab ? "Pick a project the token can reach" : isBitbucket(host) ? "Pick a repository the token can reach" : azure ? "Pick a repository Azure DevOps lets Gustwork read" : "Pick a repository the App can reach"}
            </option>
            {choices.map((r) => (
              <option key={r.fullName} value={`${r.fullName}|${r.defaultBranch}`}>
                {r.fullName}
                {r.private ? " (private)" : ""}
              </option>
            ))}
          </select>
          <span className="hint">The base branch is the repository&apos;s default branch.</span>
        </label>
      ) : (
        <label className="field">
          Repository
          <input name="repo" className="input" placeholder={azure ? "acme/Payments/payments-api" : "acme/payments-api"} required pattern={field.pattern} />
          <span className="hint">
            {reposError ??
              (gitlab
                ? "The project's path, as on GitLab: group/project. The token must reach it."
                : isBitbucket(host)
                  ? `${field.hint} The token must reach it.`
                  : azure
                    ? "Organization, project and repository, as in its address on Azure DevOps (…/acme/Payments/_git/payments-api)."
                    : "Owner and name, as on GitHub. The App must be installed on it.")}
          </span>
        </label>
      )}
      <label className="field">
        Name
        <input name="name" className="input" placeholder="Defaults to the repository name" />
      </label>
      {teamRows.length > 0 ? (
        <label className="field">
          Team
          <select name="teamId" className="select" defaultValue={teamId ?? ""}>
            {teamRows.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
            <option value="">No team (admins only)</option>
          </select>
          <span className="hint">Only this team and admins see the workspace{facts.planApprovals ? " and can approve its plans" : ""}.</span>
        </label>
      ) : (
        <p className="warn-note">
          You have no teams yet, so only admins will see this workspace{facts.planApprovals ? " and can approve its plans" : ""}.{" "}
          <Link href="/admin/people/teams" className="link">
            Create a team
          </Link>{" "}
          first, then add people to it.
        </p>
      )}
      <AutoReviewChoice teamId={teamId} />
      <p className="hint">Gustwork then checks how ready the repository is for agents (local checks, CI speed and flakiness, tests) and shows what to fix first.</p>
      <div className="row">
        <button className="btn btn-md btn-primary">Create workspace</button>
      </div>
    </ActionForm>
  );
}

async function FirstRunStep() {
  const { facts, firstWorkspace, host } = await loadSetup(true);
  if (facts.firstPr && !facts.firstPr.url) return <p className="muted">It is in a workspace you can&rsquo;t open.</p>;
  if (facts.firstPr?.url) {
    return (
      <p>
        <a href={facts.firstPr.url} className="link" target="_blank" rel="noreferrer">
          Open the draft {codeHostTerms(host).change} <ExternalLink size={12} />
        </a>{" "}
        <span className="muted">Review it on {codeHostTerms(host).name}; agents never merge.</span>
      </p>
    );
  }
  const me = await currentUser();
  const [ws] = firstWorkspace ? await db.select().from(workspaces).where(eq(workspaces.id, firstWorkspace.id)) : [];
  const all = await db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(await inVisibleWorkspaces(workspaces.id)).orderBy(desc(workspaces.createdAt));
  const { options, restricted } = await modelOptions(me, ws ? { teamId: ws.teamId } : null);
  const running = facts.latestRun && (facts.latestRun.status === "queued" || facts.latestRun.status === "running");
  // The readiness report's first fix, when an agent can make it, is the most useful first task.
  const fix = facts.readiness?.first?.fix ?? null;
  return (
    <div className="stack" style={{ gap: 16 }}>
      {facts.latestRun && (
        <p className="muted">
          <Link href={`/runs/${facts.latestRun.id}`} className="link">
            {running ? "Watch the run" : "Open the last run"}
          </Link>
          {running ? " while it works." : " to see what went wrong."}
        </p>
      )}
      {fix && ws && (
        <ActionForm action={startReadinessFix.bind(null, ws.id)} keepValues inlineError className="setup-form">
          <input type="hidden" name="fix" value={fix} />
          <p>
            <Sparkles size={14} /> <strong>Suggested by the readiness report:</strong> {READINESS_FIX_TITLE[fix]} in {ws.name}.
          </p>
          <div className="row" style={{ gap: 12, alignItems: "end" }}>
            <div className="field grow">
              Model
              <ModelSelect options={options} restricted={restricted} />
            </div>
            <button className="btn btn-md btn-primary" disabled={!options.length}>
              <Check size={14} /> Hand off this fix
            </button>
          </div>
        </ActionForm>
      )}
      <form action={startFirstRun} className="setup-form">
        <fieldset className="field choice">
          <legend>{fix ? "Or a starter task" : "Starter task"}</legend>
          {STARTER_TASKS.map((t, i) => (
            <label key={t.id} className="choice-row">
              <input type="radio" name="task" value={t.id} defaultChecked={i === 0} />
              <span>
                <strong>{t.title}</strong>
                <span className="hint">{t.instructions}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <div className="row" style={{ gap: 12, alignItems: "end" }}>
          <label className="field grow">
            Workspace
            <select name="workspace" className="select" defaultValue={all[0]?.id}>
              {all.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
          <div className="field grow">
            Model
            <ModelSelect options={options} restricted={restricted} />
          </div>
        </div>
        <p className="hint">The starter task doesn&apos;t wait for a plan approval, whatever the workspace&apos;s rule: it is a small, fixed change that ends in a draft pull request for you to review.</p>
        <div className="row">
          <button className="btn btn-md btn-primary" disabled={!all.length || !options.length}>
            <Check size={14} /> Hand off to an agent
          </button>
        </div>
      </form>
    </div>
  );
}
