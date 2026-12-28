/**
 * Loading skeletons (docs/design/README.md, "Loading"). A skeleton is the real page with the data
 * missing: the bar, titles, column headers, tab and chip labels are real text from the first frame;
 * only values are bones. Built from the same layout classes as the page, so nothing moves when the
 * data arrives. Bones fade in after 120ms (fast loads never flash) and share one sweep across the
 * viewport; with reduced motion they stand still.
 *
 * Every loading.tsx has one `<LoadingStatus>` for screen readers; bones are aria-hidden.
 */

import { ChevronRight } from "lucide-react";

/** Width variation per row, so a column of bones reads as text, not a bar chart. Fixed: no hydration drift. */
const VARY = [1, 0.72, 0.88, 0.6, 0.94, 0.68, 0.8, 0.56];
export const vary = (width: number, row: number) => Math.round(width * VARY[row % VARY.length]!);

type Size = number | string;

/** One bone. Default height is a line of 13px text. */
export function Bone({ w = "100%", h = 10, round, className, style }: { w?: Size; h?: number; round?: boolean; className?: string; style?: React.CSSProperties }) {
  return <span aria-hidden className={`skeleton${round ? " skeleton-round" : ""}${className ? ` ${className}` : ""}`} style={{ width: w, height: h, ...style }} />;
}

/** The only thing a screen reader hears while a page loads. */
export function LoadingStatus({ children }: { children: React.ReactNode }) {
  return (
    <span className="sr-only" role="status">
      {children}
    </span>
  );
}

/**
 * The sticky page bar: a list page's real title, or "Parent › [bone]" for a detail page.
 * `parent: true` when the parent is data too (a workspace name).
 */
export function SkeletonBar({ title, parent, actions = 0 }: { title?: string; parent?: string | true; actions?: number }) {
  return (
    <header className="page-bar">
      <div className="crumbs">
        {parent ? (
          <>
            {parent === true ? <Bone w={96} h={12} /> : <span className="crumb">{parent}</span>}
            <ChevronRight size={14} className="crumb-sep" aria-hidden />
            {title ? <span className="crumb crumb-current">{title}</span> : <Bone w={160} h={12} />}
          </>
        ) : title ? (
          <h1 className="crumb crumb-current">{title}</h1>
        ) : (
          <Bone w={120} h={12} />
        )}
      </div>
      {actions > 0 && (
        <div className="page-actions">
          {Array.from({ length: actions }, (_, i) => (
            <Bone key={i} w={i === actions - 1 ? 112 : 132} h={30} className="skeleton-control" />
          ))}
        </div>
      )}
    </header>
  );
}

/** A detail page's title (22px) and optional one-line description. */
export function SkeletonTitle({ w = 280, description = false, badge = false }: { w?: number; description?: boolean; badge?: boolean }) {
  return (
    <div className="page-intro" aria-hidden>
      <div className="row" style={{ gap: 10, minHeight: 32 }}>
        <Bone w={w} h={20} />
        {badge && <Bone w={64} h={20} round />}
      </div>
      {description && <Bone w={360} style={{ marginTop: 12 }} />}
    </div>
  );
}

/** Real filter chips with "–" for counts. */
export function SkeletonChips({ labels, label }: { labels: string[]; label: string }) {
  return (
    <nav className="chips" aria-label={label}>
      {labels.map((l, i) => (
        <span key={l} className="chip" aria-current={i === 0 ? "page" : undefined}>
          {l}
          <span className="count">–</span>
        </span>
      ))}
    </nav>
  );
}

/** Real tabs in their real order, `current` marked. */
export function SkeletonTabs({ labels, current = 0 }: { labels: string[]; current?: number }) {
  return (
    <nav className="tabs" aria-hidden>
      {labels.map((l, i) => (
        <span key={l} className="tab" aria-current={i === current ? "page" : undefined}>
          {l}
        </span>
      ))}
    </nav>
  );
}

/** A summary strip (Started · Duration · …) with real labels. */
export function SkeletonSummary({ items }: { items: { label: string; w?: number }[] }) {
  return (
    <dl className="summary" aria-hidden>
      {items.map((it) => (
        <div key={it.label}>
          <dt>{it.label}</dt>
          <dd>
            <Bone w={it.w ?? 72} style={{ margin: "5px 0 3px" }} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

export interface SkeletonColumn {
  /** Real header text; omit for a headerless column (row actions). */
  label?: string;
  /** Bone width in px; varied per row. */
  w: number;
  /** Column role, as on the real table: "grow" takes the spare width, "when"/"num" align right. */
  role?: "grow" | "when" | "num";
  /** A status pill instead of a text bone. */
  pill?: boolean;
  /** Keep every row the same width (dates, short values). */
  fixed?: boolean;
}

/**
 * A table with real headers and bone rows. Put it directly in `.page` (or a `.section`) to run edge
 * to edge like the real list.
 */
export function SkeletonTable({ columns, rows = 6, header = true }: { columns: SkeletonColumn[]; rows?: number; header?: boolean }) {
  return (
    <div className="table-wrap" aria-hidden>
      <table className="table skeleton-table">
        {header && (
          <thead>
            <tr>
              {columns.map((c, i) => (
                <th key={i} className={c.role}>
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
        )}
        <tbody>
          {Array.from({ length: rows }, (_, r) => (
            <tr key={r}>
              {columns.map((c, i) => (
                <td key={i} className={c.role}>
                  {c.pill ? <Bone w={vary(c.w, r + i)} h={20} round /> : <Bone w={c.fixed ? c.w : vary(c.w, r + i)} className={c.role === "when" || c.role === "num" ? "skeleton-end" : undefined} />}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Lines of prose: full width, the last one short. */
export function SkeletonLines({ lines = 3, last = 0.6, gap = 10 }: { lines?: number; last?: number; gap?: number }) {
  return (
    <div className="skeleton-lines" style={{ gap }} aria-hidden>
      {Array.from({ length: lines }, (_, i) => (
        <Bone key={i} w={i === lines - 1 ? `${Math.round(last * 100)}%` : `${100 - (i % 3) * 4}%`} />
      ))}
    </div>
  );
}

/** A label/value list, like a details rail. */
export function SkeletonFacts({ labels }: { labels: string[] }) {
  return (
    <dl className="details" aria-hidden>
      {labels.map((l, i) => (
        <div key={l}>
          <dt>{l}</dt>
          <dd>
            <Bone w={vary(150, i)} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Rows of a plain list (inbox items, activity, PR stack): an icon bone, a title and a detail line, a time. */
export function SkeletonList({ rows = 6, icon = true, detail = true, time = true, dense = false }: { rows?: number; icon?: boolean; detail?: boolean; time?: boolean; dense?: boolean }) {
  return (
    <ul className={`skeleton-list${dense ? " dense" : ""}`} aria-hidden>
      {Array.from({ length: rows }, (_, r) => (
        <li key={r}>
          {icon && <Bone w={20} h={20} round />}
          <div className="skeleton-lines" style={{ gap: 8 }}>
            <Bone w={vary(260, r)} />
            {detail && <Bone w={vary(420, r + 3)} h={8} className="skeleton-faint" />}
          </div>
          {time && <Bone w={44} className="skeleton-end" />}
        </li>
      ))}
    </ul>
  );
}
