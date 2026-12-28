"use client";

import { CircleAlert, RotateCw } from "lucide-react";
import Link from "next/link";
import { useEffect } from "react";

/** Shown when a page fails to load. Keeps the sidebar, explains what happened and offers a retry. */
export default function ErrorPage({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  useEffect(() => console.error(error), [error]);
  return (
    <div className="page">
      <div className="empty" role="alert">
        <CircleAlert size={20} />
        <strong>This page couldn't load</strong>
        <p>Something went wrong on our side, or the connection dropped. Your work is saved; try again.</p>
        {error.digest && <p className="faint">Reference: {error.digest}</p>}
        <div className="row">
          <button type="button" className="btn btn-md btn-primary" onClick={() => retry()}>
            <RotateCw size={14} /> Try again
          </button>
          <Link href="/" className="btn btn-md">
            Go to Home
          </Link>
        </div>
      </div>
    </div>
  );
}
