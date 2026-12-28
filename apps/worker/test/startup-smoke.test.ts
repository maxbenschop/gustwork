import { createServer } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import type { Sandbox, SandboxBackend, SandboxProvider } from "@gustwork/core";
import { organizations, runs, sandboxWorkers, workspaces } from "@gustwork/db";
import { migratedPglite, pglitePool, pgliteSystemDb } from "@gustwork/db/testing";
import { eq } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * HALL-151: starts the whole worker, as `node src/index.ts` does, on a fresh install with seed data,
 * no code host connected and a fake sandbox provider, and checks it is still up and healthy 30
 * seconds later with no unhandled rejection. A run in the last week gives the warm pool a target,
 * which is what crashed the worker 10 seconds after start before gustwork#170.
 *
 * In process, so `pnpm test` needs no database server or Docker: the app's database is PGlite with
 * the real migrations, and pg-boss gets a PGlite of its own.
 */
const SMOKE_MS = Number(process.env.WORKER_SMOKE_SECONDS ?? 30) * 1000;

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
}

/** pg-boss on PGlite: parameters through `query`; multi-statement SQL through `exec`, every statement's result as node-postgres gives them. */
function pgliteBoss(pg: PGlite, errors: unknown[]) {
  const db = {
    executeSql: async (text: string, values?: unknown[]) => {
      if (values?.length) return { rows: (await pg.query(text, values)).rows };
      const results = (await pg.exec(text)).map((r) => ({ rows: r.rows }));
      return results.length === 1 ? results[0] : results;
    },
  };
  const boss = new PgBoss({ db } as never);
  boss.on("error", (err) => void errors.push(err));
  return boss;
}

/** Sandboxes that do nothing, from a provider that takes snapshots as Docker's does: the worker must never need one to stay up. */
function fakeBackend(created: string[]): SandboxBackend & { name: "docker" } {
  const sandbox = (id: string): Sandbox => ({
    id,
    exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    readFile: async () => "",
    writeFile: async () => {},
    destroy: async () => {},
  });
  const provider: SandboxProvider = {
    create: async () => {
      const id = `fake-${created.length + 1}`;
      created.push(id);
      return sandbox(id);
    },
    snapshot: async (_sandbox, name) => `fake-snapshot:${name}`,
    removeSnapshot: async () => true,
    listSnapshots: async () => [],
    capabilities: () => ({ provider: "docker", isolation: "container", isolationDetail: "a fake", snapshots: true, terminal: false, capacity: "none" }),
  };
  return { name: "docker", provider, proxyHost: "127.0.0.1", list: async () => [], remove: async () => {}, close: async () => {} };
}

const CODE_HOST_SETTINGS = ["GITHUB_TOKEN", "GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_PRIVATE_KEY_PATH", "GITLAB_TOKEN", "BITBUCKET_TOKEN", "AZURE_DEVOPS_ORG", "AZURE_DEVOPS_PAT", "GUSTWORK_CODE_HOST", "GUSTWORK_HOSTED"];

describe("the worker on a fresh install with no code host", () => {
  const rejections: unknown[] = [];
  const queueErrors: unknown[] = [];
  const onRejection = (reason: unknown) => void rejections.push(reason);
  const created: string[] = [];
  const order: string[] = [];
  let pg: PGlite;
  let worker: Awaited<ReturnType<typeof import("../src/index").startWorker>>;
  let httpPort: number;

  beforeAll(async () => {
    process.on("unhandledRejection", onRejection);
    process.on("uncaughtException", onRejection);
    for (const k of CODE_HOST_SETTINGS) delete process.env[k];
    httpPort = await freePort();
    Object.assign(process.env, {
      GUSTWORK_EGRESS_PORT: String(await freePort()),
      GUSTWORK_ATTACH_PORT: String(await freePort()),
      GUSTWORK_SSH_PORT: "0",
      GUSTWORK_WORKER_HTTP_PORT: String(httpPort),
      GUSTWORK_SANDBOX_POOL: "on",
    });

    pg = await migratedPglite();
    // Every handle the worker opens (scoped, system, resolver) lands on this PGlite, as on a self-hosted install.
    const g = globalThis as { __gustworkPool?: unknown; __gustworkSystemDb?: unknown };
    g.__gustworkPool = pglitePool(pg, { role: null });
    g.__gustworkSystemDb = pgliteSystemDb(pg);
    const seed = pgliteSystemDb(pg);
    const [org] = await seed.insert(organizations).values({ name: "Acme" }).returning();
    const [ws] = await seed.insert(workspaces).values({ organizationId: org!.id, name: "API", repo: "acme/api" }).returning();
    await seed.insert(runs).values({ organizationId: org!.id, workspaceId: ws!.id, blueprint: "research", model: "test-model", harness: "native", status: "succeeded", finishedAt: new Date() });

    const { startWorker } = await import("../src/index");
    const boss = pgliteBoss(new PGlite(), queueErrors);
    const work = boss.work.bind(boss) as (...args: unknown[]) => Promise<string>;
    boss.work = ((...args: unknown[]) => (order.push("takes work"), work(...args))) as never;
    worker = await startWorker({ boss: boss as never, startBackend: async () => fakeBackend(created), beforeWork: () => void order.push("beforeWork") });
  }, 120_000);

  afterAll(async () => {
    await worker?.shutdown();
    process.off("unhandledRejection", onRejection);
    process.off("uncaughtException", onRejection);
  }, 60_000);

  it(`is still up and healthy ${SMOKE_MS / 1000} seconds after start, with no unhandled rejection`, async () => {
    await new Promise((r) => setTimeout(r, SMOKE_MS));
    expect(rejections).toEqual([]);
    expect(queueErrors).toEqual([]);
    const live = await fetch(`http://127.0.0.1:${httpPort}/health/live`);
    expect(live.status).toBe(200);
    const ready = await fetch(`http://127.0.0.1:${httpPort}/health/ready`);
    const body = await ready.text();
    expect(ready.status, body).toBe(200);
    // It reported itself to Admin → Environments, and kept no warm sandboxes without a code host.
    const [row] = await pgliteSystemDb(pg).select().from(sandboxWorkers).where(eq(sandboxWorkers.workerId, worker.workerId));
    expect(row).toBeDefined();
    expect(created).toEqual([]);
  }, SMOKE_MS + 60_000);

  // Until then a stop ends the process at once (`main`), which a run it had taken would not survive.
  it("says so once, before it takes its first work", () => {
    expect(order.slice(0, 2)).toEqual(["beforeWork", "takes work"]);
    expect(order.filter((o) => o === "beforeWork")).toHaveLength(1);
  });

  it("shuts down cleanly and forgets itself", async () => {
    await worker.shutdown();
    expect(rejections).toEqual([]);
    const rows = await pgliteSystemDb(pg).select().from(sandboxWorkers).where(eq(sandboxWorkers.workerId, worker.workerId));
    expect(rows).toEqual([]);
  }, 60_000);
});
