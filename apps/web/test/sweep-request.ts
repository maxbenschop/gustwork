import type { BasePool } from "@gustwork/db";

/**
 * The request a sweep (sweep.ts) makes: what the mocked Next.js modules and `@/lib/db`
 * (sweep-mocks.ts) answer. Its own module, so the mocks can read it without loading the database.
 */
export const request = {
  /** The organization the request is for. */
  org: "",
  /** The address it is sent to. */
  host: "gustwork.test",
  /** The session cookie; none means signed out. */
  token: undefined as string | undefined,
  /** The app's connections, each inside the transaction the sweep undoes. */
  pool: null as BasePool | null,
  /** Work the app put off until after the response (`after`). */
  deferred: [] as Promise<unknown>[],
};
