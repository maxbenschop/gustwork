"use client";

import { LoaderCircle } from "lucide-react";
import { useFormStatus } from "react-dom";

/** A submit button that shows a spinner on itself, and only itself, while the form is sending. */
export function SubmitButton({ children, className = "btn btn-primary btn-md", disabled }: { children: React.ReactNode; className?: string; disabled?: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={className} disabled={disabled || pending} aria-busy={pending}>
      {pending && <LoaderCircle size={14} className="spin" aria-hidden />}
      {children}
    </button>
  );
}
