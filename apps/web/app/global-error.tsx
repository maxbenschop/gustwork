"use client";

import "./globals.css";

/** Last-resort error screen when even the app shell fails to render. */
export default function GlobalError({ retry }: { error: Error & { digest?: string }; retry: () => void }) {
  return (
    <html lang="en">
      <body>
        <div className="page">
          <div className="empty" role="alert" style={{ marginTop: 64 }}>
            <strong>Gustwork couldn't load</strong>
            <p>The server may be restarting or the database is unreachable. Try again in a moment.</p>
            <button type="button" className="btn btn-md btn-primary" onClick={() => retry()}>
              Try again
            </button>
          </div>
        </div>
      </body>
    </html>
  );
}
