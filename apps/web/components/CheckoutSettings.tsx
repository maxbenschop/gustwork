import { MAX_SUBMODULE_REPOS, MAX_WORKSPACE_PATHS, repoPathHint } from "@gustwork/core";
import type { workspaces } from "@gustwork/db";
import { setCheckoutSettings } from "@/app/actions";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Unavailable } from "@/components/Unavailable";
import { workspaceHostKind } from "@/lib/code-host";

/**
 * Which directories of a monorepo this workspace covers, whether clones leave file contents
 * for later (gustwork#206), and which other repositories
 * its submodules may come from (gustwork#208).
 * `blocked` is why this person can't change them, if they can't.
 */
export async function CheckoutSettings({ ws, blocked }: { ws: typeof workspaces.$inferSelect; blocked: string | null }) {
  const kind = await workspaceHostKind(ws);
  // "acme/api" → "acme/shared-lib": an example in the shape this host names repositories.
  const example = `${ws.repo.split("/").slice(0, -1).join("/") || "owner"}/shared-lib`;
  return (
    <section className="section" aria-labelledby="ws-checkout">
      <h2 className="section-title" id="ws-checkout">
        Checkout
      </h2>
      <p className="section-desc">
        For a large repository: limit this workspace to its own directories and keep clones small. For one with submodules: say which repositories they may come from. Applies to runs that start
        after you save.
      </p>
      <ActionForm action={setCheckoutSettings.bind(null, ws.id)} success="Checkout settings saved" keepValues inlineError className="stack" style={{ gap: 14 }}>
        <fieldset className="stack" style={{ gap: 14, border: 0, padding: 0, margin: 0 }} disabled={!!blocked}>
          <label className="field">
            Directories
            <textarea
              name="paths"
              className="textarea code"
              rows={Math.min(8, Math.max(3, ws.paths.length + 1))}
              defaultValue={ws.paths.join("\n")}
              placeholder={"services/payments\nlibs/shared"}
              spellCheck={false}
              autoComplete="off"
              aria-describedby="ws-paths-hint"
              style={{ maxWidth: 520 }}
            />
            <span id="ws-paths-hint" className="hint">
              One per line, from the repository root, up to {MAX_WORKSPACE_PATHS}. Runs check out only these directories and the files in the root, and agents are told to stay inside them. A
              change elsewhere still goes into the branch and is flagged in the run log. Code search covers the whole repository. Leave empty for the whole repository.
            </span>
          </label>
          <label className="choice-row">
            <input type="checkbox" name="partial" defaultChecked={ws.partialClone} />
            <span>
              <strong>Download file contents on demand</strong>
              <span className="hint">
                A clone gets the commits and directory listings first, and each file when something reads it (a partial clone). Turn this off only when your code host&apos;s git server refuses
                partial clones: runs then download every file up front.
              </span>
            </span>
          </label>
          <label className="field">
            Submodule repositories
            <textarea
              name="submodules"
              className="textarea code"
              rows={Math.min(8, Math.max(2, ws.submoduleRepos.length + 1))}
              defaultValue={ws.submoduleRepos.join("\n")}
              placeholder={example}
              spellCheck={false}
              autoComplete="off"
              aria-describedby="ws-submodules-hint"
              style={{ maxWidth: 520 }}
            />
            <span id="ws-submodules-hint" className="hint">
              One per line, as {repoPathHint(kind)}, up to {MAX_SUBMODULE_REPOS}. Runs may fetch these repositories, never push to them, and check out the submodules that point at them. A
              submodule in <span className="code">{ws.repo}</span> itself needs no entry. One in any other repository stays empty, and the run log names it. Leave empty when the repository has no
              submodules.
            </span>
          </label>
        </fieldset>
        <div className="row">
          {blocked ? (
            <Unavailable reason={blocked} className="btn btn-md" inline>
              Save checkout settings
            </Unavailable>
          ) : (
            <SubmitButton className="btn btn-md" pendingLabel="Saving…">
              Save checkout settings
            </SubmitButton>
          )}
        </div>
      </ActionForm>
    </section>
  );
}
