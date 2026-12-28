"use client";

import { ChevronRight } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";

/**
 * The side rail of a two-column page. Beside the main column it is always open and reads as a tab strip's
 * sibling; where the columns stack (see `.two-col`) it comes first and starts collapsed, so the main
 * content is not pushed down by a long list of facts.
 */
export function RailDetails({ title, children }: { title: string; children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (window.matchMedia("(max-width: 1080px)").matches && ref.current) ref.current.open = false;
  }, []);
  return (
    <details
      className="rail"
      ref={ref}
      open
      // Beside the main column the rail is not a disclosure: keyboard toggling puts it back.
      onToggle={(e) => {
        if (!e.currentTarget.open && !window.matchMedia("(max-width: 1080px)").matches) e.currentTarget.open = true;
      }}
    >
      <summary className="rail-head">
        <ChevronRight size={14} className="chev" aria-hidden="true" />
        {title}
      </summary>
      {children}
    </details>
  );
}
