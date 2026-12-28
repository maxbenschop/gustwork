import { beforeEach, describe, expect, it, vi } from "vitest";

/* gustwork#370: a Postgres that is away while the web app starts its queue client. */

const postgres = vi.hoisted(() => ({ away: false, started: 0, stopped: 0, sent: [] as unknown[] }));
vi.mock("server-only", () => ({}));
vi.mock("./db", () => ({ currentOrganizationId: async () => null }));
vi.mock("pg-boss", () => ({
  PgBoss: class {
    on() {}
    async start() {
      if (postgres.away) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      postgres.started++;
    }
    async stop() {
      postgres.stopped++;
    }
    async createQueue() {}
    async updateQueue() {}
    async send(_queue: string, data: unknown) {
      postgres.sent.push(data);
      return "job";
    }
  },
}));

import { enqueueRun } from "./queue";

describe("the web app's queue client", () => {
  beforeEach(() => {
    delete (globalThis as { __gustworkBoss?: unknown }).__gustworkBoss;
  });

  it("tries again after a start that failed, instead of failing every hand-off until the app restarts", async () => {
    postgres.away = true;
    await expect(enqueueRun("r1")).rejects.toThrow("ECONNREFUSED");
    // What the failed one had opened is closed.
    expect(postgres.stopped).toBe(1);
    postgres.away = false;
    await enqueueRun("r2");
    await enqueueRun("r3");
    expect(postgres.sent).toEqual([{ runId: "r2" }, { runId: "r3" }]);
    expect(postgres.started).toBe(1);
  });
});
