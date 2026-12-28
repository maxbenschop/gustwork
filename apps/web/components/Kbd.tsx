import { Fragment } from "react";
import { keyCap, parseKeys, platformSpecific, spokenKeys } from "@/lib/shortcuts";

/**
 * Keys drawn as keycaps, one cap per key: `<Kbd keys="mod+k" />`, `<Kbd keys="g h" />`,
 * `<Kbd keys="j|k" />` (notation in lib/shortcuts.ts). Never write a bare `<kbd>`.
 *
 * Modifiers render both ways and CSS shows the one for this device (`data-platform` on
 * <html>, set by the root layout from the user agent), so ⌘ never flashes as Ctrl.
 * Screen readers get the keys in words, unless `decorative` (inside a control that already
 * names them with aria-keyshortcuts, or a hint that is aria-hidden).
 */
export function Kbd({ keys, className, decorative }: { keys: string; className?: string; decorative?: boolean }) {
  const alts = parseKeys(keys);
  return (
    <span className={className ? `kbd-combo ${className}` : "kbd-combo"} aria-hidden={decorative || undefined}>
      <span aria-hidden className="kbd-keys">
        {alts.map((seq, a) => (
          <Fragment key={a}>
            {a > 0 && <span className="kbd-sep">/</span>}
            {seq.map((step, s) => (
              <Fragment key={s}>
                {s > 0 && <span className="kbd-sep">then</span>}
                {step.map((k, i) => (
                  <kbd key={i} className="kbd">
                    {platformSpecific(k) ? (
                      <>
                        <span className="k-apple">{keyCap(k, true)}</span>
                        <span className="k-other">{keyCap(k, false)}</span>
                      </>
                    ) : (
                      keyCap(k, true)
                    )}
                  </kbd>
                ))}
              </Fragment>
            ))}
          </Fragment>
        ))}
      </span>
      {!decorative && (
        <>
          <span className="sr-only k-apple">{spokenKeys(keys, true)}</span>
          <span className="sr-only k-other">{spokenKeys(keys, false)}</span>
        </>
      )}
    </span>
  );
}
