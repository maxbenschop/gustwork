import { MAX_RETENTION_DAYS, MIN_RETENTION_DAYS, RETENTION_INFO, SCOPED_RETENTION_KINDS, retentionLabel, type RetentionKind, type ScopeRetention } from "@gustwork/core";
import Link from "next/link";
import { ActionForm, SubmitButton, type FormAction } from "@/components/forms";
import { Unavailable } from "@/components/Unavailable";

/**
 * "Retention" for a business unit or a workspace (gustwork#223):
 * one number per kind of data, empty to follow `from` ("the organization", "Payments"). The
 * placeholder says what applies when it is empty. `blocked` is why this person can't change it.
 */
export function ScopeRetentionSettings({
  id,
  title,
  description,
  own,
  inherited,
  from,
  allowLonger,
  action,
  blocked,
}: {
  id: string;
  title: string;
  description: string;
  own: ScopeRetention | null;
  /** What applies to each kind when this scope sets nothing. */
  inherited: Record<RetentionKind, number | null>;
  from: string;
  allowLonger: boolean;
  action: FormAction;
  blocked: string | null;
}) {
  return (
    <section className="section" aria-labelledby={id}>
      <h2 className="section-title" id={id}>
        {title}
      </h2>
      <p className="section-desc">
        {description} Leave a field empty to follow {from}.{" "}
        {allowLonger ? "A period here replaces it, shorter or longer." : `A period here can only be shorter than ${from}'s.`} Held data is never deleted (
        <Link href="/admin/data#holds-title" className="link">
          legal holds
        </Link>
        ).
      </p>
      <ActionForm action={action} success="Retention saved" keepValues inlineError className="stack" style={{ gap: 12 }}>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Data</th>
                <th scope="col">Keep for (days)</th>
              </tr>
            </thead>
            <tbody>
              {SCOPED_RETENTION_KINDS.map((k) => {
                const info = RETENTION_INFO[k];
                const hintId = `${id}-${k}-hint`;
                return (
                  <tr key={k}>
                    <td style={{ whiteSpace: "normal" }}>
                      <label htmlFor={`${id}-${k}`} className="strong">
                        {info.label}
                      </label>
                      <div className="faint" id={hintId}>
                        Without a period here: {retentionLabel(inherited[k]).toLowerCase()}.
                      </div>
                    </td>
                    <td style={{ width: 160 }}>
                      <input
                        id={`${id}-${k}`}
                        name={k}
                        type="number"
                        min={MIN_RETENTION_DAYS}
                        max={!allowLonger && inherited[k] !== null ? inherited[k]! : MAX_RETENTION_DAYS}
                        step={1}
                        className="input"
                        placeholder={inherited[k] === null ? "Keep" : String(inherited[k])}
                        defaultValue={own?.[k] ?? ""}
                        aria-describedby={hintId}
                        disabled={!!blocked}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="row">
          {blocked ? (
            <Unavailable reason={blocked} className="btn btn-md" inline>
              Save retention
            </Unavailable>
          ) : (
            <SubmitButton className="btn btn-md" pendingLabel="Saving…">
              Save retention
            </SubmitButton>
          )}
        </div>
      </ActionForm>
    </section>
  );
}
