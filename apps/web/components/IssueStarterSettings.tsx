import { effectiveIssueStarters, isIssueStarters, type WorkspaceGuest } from "@gustwork/core";
import { users, type workspaces } from "@gustwork/db";
import { and, inArray, isNotNull } from "drizzle-orm";
import { setIssueStarters } from "@/app/actions";
import { ActionForm, SubmitButton } from "@/components/forms";
import { IssueStarterChoices } from "@/components/IssueStarterChoices";
import { Unavailable } from "@/components/Unavailable";
import { workspacePeople } from "@/lib/access";
import { organization } from "@/lib/auth";
import { workspaceHostKind } from "@/lib/code-host";
import { db } from "@/lib/db";
import { githubLinkAvailable } from "@/lib/sign-in-options";

/**
 * Who can start work from this workspace's GitHub issues: the organization's setting, anyone GitHub
 * trusts, or only people with a linked Gustwork account (gustwork#225). Only for a repository on
 * GitHub: no other host's accounts can be linked. `blocked` is why this person can't change it, if they can't.
 */
export async function IssueStarterSettings({ ws, blocked }: { ws: typeof workspaces.$inferSelect & { teamName?: string | null; guests?: readonly WorkspaceGuest[] }; blocked: string | null }) {
  if ((await workspaceHostKind(ws)) !== "github") return null;
  const [org, people] = await Promise.all([organization(), workspacePeople({ teamId: ws.teamId, teamName: ws.teamName ?? null, guests: [...(ws.guests ?? [])] })]);
  const [canLink, linked] = await Promise.all([
    githubLinkAvailable(org),
    people.length
      ? db
          .select({ id: users.id })
          .from(users)
          .where(and(inArray(users.id, people.map((p) => p.id)), isNotNull(users.githubUserId)))
      : [],
  ]);
  const inherited = effectiveIssueStarters(null, org.issueStarters);
  const strict = effectiveIssueStarters(ws.issueStarters, org.issueStarters) === "linked";
  return (
    <section className="section" aria-labelledby="ws-starters">
      <h2 className="section-title" id="ws-starters">
        Starting work from GitHub
      </h2>
      <p className="section-desc">
        Who can start work here by labelling an issue or commenting <span className="code">/gustwork</span> on it. Applies to labels and comments made after you save.
      </p>
      <ActionForm action={setIssueStarters.bind(null, ws.id)} success="GitHub issue settings saved" keepValues inlineError className="stack" style={{ gap: 14 }}>
        <IssueStarterChoices name="starters" legend="Who can start work from issues" value={isIssueStarters(ws.issueStarters) ? ws.issueStarters : ""} inherited={inherited} canLink={canLink} disabled={!!blocked} />
        <p className={strict && linked.length === 0 ? "form-error" : "hint"} role={strict && linked.length === 0 ? "alert" : undefined}>
          {linked.length} of {people.length} {people.length === 1 ? "person" : "people"} who can open this workspace {linked.length === 1 ? "has" : "have"} linked GitHub.
          {strict && linked.length === 0 ? " Nobody can start work from its issues until someone links their account under Your account." : ""}
        </p>
        <div className="row">
          {blocked ? (
            <Unavailable reason={blocked} className="btn btn-md" inline>
              Save GitHub issue settings
            </Unavailable>
          ) : (
            <SubmitButton className="btn btn-md" pendingLabel="Saving…">
              Save GitHub issue settings
            </SubmitButton>
          )}
        </div>
      </ActionForm>
    </section>
  );
}
