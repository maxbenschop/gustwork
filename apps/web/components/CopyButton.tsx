"use client";

import { Check, Copy } from "lucide-react";
import { useState } from "react";

/** Copies `text` (a path is made absolute with this page's origin) and announces it politely. */
export function CopyButton({ text, label = "Copy link", announce = "Invite link copied", className = "btn" }: { text: string; label?: string; announce?: string; className?: string }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    const value = text.startsWith("/") ? `${window.location.origin}${text}` : text;
    await navigator.clipboard.writeText(value);
    setDone(true);
    setTimeout(() => setDone(false), 2000);
  };
  return (
    <>
      <button type="button" className={className} onClick={copy}>
        {done ? <Check size={14} strokeWidth={2.5} /> : <Copy size={14} />} {label}
      </button>
      <span className="sr-only" role="status" aria-live="polite">
        {done ? announce : ""}
      </span>
    </>
  );
}
