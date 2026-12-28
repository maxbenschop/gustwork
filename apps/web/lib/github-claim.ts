import {
  claimInstallation,
  consumeClaimState,
  createClaimState,
  installationForClaim,
  type ClaimState,
  type Db,
  type GitHubAccount,
  type InstallationForClaim,
} from "@gustwork/db";
import { githubAccountAdmin, GitHubKeptOutError, githubUserInstallations, withGitHubUser, type GitHubOAuthApp, type GitHubUser } from "@gustwork/forge-github";

/**
 * Hosted: claiming an installation of the one public GitHub App for an organization (HALL-50,
 * docs/hosted.md section 2). No server-only imports, so the rules below can be tested end to end.
 *
 * A claim is accepted only when all of these hold:
 *  1. the round trip carries a single-use `state` made for this organization (and, for "Connect
 *     GitHub", the signed-in admin who started it; for an owner's approval link, the installation);
 *  2. the person proved a GitHub identity in the same round trip (the App's user authorization);
 *  3. GitHub's signed webhook told us about the installation, and that person administers the
 *     account it is on: their own user account, or an organization where GitHub says, asked with
 *     their own user token, that they are an active admin.
 * Having installed the App gives nothing: the webhook's sender is recorded only.
 *
 * "Find installations" (HALL-61) is the same round trip without an installation: once the person
 * has proved who they are, Gustwork lists the unclaimed installations of the App on accounts they
 * administer (checked with rule 3, one by one, while their token is live), and they pick one. The
 * list is the proof: it is sealed into a short-lived cookie for that admin and organization only.
 */

export type ClaimOutcome =
  | { result: "claimed" | "already"; account: GitHubAccount; github: GitHubUser; installationId: number }
  /** The person isn't an admin of the account: the installation stays unclaimed, and an owner can approve it. */
  | { result: "not_admin"; account: GitHubAccount; github: GitHubUser; installationId: number }
  | { result: "taken"; account: GitHubAccount; github: GitHubUser; installationId: number }
  /** GitHub's webhook for the installation hasn't arrived (or it is on another account): nothing is claimed. */
  | { result: "unknown" }
  | { result: "bad_state" };

export interface ClaimDeps {
  /** A handle scoped to the organization the page is for. */
  db: Db;
  oauth: GitHubOAuthApp;
  redirectUri: string;
  /** Asks GitHub, with an installation token, about a membership when the user token can't (403). */
  membershipFallback?: (installationId: number) => (org: string, login: string) => Promise<{ role?: unknown; state?: unknown } | null>;
  /** How long to wait for the installation's webhook before failing closed. */
  waitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const WAIT_MS = 8_000;
const STEP_MS = 500;

/** The installation as this organization may see it, waiting a little for GitHub's webhook; null if it doesn't come. */
async function awaitInstallation(deps: ClaimDeps, installationId: number): Promise<InstallationForClaim | null> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const deadline = Date.now() + (deps.waitMs ?? WAIT_MS);
  for (;;) {
    const found = await installationForClaim(deps.db, installationId);
    if (found || Date.now() >= deadline) return found;
    await sleep(STEP_MS);
  }
}

/** Steps 2 and 3, once the state checked out. */
async function proveAndClaim(deps: ClaimDeps, installationId: number, code: string, byUserId: string | null): Promise<ClaimOutcome> {
  // Checked before the code is exchanged too, so a lost race doesn't spend the person's GitHub sign-in on nothing.
  const known = await awaitInstallation(deps, installationId);
  if (!known) return { result: "unknown" };
  return withGitHubUser(deps.oauth, { code, redirectUri: deps.redirectUri }, async (github, token) => {
    const inst = await installationForClaim(deps.db, installationId);
    if (!inst || inst.account.id !== known.account.id) return { result: "unknown" } as const;
    if (inst.holder === "mine") return { result: "already", account: inst.account, github, installationId } as const;
    if (inst.holder === "other") return { result: "taken", account: inst.account, github, installationId } as const;
    const admin = await githubAccountAdmin(deps.oauth, token, github, inst.account, deps.membershipFallback?.(installationId));
    if (!admin) return { result: "not_admin", account: inst.account, github, installationId } as const;
    const result = await claimInstallation(deps.db, installationId, inst.account.id, github, byUserId);
    return result === "unknown" ? ({ result: "unknown" } as const) : { result, account: inst.account, github, installationId };
  });
}

/** An unclaimed installation the person was shown to administer, as offered under "Connect GitHub". */
export interface Claimable {
  installationId: number;
  account: GitHubAccount;
}

/** What "Find installations" proved: who the person is on GitHub and what they may claim. Sealed into a cookie. */
export interface FoundInstallations {
  organizationId: string;
  userId: string;
  github: GitHubUser;
  installations: Claimable[];
  expiresAt: number;
}

/** How long a list of found installations can be picked from. */
export const FOUND_TTL_MS = 10 * 60_000;
/** Installations checked per round trip: each may cost GitHub calls. */
const FIND_MAX = 50;

/**
 * The unclaimed installations, among those GitHub says the person can reach, on accounts they
 * administer. Unknown to Gustwork, held by an organization (this one too), suspended, reported on
 * another account, or not theirs to administer: left out, and nothing says which.
 */
async function findClaimable(deps: ClaimDeps, github: GitHubUser, token: string): Promise<Claimable[]> {
  const reachable = await githubUserInstallations(deps.oauth, token, FIND_MAX);
  const out: Claimable[] = [];
  let keptOut: GitHubKeptOutError | undefined;
  for (const r of reachable) {
    const inst = await installationForClaim(deps.db, r.id);
    if (!inst || inst.holder !== "unclaimed" || inst.suspended || inst.account.id !== r.account.id) continue;
    // One organization that keeps Gustwork out by its IP allow list doesn't hide the others.
    const admin = await githubAccountAdmin(deps.oauth, token, github, inst.account, deps.membershipFallback?.(r.id)).catch((err: unknown) => {
      if (!(err instanceof GitHubKeptOutError)) throw err;
      keptOut = err;
      return false;
    });
    if (admin) out.push({ installationId: r.id, account: inst.account });
  }
  if (!out.length && keptOut) throw keptOut;
  return out;
}

const INSTALLATION_ID = /^[1-9][0-9]{0,15}$/;
export const parseInstallationId = (v: string | null | undefined): number | null => (v && INSTALLATION_ID.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : null);

/**
 * "Connect GitHub": GitHub's redirect after installing the App (or saving its settings) with
 * `installation_id`, and the person's user authorization `code`. The state is used up here
 * whatever happens, and must be this organization's, made for `userId`.
 */
export async function finishConnect(
  deps: ClaimDeps,
  q: { secret: string | null; userId: string; installationId: number | null; code: string },
): Promise<(ClaimOutcome | { result: "found"; github: GitHubUser; installations: Claimable[] }) & { state?: ClaimState }> {
  const state = q.secret ? await consumeClaimState(deps.db, q.secret, { kind: "connect", userId: q.userId }) : null;
  if (!state) return { result: "bad_state" };
  // "Find installations": GitHub named none, so this was only the identity step.
  if (!state.installationId && !q.installationId) {
    const found = await withGitHubUser(deps.oauth, { code: q.code, redirectUri: deps.redirectUri }, async (github, token) => ({ github, installations: await findClaimable(deps, github, token) }));
    return { result: "found", ...found, state };
  }
  // GitHub's installation_id when the state didn't record one; when it did, they must agree.
  const installationId = state.installationId ?? q.installationId;
  if (!installationId || (q.installationId && q.installationId !== installationId)) return { result: "unknown" };
  return { ...(await proveAndClaim(deps, installationId, q.code, q.userId)), state };
}

/**
 * An owner's approval: the link a non-owner sent them names one installation and one Gustwork
 * organization. It works once, whoever opens it; only an admin of the GitHub account gets a claim.
 */
export async function finishApproval(deps: ClaimDeps, q: { secret: string | null; code: string }): Promise<ClaimOutcome & { state?: ClaimState }> {
  const state = q.secret ? await consumeClaimState(deps.db, q.secret, { kind: "approve" }) : null;
  if (!state?.installationId) return { result: "bad_state" };
  return { ...(await proveAndClaim(deps, state.installationId, q.code, null)), state };
}

/**
 * Claims one installation from a list "Find installations" made, for the admin and organization it
 * was made for, while it is fresh. The rules were checked when the list was made; the claim itself
 * still refuses an installation someone else claimed since.
 */
export async function claimFound(db: Db, found: FoundInstallations | null, q: { organizationId: string; userId: string; installationId: number | null; now?: Date }): Promise<ClaimOutcome> {
  const now = (q.now ?? new Date()).getTime();
  if (!found || found.organizationId !== q.organizationId || found.userId !== q.userId || !(found.expiresAt > now)) return { result: "bad_state" };
  const pick = found.installations.find((i) => i.installationId === q.installationId);
  if (!pick) return { result: "bad_state" };
  const result = await claimInstallation(db, pick.installationId, pick.account.id, found.github, q.userId);
  if (result === "unknown") return { result: "unknown" };
  return { result, account: pick.account, github: found.github, installationId: pick.installationId };
}

/** A link for an owner of the GitHub account to approve the claim; the secret goes in the link only. */
export async function makeApprovalLink(db: Db, installationId: number, byUserId: string, orgBaseUrl: string): Promise<string> {
  const secret = await createClaimState(db, { kind: "approve", userId: byUserId, installationId });
  return `${orgBaseUrl.replace(/\/+$/, "")}/github/approve/${secret}`;
}

/** In words for the person, per outcome. */
export function claimMessage(o: ClaimOutcome): string {
  switch (o.result) {
    case "claimed":
      return `Connected the GitHub App installation on ${o.account.login}.`;
    case "already":
      return `The installation on ${o.account.login} was already connected to this organization.`;
    case "taken":
      return `The GitHub App installation on ${o.account.login} is connected to another Gustwork organization. Its owner there can let go of it, or you can uninstall the App on GitHub and install it again.`;
    case "not_admin":
      return `Only an owner of ${o.account.login} on GitHub can connect its installation. Send them the approval link below.`;
    case "unknown":
      return "GitHub hasn't told Gustwork about this installation yet, so nothing was connected. Wait a minute, then press Connect GitHub again.";
    case "bad_state":
      return "That GitHub link doesn't match a connection started here, or was already used. Start again.";
  }
}
