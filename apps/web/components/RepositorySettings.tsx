import { FORK_HOST_KINDS, MAX_LINKED_WORKSPACES, repoPathHint } from "@gustwork/core";
import type { workspaces } from "@gustwork/db";
import { setRepositorySettings } from "@/app/actions";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Unavailable } from "@/components/Unavailable";
import { currentUser } from "@/lib/auth";
import { visibleWorkspaces } from "@/lib/cli";
import { hostTerms, onHostOf, workspaceHostKind } from "@/lib/code-host";

/**
 * Which other workspaces' repositories a plan written here may change, and the fork this
 * workspace's runs push to (gustwork#213).
 * `blocked` is why this person can't change them, if they can't.
 */
export async function RepositorySettings({ ws, blocked }: { ws: typeof workspaces.$inferSelect; blocked: string | null }) {
  const [kind, t, all] = await Promise.all([workspaceHostKind(ws), hostTerms(ws), visibleWorkspaces(await currentUser())]);
  const linked = new Set(ws.linkedWorkspaces);
  // One workspace per repository can be linked: another workspace on this one's repository adds nothing.
  // Only workspaces on this one's code host: one change can't span two (gustwork#212).
  const others = (await onHostOf(ws, all)).filter((w) => w.id !== ws.id && w.repo.toLowerCase() !== ws.repo.toLowerCase()).sort((a, b) => a.name.localeCompare(b.name));
  const hidden = ws.linkedWorkspaces.filter((id) => !all.some((w) => w.id === id)).length;
  const forks = FORK_HOST_KINDS.includes(kind);
  const owner = ws.repo.split("/").slice(0, -1).join("/") || "owner";
  const name = ws.repo.split("/").at(-1);
  return (
    <section className="section" aria-labelledby="ws-repositories">
      <h2 className="section-title" id="ws-repositories">
        Repositories
      </h2>
      <p className="section-desc">
        For a change that crosses repositories, and for teams that take every change from a fork. Applies to plans handed off, and runs that start, after you save.
      </p>
      <ActionForm action={setRepositorySettings.bind(null, ws.id)} success="Repository settings saved" keepValues inlineError className="stack" style={{ gap: 14 }}>
        <fieldset className="field choice" disabled={!!blocked} aria-describedby="ws-linked-hint">
          <legend>Linked workspaces</legend>
          {others.length === 0 ? (
            <p className="hint" style={{ margin: 0 }}>
              No other workspace to link yet. Create a workspace for the other repository first.
            </p>
          ) : (
            others.map((w) => (
              <label key={w.id} className="choice-row">
                <input type="checkbox" name="linked" value={w.id} defaultChecked={linked.has(w.id)} />
                <span>
                  <strong>{w.name}</strong>
                  <span className="hint code">{w.repo}</span>
                </span>
              </label>
            ))
          )}
          <span id="ws-linked-hint" className="hint">
            A plan written here may have steps in these repositories, up to {MAX_LINKED_WORKSPACES}. A step names its repository with a line <span className="code">Repository: {owner}/other</span>;
            the agent that plans is told so. Gustwork works through the repositories in the plan&apos;s order, opens {t.changes} in each and links them. Each run pushes to its own repository only
            and may read the others. The plan must also meet each linked workspace&apos;s approval rule.
            {hidden > 0 && ` ${hidden} linked ${hidden === 1 ? "workspace is" : "workspaces are"} not shown because you can't open ${hidden === 1 ? "it" : "them"}; ${hidden === 1 ? "it stays" : "they stay"} linked.`}
          </span>
        </fieldset>
        <label className="field">
          Push to a fork
          <input
            name="fork"
            className="input code"
            defaultValue={ws.pushFork ?? ""}
            placeholder={`gustwork-bot/${name}`}
            spellCheck={false}
            autoComplete="off"
            aria-describedby="ws-fork-hint"
            style={{ maxWidth: 360 }}
            disabled={!!blocked || (!forks && !ws.pushFork)}
          />
          <span id="ws-fork-hint" className="hint">
            {forks ? (
              <>
                A fork of <span className="code">{ws.repo}</span>, as {repoPathHint(kind)}. Runs fetch <span className="code">{ws.repo}</span>, push their branches to the fork and open {t.changes}{" "}
                in <span className="code">{ws.repo}</span> from it, so Gustwork&apos;s {t.credential} needs no write access to <span className="code">{ws.repo}</span>. It must be able to push to
                the fork. Leave empty to push to <span className="code">{ws.repo}</span> itself.
              </>
            ) : (
              <>
                Not available on {t.name} yet: Gustwork can open {t.changes} from a fork on GitHub and GitLab only.{ws.pushFork ? " Clear the field: runs of this workspace fail while it is set." : ""}
              </>
            )}
          </span>
        </label>
        <div className="row">
          {blocked ? (
            <Unavailable reason={blocked} className="btn btn-md" inline>
              Save repository settings
            </Unavailable>
          ) : (
            <SubmitButton className="btn btn-md" pendingLabel="Saving…">
              Save repository settings
            </SubmitButton>
          )}
        </div>
      </ActionForm>
    </section>
  );
}
