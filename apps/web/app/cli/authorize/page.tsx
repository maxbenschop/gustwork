import { deviceCodes } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { CircleAlert, Terminal } from "lucide-react";
import { approveDevice, denyDevice } from "@/app/cli/actions";
import { ActionForm, SubmitButton } from "@/components/forms";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { currentUser, denial } from "@/lib/auth";
import { db } from "@/lib/db";
import { normalizeUserCode } from "@/lib/device";
import { ACCESS_LEVELS, DEFAULT_ACCESS, DEFAULT_TOKEN_DAYS, TOKEN_DAY_OPTIONS } from "@/lib/token-scopes";

export const metadata = { title: "Authorize CLI" };

/** What each access level lets the CLI do, within what your role allows. */
const ACCESS_HINT: Record<(typeof ACCESS_LEVELS)[number]["id"], string> = {
  read: "See workspaces, sessions, runs and insights.",
  write: "Also start sessions, hand off plans, answer the agent's questions and cancel runs.",
  admin: "Also export and apply the organization's configuration (gustwork config).",
};
const daysLabel = (d: number) => (d === 365 ? "1 year" : `${d} days`);

export default async function AuthorizeCliPage({ searchParams }: { searchParams: Promise<{ code?: string }> }) {
  const blocked = await denial("view_workspaces");
  if (blocked) return <NoAccess reason={blocked} />;
  const me = await currentUser();
  const { code: raw = "" } = await searchParams;
  const code = normalizeUserCode(raw);
  const [row] = code ? await db.select().from(deviceCodes).where(eq(deviceCodes.userCode, code)) : [];
  const expired = row && row.expiresAt.getTime() < Date.now() && row.status === "pending";

  let body: React.ReactNode;
  if (!code || !row) {
    body = (
      <form method="get" className="stack" style={{ gap: 12 }}>
        {raw && (
          <div className="form-error" role="alert">
            <CircleAlert size={15} aria-hidden />
            <span>
              No login is waiting for that code. Check it against your terminal, or run <span className="code">gustwork login</span> again.
            </span>
          </div>
        )}
        <label className="field">
          Code shown in your terminal
          <input name="code" className="input code" placeholder="BCDF-GHJK" autoComplete="off" defaultValue={raw} required />
        </label>
        <div className="row">
          <button className="btn btn-primary btn-md">Continue</button>
        </div>
      </form>
    );
  } else if (expired) {
    body = (
      <p role="status">
        This code expired. Run <span className="code">gustwork login</span> again.
      </p>
    );
  } else if (row.status === "approved" || row.status === "consumed") {
    body = (
      <p role="status">
        <strong>CLI authorized.</strong> You can close this tab and go back to your terminal.
      </p>
    );
  } else if (row.status === "denied") {
    body = <p role="status">Cancelled. The CLI was not signed in.</p>;
  } else {
    body = (
      <div className="stack" style={{ gap: 16 }}>
        <div>
          <div className="muted">Check that this matches the code in your terminal</div>
          <div className="code" style={{ fontSize: 28, fontWeight: 600, letterSpacing: "0.08em" }}>
            {row.userCode}
          </div>
        </div>
        <p>
          Signed in as <strong>{me.email}</strong> ({me.role.name}). <span className="code">{row.clientName}</span> will be able to act as you, never beyond what your role allows.
        </p>
        <fieldset className="field choice">
          <legend>Access</legend>
          {ACCESS_LEVELS.map((a) => (
            <label key={a.id} className="choice-row">
              <input type="radio" name="access" value={a.id} form="authorize-cli" defaultChecked={a.id === DEFAULT_ACCESS} aria-describedby={`access-${a.id}`} />
              <span>
                <strong>{a.label}</strong>
                <span id={`access-${a.id}`} className="hint">
                  {ACCESS_HINT[a.id]}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
        <label className="field">
          Expires after
          <select name="days" className="select" form="authorize-cli" defaultValue={String(DEFAULT_TOKEN_DAYS)}>
            {TOKEN_DAY_OPTIONS.map((d) => (
              <option key={d} value={d}>
                {daysLabel(d)}
              </option>
            ))}
          </select>
          <span className="hint">Then run gustwork login again. You can sign the CLI out sooner under Settings, Integrations.</span>
        </label>
        <div className="row">
          <ActionForm action={denyDevice.bind(null, row.userCode)}>
            <SubmitButton className="btn btn-md">Cancel</SubmitButton>
          </ActionForm>
          <ActionForm id="authorize-cli" action={approveDevice.bind(null, row.userCode)}>
            <SubmitButton pendingLabel="Authorizing…">Authorize CLI</SubmitButton>
          </ActionForm>
        </div>
      </div>
    );
  }

  return (
    <div className="page page-form">
      <PageHeader
        kicker={
          <span className="row" style={{ gap: 6 }}>
            <Terminal size={14} /> gustwork login
          </span>
        }
        title="Authorize the Gustwork CLI"
      />
      <div className="card">{body}</div>
    </div>
  );
}
