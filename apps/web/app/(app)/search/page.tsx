import type { Metadata } from "next";
import Link from "next/link";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { SearchForm } from "@/components/SearchField";
import { Time } from "@/components/Time";
import { denial } from "@/lib/auth";
import { searchAll, snippet } from "@/lib/search";

type Props = { searchParams: Promise<{ q?: string }> };

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const q = ((await searchParams).q ?? "").trim();
  return { title: q ? `Search: ${q}` : "Search" };
}

/** Text around the match with the match highlighted, or nothing. */
function Snippet({ text, term }: { text: string | null | undefined; term: string }) {
  const s = snippet(text, term);
  if (!s) return null;
  return (
    <span className="snippet">
      {s.before}
      <mark>{s.match}</mark>
      {s.after}
    </span>
  );
}

/** A title with the match highlighted when it is in the title. */
function Hl({ text, term }: { text: string; term: string }) {
  const i = text.toLowerCase().indexOf(term.toLowerCase());
  if (i < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + term.length)}</mark>
      {text.slice(i + term.length)}
    </>
  );
}

const clip = (px: number) => ({ "--clip": `${px}px` }) as React.CSSProperties;

export default async function SearchPage({ searchParams }: Props) {
  const blocked = await denial("view_workspaces");
  if (blocked) return <NoAccess reason={blocked} />;
  const term = ((await searchParams).q ?? "").trim().slice(0, 200);
  const { workspaces: ws, sessions: ss, plans: ps } = term ? await searchAll(term) : { workspaces: [], sessions: [], plans: [] };
  const total = ws.length + ss.length + ps.length;

  return (
    <div className="page page-read">
      <PageHeader
        title="Search"
        description={term ? `${total === 1 ? "1 result" : `${total} results`} for "${term}"` : "Search workspaces, sessions, messages and plans."}
      />
      <div className="search-page-field">
        <SearchForm q={term} />
      </div>
      {term && total === 0 && (
        <div className="empty">
          <strong>Nothing matches "{term}"</strong>
          <p>Search looks at workspace names and repositories, session titles and messages, and plan titles and text.</p>
        </div>
      )}
      {ws.length > 0 && (
        <section className="section" style={{ marginTop: 8 }} aria-labelledby="sr-ws">
          <h2 className="section-sub" id="sr-ws" style={{ marginBottom: 4 }}>
            Workspaces
          </h2>
          <div className="table-wrap">
            <table className="table">
              <tbody>
                {ws.map((w) => (
                  <tr key={w.id}>
                    <td>
                      <Link href={`/w/${w.id}`} className="cell">
                        <span className="cell-clip" style={clip(360)}>
                          <Hl text={w.name} term={term} />
                        </span>
                      </Link>
                    </td>
                    <td className="code dim">
                      <span className="cell-clip" style={clip(320)}>
                        <Hl text={w.repo} term={term} />
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {ps.length > 0 && (
        <section className="section" aria-labelledby="sr-plans">
          <h2 className="section-sub" id="sr-plans" style={{ marginBottom: 4 }}>
            Plans
          </h2>
          <div className="table-wrap">
            <table className="table results">
              <tbody>
                {ps.map(({ p, s, wsName, hit }) => (
                  <tr key={p.id}>
                    <td>
                      <Link href={`/w/${s.workspaceId}/s/${s.id}`} className="cell">
                        <span className="cell-clip" style={clip(520)}>
                          <Hl text={p.title} term={term} />
                        </span>
                      </Link>
                      <Snippet text={hit} term={term} />
                    </td>
                    <td>
                      <span className="cell-clip" style={clip(180)}>
                        {wsName}
                      </span>
                    </td>
                    <td className="num dim">
                      <Time date={p.createdAt} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {ss.length > 0 && (
        <section className="section" aria-labelledby="sr-sessions">
          <h2 className="section-sub" id="sr-sessions" style={{ marginBottom: 4 }}>
            Sessions
          </h2>
          <div className="table-wrap">
            <table className="table results">
              <tbody>
                {ss.map(({ s, wsName, hit }) => (
                  <tr key={s.id}>
                    <td>
                      <Link href={`/w/${s.workspaceId}/s/${s.id}`} className="cell">
                        <span className="cell-clip" style={clip(520)}>
                          <Hl text={s.title} term={term} />
                        </span>
                      </Link>
                      {!s.title.toLowerCase().includes(term.toLowerCase()) && <Snippet text={hit} term={term} />}
                    </td>
                    <td>
                      <span className="cell-clip" style={clip(180)}>
                        {wsName}
                      </span>
                    </td>
                    <td className="num dim">
                      <Time date={s.createdAt} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
