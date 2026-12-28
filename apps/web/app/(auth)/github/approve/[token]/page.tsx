import { installationForClaim, isHosted, organizations, peekClaimState } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { currentOrganizationId, db } from "@/lib/db";

export const metadata = { title: "Approve GitHub connection" };

const DONE: Record<string, [string, string]> = {
  claimed: ["Connected", "The Gustwork GitHub App installation on your GitHub account is now connected to this Gustwork organization. You can close this page."],
  already: ["Already connected", "This installation was already connected to this Gustwork organization."],
  taken: ["Connected elsewhere", "This installation is connected to another Gustwork organization. Its owner there can let go of it, or you can uninstall the App on GitHub."],
  not_admin: ["Only an owner can approve", "GitHub says your account isn't an owner of the account the App is installed on, so nothing was connected. This link has been used; ask for a new one."],
  kept_out: ["GitHub turned Gustwork away", "The organization has an IP allow list, and Gustwork's address isn't on it, so nothing was connected. An owner adds the address on GitHub, under Settings → Authentication security → IP allow list. This link has been used; ask for a new one."],
  unknown: ["Nothing to approve", "GitHub no longer reports this installation, so nothing was connected."],
  bad_state: ["This link doesn't work", "It was already used, has expired, or belongs to another Gustwork organization. Ask for a new one."],
  error: ["That didn't work", "GitHub didn't confirm your account. Ask for a new link and try again."],
};

/**
 * Hosted (HALL-50): the page a non-owner's approval link opens. Whoever has the link sees which
 * Gustwork organization and which GitHub account it is about; approving sends them to GitHub to
 * prove who they are, and only an admin of that GitHub account gets the claim. Needs no Gustwork
 * account. The link works once.
 */
export default async function ApproveGitHubPage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<{ result?: string; account?: string }> }) {
  const { token } = await params;
  const { result } = await searchParams;
  const done = result ? DONE[result] : undefined;
  if (done) {
    return (
      <div className="auth-card" role="status">
        <h1>{done[0]}</h1>
        <p className="muted">{done[1]}</p>
      </div>
    );
  }
  const orgId = await currentOrganizationId();
  const state = isHosted() && orgId ? await peekClaimState(db, token, "approve") : null;
  const inst = state?.installationId ? await installationForClaim(db, state.installationId) : null;
  const [org] = state && orgId ? await db.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, orgId)) : [];
  if (!state || !inst || !org || inst.holder !== "unclaimed") {
    const [title, text] = inst?.holder === "mine" ? DONE.already! : DONE.bad_state!;
    return (
      <div className="auth-card" role="status">
        <h1>{title}</h1>
        <p className="muted">{text}</p>
      </div>
    );
  }
  return (
    <div className="auth-card">
      <div>
        <h1>Connect {inst.account.login} to {org.name}</h1>
        <p className="muted">
          Someone installed the Gustwork GitHub App on the GitHub {inst.account.type === "User" ? "account" : "organization"} <strong>{inst.account.login}</strong> and asked for it to be used by the Gustwork
          organization <strong>{org.name}</strong>. Gustwork will then open pull requests on the repositories the App can reach, including ones added later.
        </p>
        <p className="muted">
          Only an owner of {inst.account.login} on GitHub can approve. You&apos;ll sign in to GitHub so Gustwork can check; it reads your account&apos;s id and username and whether you own{" "}
          {inst.account.login}, and keeps no access. This link works once.
        </p>
      </div>
      <form method="post" action="/github/approve/start" className="stack">
        <input type="hidden" name="token" value={token} />
        <button className="btn btn-md btn-primary">Approve with GitHub</button>
      </form>
    </div>
  );
}
