import { ChevronRight } from "lucide-react";

/**
 * Linear-style page header: a slim sticky bar with the breadcrumb and the page's actions, then
 * (on detail pages, which have a kicker) the object's title in the content, then a one-line
 * description. A page with tabs passes them as `tabs`: they sit right under the bar, and the description
 * follows them. List pages keep their title in the bar only, so the list starts right under it.
 */
export function PageHeader(props: { kicker?: React.ReactNode; title: React.ReactNode; description?: React.ReactNode; actions?: React.ReactNode; tabs?: React.ReactNode }) {
  const detail = !!props.kicker;
  return (
    <>
      <header className="page-bar">
        <div className="crumbs">
          {detail ? (
            <>
              <span className="crumb">{props.kicker}</span>
              <ChevronRight size={14} className="crumb-sep" aria-hidden />
              <span className="crumb crumb-current truncate" aria-hidden>
                {props.title}
              </span>
            </>
          ) : (
            <h1 className="crumb crumb-current">{props.title}</h1>
          )}
        </div>
        {props.actions && <div className="page-actions">{props.actions}</div>}
      </header>
      {props.tabs}
      {(detail || props.description) && (
        <div className="page-intro">
          {detail && <h1 className="page-title">{props.title}</h1>}
          {props.description && <p className="page-desc">{props.description}</p>}
        </div>
      )}
    </>
  );
}
