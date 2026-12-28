import { isHosted } from "@gustwork/db";
import { notFound } from "next/navigation";
import { runningSource } from "@/lib/source";

export const metadata = { title: "Source code" };

/**
 * Hosted: the source of the code this server runs, as the AGPL asks of a network service
 * (docs/hosted.md section 6). Public, on every hosted address. A self-hosted install is the
 * operator's own to publish.
 */
export default function SourcePage() {
  if (!isHosted()) notFound();
  const src = runningSource();
  return (
    <div className="auth-card">
      <h1>Source code</h1>
      <p>
        Gustwork is free software under the GNU Affero General Public License, version 3. You can read, change and run the code that serves this page.
      </p>
      <dl className="stack" style={{ gap: 4 }}>
        <dt className="faint">Running</dt>
        <dd>
          {src.version ? `Version ${src.version}, ` : ""}
          {src.commit ? <code>commit {src.commit}</code> : "an unreleased build (no commit recorded)"}
        </dd>
        <dt className="faint">Source</dt>
        <dd>
          <a className="link" href={src.url} rel="noreferrer">
            {src.url}
          </a>
        </dd>
      </dl>
    </div>
  );
}
