"use client";

import { useLayoutEffect, useRef } from "react";
import { RUN_STAGES, type RunStage } from "@/lib/run-stage";

/**
 * The run-status family (docs/design/brand/brand.html, "Run status"). Colours come from the
 * --status-* tokens in app/globals.css. Icons are decorative: the label next to them (or a
 * visually hidden one) carries the meaning, so colour is never the only cue.
 */

/**
 * One clock for every running indicator on the page: each CSS animation is pinned to the
 * document timeline's origin, so all of them are in the same phase whenever they mounted,
 * and a list of running rows never flickers out of step. Runs after every render, because
 * moving to the next stage starts a new animation on another tick. With reduced motion there
 * are no animations to pin.
 */
function useSharedClock<T extends Element>() {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof el.getAnimations !== "function") return;
    for (const a of el.getAnimations({ subtree: true })) if (a.startTime !== 0) a.startTime = 0;
  });
  return ref;
}

/** Tick i of the stage ticks, on the 28 × 16 grid: 7 tall, 2.8 wide, 5.4 apart, cut at 45°. */
const tick = (i: number) => {
  const x = Math.round((1 + i * 5.4) * 10) / 10;
  const r = (n: number) => Math.round(n * 10) / 10;
  return `M${x} 11.5 L${r(x + 7)} 4.5 H${r(x + 9.8)} L${r(x + 2.8)} 11.5Z`;
};
const TICKS = RUN_STAGES.map((_, i) => tick(i));

/** Running, with progress: one tick per stage. Done and current stages in Signal, the current one breathing. */
export function StageTicks({ stage }: { stage: RunStage }) {
  const ref = useSharedClock<SVGSVGElement>();
  return (
    <svg ref={ref} className="status-icon stage-ticks" viewBox="0 0 28 16" width={24.5} height={14} aria-hidden="true" focusable="false">
      {TICKS.map((d, i) => (
        <path key={i} d={d} data-stage={i < stage ? "done" : i === stage ? "now" : undefined} />
      ))}
    </svg>
  );
}

/** Running, where 24px is too wide or the stage isn't known: the compact ring. */
export function RunningRing() {
  const ref = useSharedClock<SVGSVGElement>();
  return (
    <svg ref={ref} className="status-icon running-ring" viewBox="0 0 16 16" width={14} height={14} aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="6" />
      <path d="M8 2 A6 6 0 0 1 14 8" />
    </svg>
  );
}

/** A single breathing stage tick: the loader next to "Thinking…" while an agent works. */
export function WorkingTick() {
  const ref = useSharedClock<SVGSVGElement>();
  return (
    <svg ref={ref} className="status-glyph" viewBox="0 3 12 10" width={14.4} height={12} aria-hidden="true" focusable="false">
      <path d={tick(0)} data-stage="now" />
    </svg>
  );
}

export function QueuedIcon() {
  return (
    <svg className="status-icon status-queued" viewBox="0 0 16 16" width={14} height={14} aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="6" strokeWidth="1.6" strokeDasharray="2.4 2.3" />
    </svg>
  );
}

/** Needs you: amber with an ink "!". Never orange, which belongs to Signal and reads as running. */
export function NeedsYouIcon() {
  return (
    <svg className="status-icon status-needs" viewBox="0 0 16 16" width={14} height={14} aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="7" />
      <path d="M8 4.2 V8.8" strokeWidth="1.8" />
      <circle className="status-dot" cx="8" cy="11.3" r="1.05" />
    </svg>
  );
}

export function SucceededIcon() {
  return (
    <svg className="status-icon status-ok" viewBox="0 0 16 16" width={14} height={14} aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="7" />
      <path d="M4.8 8.2 L7 10.3 L11.2 5.9" strokeWidth="1.8" />
    </svg>
  );
}

export function FailedIcon() {
  return (
    <svg className="status-icon status-bad" viewBox="0 0 16 16" width={14} height={14} aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="7" />
      <path d="M5.5 5.5 L10.5 10.5 M10.5 5.5 L5.5 10.5" strokeWidth="1.8" />
    </svg>
  );
}

/** Cancelled: the queued ring, closed and struck through. Not in the brand sheet yet: to confirm with design. */
export function CancelledIcon() {
  return (
    <svg className="status-icon status-cancelled" viewBox="0 0 16 16" width={14} height={14} aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="6" strokeWidth="1.6" />
      <path d="M4 12 L12 4" strokeWidth="1.6" />
    </svg>
  );
}
