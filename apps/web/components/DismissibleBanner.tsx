"use client";

import { X } from "lucide-react";
import { useEffect, useState } from "react";

function read(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

/** A banner this browser can dismiss. Hidden until mounted, so a dismissed banner never flashes. */
export function DismissibleBanner({ storageKey, tone, children }: { storageKey: string; tone: "warn" | "bad"; children: React.ReactNode }) {
  const [shown, setShown] = useState(false);
  useEffect(() => setShown(!read(storageKey)), [storageKey]);
  if (!shown) return null;
  return (
    <div className="banner banner-dismissible" data-tone={tone} role="status">
      {children}
      <button
        type="button"
        className="banner-close"
        aria-label="Dismiss"
        onClick={() => {
          setShown(false);
          try {
            localStorage.setItem(storageKey, "1");
          } catch {}
        }}
      >
        <X size={16} />
      </button>
    </div>
  );
}
