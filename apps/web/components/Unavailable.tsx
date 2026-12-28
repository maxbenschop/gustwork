"use client";

import { useId } from "react";

/**
 * A control the current person can't use, with the reason attached.
 * Uses aria-disabled so it stays focusable and screen readers read the reason;
 * the reason shows on hover and focus, or always when `inline`.
 */
export function Unavailable({ reason, children, className = "btn", inline = false }: { reason: React.ReactNode; children: React.ReactNode; className?: string; inline?: boolean }) {
  const id = useId();
  return (
    <span className={`gated${inline ? " gated-inline" : ""}`}>
      <button type="button" className={className} aria-disabled="true" aria-describedby={id} onClick={(e) => e.preventDefault()}>
        {children}
      </button>
      <span id={id} role="note" className="gated-reason">
        {reason}
      </span>
    </span>
  );
}
