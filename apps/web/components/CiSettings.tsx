import { MAX_CI_FIXES, MAX_IGNORED_CHECKS, NO_CI_GRACE_MINUTES, requiredChecksNote } from "@gustwork/core";
import type { workspaces } from "@gustwork/db";
import { setCiSettings } from "@/app/actions";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Unavailable } from "@/components/Unavailable";
import { hostTerms, workspaceHostKind } from "@/lib/code-host";

/**
 * Whether runs wait for CI, how many CI fix pushes one run may make (gustwork#196) and which
 * checks the CI loop leaves alone (gustwork#210). `blocked` is why this person can't change them,
 * if they can't.
 */
export async function CiSettings({ ws, blocked }: { ws: typeof workspaces.$inferSelect; blocked: string | null }) {
  const t = await hostTerms(ws);
  const kind = await workspaceHostKind(ws);
  const ignored = ws.ciIgnoreChecks ?? [];
  return (
    <section className="section" aria-labelledby="ws-ci">
      <h2 className="section-title" id="ws-ci">
        CI
      </h2>
      <p className="section-desc">
        How agents wait for CI after they push. A repository with no CI is noticed after {NO_CI_GRACE_MINUTES} minutes either way. Applies to runs that start after you save.
      </p>
      <ActionForm action={setCiSettings.bind(null, ws.id)} success="CI settings saved" keepValues inlineError className="stack" style={{ gap: 14 }}>
        <fieldset className="stack" style={{ gap: 14, border: 0, padding: 0, margin: 0 }} disabled={!!blocked}>
          <label className="choice-row">
            <input type="checkbox" name="dontWait" defaultChecked={!ws.ciWait} />
            <span>
              <strong>Don&apos;t wait for CI</strong>
              <span className="hint">
                Agents still run the repository&apos;s local checks before each push. {t.Changes} go straight to review, marked Not checked by CI.
              </span>
            </span>
          </label>
          <label className="field">
            CI fix pushes per run
            <select name="maxFixes" className="select" defaultValue={ws.ciMaxFixes === null ? "none" : String(ws.ciMaxFixes)} aria-describedby="ws-ci-fixes-hint" style={{ maxWidth: 360 }}>
              <option value="none">No limit</option>
              <option value="0">None: never push a CI fix</option>
              {Array.from({ length: MAX_CI_FIXES }, (_, i) => (
                <option key={i + 1} value={String(i + 1)}>
                  {i + 1}
                </option>
              ))}
            </select>
            <span id="ws-ci-fixes-hint" className="hint">
              Counted across every {t.abbr} of a stack. Once they are used up, a stacked {t.abbr} whose CI fails goes to review as it is, marked CI failed, not fixed; a run with a single{" "}
              {t.abbr} stops with Needs you. Each push starts a CI run, so this also limits CI minutes.
            </span>
          </label>
          <label className="field">
            Checks to ignore
            <textarea
              name="ignoreChecks"
              className="textarea code"
              rows={Math.min(8, Math.max(3, ignored.length + 1))}
              defaultValue={ignored.join("\n")}
              placeholder={"coverage/*\nPreview deploy"}
              spellCheck={false}
              autoComplete="off"
              aria-describedby="ws-ci-ignore-hint"
              style={{ maxWidth: 520 }}
            />
            <span id="ws-ci-ignore-hint" className="hint">
              One check name per line, up to {MAX_IGNORED_CHECKS}; <span className="code">*</span> stands for any text. Agents don&apos;t wait for these checks and don&apos;t try to fix them, whether
              they fail or never finish; the run page lists them. {requiredChecksNote(kind)} A repository can add its own under <span className="code">ci.ignoreChecks</span> in{" "}
              <span className="code">.gustwork/config.yml</span>. Leave empty to ignore none.
            </span>
          </label>
        </fieldset>
        <div className="row">
          {blocked ? (
            <Unavailable reason={blocked} className="btn btn-md" inline>
              Save CI settings
            </Unavailable>
          ) : (
            <SubmitButton className="btn btn-md" pendingLabel="Saving…">
              Save CI settings
            </SubmitButton>
          )}
        </div>
      </ActionForm>
    </section>
  );
}
