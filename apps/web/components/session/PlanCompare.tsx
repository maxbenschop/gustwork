"use client";

import { ChevronDown, ChevronUp, ChevronsUpDown, X } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Markdown } from "@/components/Markdown";
import type { Block, BlockOp, Detail, Piece, PlanDiff, SectionDiff } from "@/lib/plan-diff";

export interface CompareNote {
  kind: "comment" | "strike";
  quote: string;
  body: string;
  /** The change that touched the quoted passage, if one did. */
  change: number | null;
  /** The thread in the plan. */
  href: string;
}

type Side = "old" | "new";
const SIDE_BY_SIDE_MIN = 1100;

const sectionLabel = (s: SectionDiff) => s.title || "Introduction";

/** Inline and side-by-side diff between two plan versions. Model output is rendered as Markdown, never raw HTML. */
export function PlanCompare(props: {
  diff: PlanDiff | null;
  base: number;
  target: number;
  versions: number[];
  /** The two versions were picked newest first; the older one is shown as removed. */
  swapped: boolean;
  notes: CompareNote[];
  agentSummary: string | null;
  /** Leave compare mode for the latest version. */
  doneHref: string;
  /** The newer version on its own. */
  targetHref: string;
  /** Pane is expanded: side by side is allowed when wide enough. */
  expanded: boolean;
}) {
  const { diff } = props;
  const router = useRouter();
  const params = useSearchParams();
  const rootRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<"inline" | "split">("inline");
  const [wide, setWide] = useState(false);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [at, setAt] = useState(0);
  const [announce, setAnnounce] = useState("");

  const setParams = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(patch)) next.set(k, v);
    router.push(`?${next.toString()}`, { scroll: false });
  };

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWide((e?.contentRect.width ?? 0) >= SIDE_BY_SIDE_MIN));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const split = layout === "split" && wide && props.expanded;

  const total = diff?.changes ?? 0;
  const go = useCallback(
    (to: number) => {
      if (!total) return;
      const n = ((to - 1 + total) % total) + 1;
      const el = rootRef.current?.querySelector<HTMLElement>(`[data-change="${n}"]`);
      if (!el) return;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.focus({ preventScroll: true });
      setAt(n);
      setAnnounce(`Change ${n} of ${total}, in ${el.dataset.section}`);
    },
    [total],
  );
  // "[" and "]" step through changes, as in the summary bar.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || t?.closest("input,textarea,select,[contenteditable=true]")) return;
      if (e.key === "]") go(at + 1);
      if (e.key === "[") go(at <= 1 ? total : at - 1);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [at, go, total]);

  const pick = (which: "base" | "target", value: number) => {
    const other = which === "base" ? props.target : props.base;
    const [lo, hi] = value < other ? [value, other] : [other, value];
    if (lo === hi) return;
    setParams({ v: String(hi), compare: String(lo) });
  };
  const select = (which: "base" | "target", value: number) => (
    <label className="version-select">
      <select value={value} onChange={(e) => pick(which, Number(e.target.value))} aria-label={which === "base" ? "Older version" : "Newer version"}>
        {[...props.versions].reverse().map((v) => (
          <option key={v} value={v} disabled={v === (which === "base" ? props.target : props.base)}>
            Version {v}
          </option>
        ))}
      </select>
      <ChevronsUpDown size={13} aria-hidden="true" />
    </label>
  );

  const summary = !diff
    ? null
    : diff.changes === 0
      ? `No changes between Version ${props.base} and Version ${props.target}.`
      : `${count(diff.sectionsChanged, "section")} changed. ${count(diff.additions, "addition")}, ${count(diff.removals, "removal")}.`;

  // Runs of unchanged sections collapse to "4 unchanged sections".
  const groups: (SectionDiff | { same: SectionDiff[]; id: number })[] = [];
  diff?.sections.forEach((s, i) => {
    const last = groups.at(-1);
    if (s.status !== "same") groups.push(s);
    else if (last && "same" in last) last.same.push(s);
    else groups.push({ same: [s], id: i });
  });

  return (
    <div className="plan-body" ref={rootRef}>
      <div className="compare-bar">
        <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
          <span className="muted">Compare</span>
          {select("base", props.base)}
          <span className="muted">with</span>
          {select("target", props.target)}
          <span className="grow" />
          {props.expanded && wide && (
            <div className="seg-group" role="group" aria-label="Layout">
              <button type="button" className="seg-btn" aria-pressed={layout === "inline"} onClick={() => setLayout("inline")}>
                Inline
              </button>
              <button type="button" className="seg-btn" aria-pressed={layout === "split"} onClick={() => setLayout("split")}>
                Side by side
              </button>
            </div>
          )}
          <Link href={props.doneHref} className="btn" scroll={false}>
            <X size={14} /> Done comparing
          </Link>
        </div>
        {diff ? (
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <span className="compare-summary">{summary}</span>
            {props.swapped && <span className="faint">Older version shown as removed.</span>}
            <span className="grow" />
            {total > 0 && (
              <>
                <span className="faint" aria-hidden="true">
                  {at ? `${at} of ${total}` : `${count(total, "change")}`}
                </span>
                <button type="button" className="btn" onClick={() => go(at <= 1 ? total : at - 1)} title="Previous change ([)" aria-keyshortcuts="[">
                  <ChevronUp size={14} /> Previous change
                </button>
                <button type="button" className="btn" onClick={() => go(at + 1)} title="Next change (])" aria-keyshortcuts="]">
                  <ChevronDown size={14} /> Next change
                </button>
              </>
            )}
          </div>
        ) : null}
        <div className="sr-only" role="status" aria-live="polite">
          {announce}
        </div>
      </div>

      <div className="plan-scroll">
        <div className="plan-doc compare-doc">
          {!diff ? (
            <p className="compare-empty" role="alert">
              Couldn&apos;t compare these versions. Open them separately or try again.
            </p>
          ) : (
            <>
              {(props.notes.length > 0 || props.agentSummary) && (
                <div className="compare-why">
                  {props.notes.length > 0 && (
                    <>
                      <div className="compare-why-head">Review threads included in this revision</div>
                      <ul>
                        {props.notes.map((n, i) => (
                          <li key={i}>
                            <span className="annot-quote" data-kind={n.kind}>
                              {n.quote}
                            </span>
                            {n.kind === "strike" ? <span className="faint"> Marked for removal.</span> : <span> {n.body}</span>}{" "}
                            <Link href={n.href} className="link" scroll={false}>
                              Open thread
                            </Link>{" "}
                            {n.change ? (
                              <button type="button" className="link link-btn" onClick={() => go(n.change!)}>
                                See change {n.change}
                              </button>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                  {props.agentSummary && (
                    <details className="compare-agent">
                      <summary>Agent&apos;s summary</summary>
                      <div className="prose">
                        <Markdown>{props.agentSummary}</Markdown>
                      </div>
                      <p className="faint">The diff below is the source of truth.</p>
                    </details>
                  )}
                </div>
              )}
              {diff.changes === 0 && <p className="compare-empty">No changes between Version {props.base} and Version {props.target}.</p>}
              {diff.rewritten && (
                <p className="compare-rewrite">
                  Most of this plan changed, so sections are marked as a whole.{" "}
                  <Link href={props.targetHref} className="link" scroll={false}>
                    Read Version {props.target} in full
                  </Link>
                </p>
              )}
              <div className={`prose compare-prose${split ? " split" : ""}`}>
                {split && (
                  <div className="split-row split-head" aria-hidden="true">
                    <div>Version {props.base}</div>
                    <div>Version {props.target}</div>
                  </div>
                )}
                {groups.map((g) =>
                  "same" in g ? (
                    open.has(g.id) ? (
                      g.same.map((s, i) => <SectionView key={`${g.id}-${i}`} s={s} rewritten={diff.rewritten} split={split} />)
                    ) : (
                      <div key={g.id} className="compare-fold">
                        <span>{count(g.same.length, "unchanged section")}</span>
                        <button type="button" className="btn btn-ghost" onClick={() => setOpen((o) => new Set(o).add(g.id))}>
                          Show
                        </button>
                      </div>
                    )
                  ) : (
                    <SectionView key={`${g.status}-${g.title}-${g.n ?? ""}`} s={g} rewritten={diff.rewritten} split={split} />
                  ),
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function count(n: number, word: string) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Wraps a navigable change so "Next change" can focus it. */
function Mark({ n, section, children, className }: { n?: number; section: string; children: React.ReactNode; className?: string }) {
  if (!n) return <>{children}</>;
  return (
    <div className={`change-anchor${className ? ` ${className}` : ""}`} data-change={n} data-section={section} tabIndex={-1} aria-label={`Change ${n}`}>
      {children}
    </div>
  );
}

function SectionView({ s, rewritten, split }: { s: SectionDiff; rewritten: boolean; split: boolean }) {
  const label = sectionLabel(s);
  const badge =
    s.status === "added" ? (
      <span className="diff-badge add">Added section</span>
    ) : s.status === "removed" ? (
      <span className="diff-badge del">Removed section</span>
    ) : s.movedFrom !== undefined ? (
      <span className="diff-badge">{s.movedFrom ? `Moved from after ${s.movedFrom.replace(/[*_`]/g, "")}` : "Moved from the top"}</span>
    ) : rewritten && s.status === "changed" ? (
      <span className="diff-badge">Changed</span>
    ) : null;
  const heading = s.title ? (
    <h2 className="compare-h2">
      {s.titlePieces ? <Pieces pieces={s.titlePieces} /> : s.status === "added" ? <ins>{plainTitle(s.title)}</ins> : s.status === "removed" ? <del>{plainTitle(s.title)}</del> : plainTitle(s.title)}
      {badge}
    </h2>
  ) : badge ? (
    <div>{badge}</div>
  ) : null;

  // Rewrites: section-level marks only.
  if (rewritten && s.status !== "same") {
    const body =
      s.status === "removed" ? (
        <del className="diff-block">
          <Markdown>{s.oldSource}</Markdown>
        </del>
      ) : s.status === "added" ? (
        <ins className="diff-block">
          <Markdown>{s.newSource}</Markdown>
        </ins>
      ) : (
        <Markdown>{s.newSource}</Markdown>
      );
    return (
      <section className="plan-section">
        <Mark n={s.n} section={label}>
          {heading}
          {body}
        </Mark>
      </section>
    );
  }

  if (split) {
    return (
      <section className="plan-section">
        <Mark n={s.n} section={label}>
          {heading}
        </Mark>
        {s.ops.map((op, i) => (
          <Mark key={i} n={opN(op)} section={label} className="split-row">
            <div>{op.op === "ins" ? null : <OpView op={op} side="old" />}</div>
            <div>{op.op === "del" ? null : <OpView op={op} side="new" />}</div>
          </Mark>
        ))}
      </section>
    );
  }

  return (
    <section className="plan-section">
      <Mark n={s.n} section={label}>
        {heading}
        {s.n && (s.status === "added" || s.status === "removed") ? s.ops.map((op, i) => <OpView key={i} op={op} side="both" />) : null}
      </Mark>
      {s.n && (s.status === "added" || s.status === "removed")
        ? null
        : s.ops.map((op, i) => (
            <Mark key={i} n={opN(op)} section={label}>
              <OpView op={op} side="both" />
            </Mark>
          ))}
    </section>
  );
}

const opN = (op: BlockOp) => (op.op === "same" ? undefined : op.n);
const plainTitle = (t: string) => t.replace(/[*_`]/g, "");

function OpView({ op, side }: { op: BlockOp; side: Side | "both" }) {
  if (op.op === "same") return <BlockMd block={op.block} />;
  if (op.op === "ins")
    return (
      <ins className="diff-block">
        <BlockMd block={op.block} />
      </ins>
    );
  if (op.op === "del")
    return (
      <del className="diff-block">
        <BlockMd block={op.block} />
      </del>
    );
  if (op.op !== "change") return null;
  return <Changed block={side === "old" ? op.old : op.new} detail={op.detail} side={side} />;
}

/** An unchanged, added or removed block, rendered from its own Markdown. */
function BlockMd({ block }: { block: Block }) {
  return (
    <div className={`diff-unit kind-${block.kind}`} style={block.kind === "item" && block.depth ? { marginLeft: block.depth * 20 } : undefined}>
      <Markdown>{block.source}</Markdown>
    </div>
  );
}

const keep = (side: Side | "both") => (p: Piece) => side === "both" || p.op === "same" || (side === "old" ? p.op === "del" : p.op === "ins");

function Pieces({ pieces, side = "both" }: { pieces: Piece[]; side?: Side | "both" }) {
  return (
    <>
      {pieces.filter(keep(side)).map((p, i) => (p.op === "ins" ? <ins key={i}>{p.text}</ins> : p.op === "del" ? <del key={i}>{p.text}</del> : <Fragment key={i}>{p.text}</Fragment>))}
    </>
  );
}

/** A block with word, line or cell changes. Text only: inline Markdown is shown as plain text here. */
function Changed({ block, detail, side }: { block: Block; detail: Detail; side: Side | "both" }) {
  if (detail.kind === "lines") {
    return (
      <pre className="diff-unit">
        <code>
          {detail.lines.filter(keep(side)).map((l, i) => {
            const text = `${l.text}\n`;
            return l.op === "ins" ? <ins key={i}>{text}</ins> : l.op === "del" ? <del key={i}>{text}</del> : <Fragment key={i}>{text}</Fragment>;
          })}
        </code>
      </pre>
    );
  }
  if (detail.kind === "table") {
    const rows = detail.rows.filter((r) => side === "both" || r.op === "same" || r.op === "change" || (side === "old" ? r.op === "del" : r.op === "ins"));
    return (
      <div className="diff-unit table-scroll">
        <table className="diff-table">
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className={r.op === "ins" ? "row-ins" : r.op === "del" ? "row-del" : undefined}>
                {r.op === "change"
                  ? r.cells.map((c, j) => (
                      <td key={j}>
                        <Pieces pieces={c} side={side} />
                      </td>
                    ))
                  : r.cells.map((c, j) => <td key={j}>{r.op === "ins" ? <ins>{c}</ins> : r.op === "del" ? <del>{c}</del> : c}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  const text = <Pieces pieces={detail.pieces} side={side} />;
  switch (block.kind) {
    case "heading": {
      const H = `h${Math.min(6, Math.max(3, block.depth))}` as "h3";
      return <H className="diff-unit">{text}</H>;
    }
    case "item":
      return (
        <div className="diff-unit diff-item" style={block.depth ? { marginLeft: block.depth * 20 } : undefined}>
          <span className="diff-marker" aria-hidden="true">
            {/^\d/.test(block.marker ?? "") ? block.marker : "•"}
          </span>
          <span>{text}</span>
        </div>
      );
    case "quote":
      return (
        <blockquote className="diff-unit">
          <p>{text}</p>
        </blockquote>
      );
    default:
      return <p className="diff-unit">{text}</p>;
  }
}
