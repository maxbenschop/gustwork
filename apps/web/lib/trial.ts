import { timingSafeEqual } from "node:crypto";

/**
 * Hosted trials (HALL-56, docs/hosted.md section 2): an owner proves a GitHub account with the
 * hosted GitHub App's user authorization, and that starts the organization's trial. No server-only
 * imports, so the checks below can be tested.
 */

/** The cookie that ties GitHub's redirect to the owner, organization and browser that started it. */
export const TRIAL_COOKIE = "gustwork_github_trial";
export const TRIAL_COOKIE_PATH = "/admin/setup/trial";
/** How long the person has to finish on GitHub. */
export const TRIAL_PENDING_SECONDS = 600;

export interface TrialPending {
  /** The full `state` sent to GitHub: `<slug>.<secret>`. */
  state: string;
  organizationId: string;
  userId: string;
  /** Epoch ms. */
  expiresAt: number;
}

/** The hosted GitHub App's client id and secret, for its user authorization; null when not configured. */
export function hostedGitHubOAuth(env: Record<string, string | undefined> = process.env): { clientId: string; clientSecret: string } | null {
  const clientId = env.GITHUB_APP_CLIENT_ID?.trim();
  const clientSecret = env.GITHUB_APP_CLIENT_SECRET?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Why GitHub's redirect can't finish a trial, or null. The pending cookie is the single-use part:
 * the callback deletes it whatever happens, and it must match the state GitHub sent back, the
 * organization at this address and the person signed in now.
 */
export function pendingProblem(pending: TrialPending | null, got: { state: string | null; organizationId: string; userId: string; now?: number }): string | null {
  if (!pending) return "Verifying took too long, or was started in another browser. Start again.";
  if ((got.now ?? Date.now()) > pending.expiresAt) return "Verifying took too long. Start again.";
  if (!got.state || !same(pending.state, got.state)) return "That GitHub sign-in wasn't started here. Start again.";
  if (pending.organizationId !== got.organizationId || pending.userId !== got.userId) return "That GitHub sign-in was started by someone else. Start again.";
  return null;
}

/** What the setup page says after the round trip. */
export const TRIAL_NOTICES: Record<string, string> = {
  "trial-started": "Your trial has started. Gustwork can start runs now.",
  "trial-already": "This organization's trial had already started; nothing changed.",
};

/** In words for the owner, when GitHub proved an account that can't start the trial. */
export const TRIAL_USED = "That GitHub account has already started a Gustwork trial, so it can't start another one. Verify with a different GitHub account, or write to support to upgrade.";
