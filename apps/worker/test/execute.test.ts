import { parseBlueprint, type Blueprint, type Forge, type RunEvent } from "@gustwork/core";
import { environments, messages, organizations, runEvents, runs, sessions, teams, users, withOrganization, workspaces } from "@gustwork/db";
import { createLogger, gustworkMetrics } from "@gustwork/telemetry";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { durableRuns } from "../src/durable";
import { commitSettings, executor, reviewedSince, type ExecutorDeps } from "../src/execute";
import { scopedTestDb } from "./scoped-db";

/* Running one claimed run (HALL-151: split out of index.ts): what happens before a sandbox, and the helpers. */

const { db, system, orgId, close } = await scopedTestDb();
afterAll(close);

let wsId: string;
beforeEach(async () => {
  await system.execute(sql`truncate workspaces, users, environments, teams cascade`);
  const [ws] = await system.insert(workspaces).values({ organizationId: orgId, name: "API", repo: "acme/api", baseBranch: "main" }).returning();
  wsId = ws!.id;
});

const queued = async (values: Partial<typeof runs.$inferInsert> = {}) =>
  (await system.insert(runs).values({ organizationId: orgId, workspaceId: wsId, blueprint: "implement", model: "m", harness: "native", status: "queued", ...values }).returning())[0]!;

describe("reviewedSince", () => {
  it("names the commit only when a review of it finished", async () => {
    const run = await queued({ blueprint: "review-pr", inputs: { prNumber: 7 } });
    expect(await reviewedSince(db, run, undefined)).toBeUndefined();
    expect(await reviewedSince(db, run, "abc")).toBeUndefined();
    await queued({ blueprint: "review-pr", status: "failed", inputs: { prNumber: 7, headSha: "abc" } });
    expect(await reviewedSince(db, run, "abc")).toBeUndefined();
    await queued({ blueprint: "review-pr", status: "succeeded", inputs: { prNumber: 7, headSha: "abc" } });
    expect(await reviewedSince(db, run, "abc")).toBe("abc");
    // Another pull request's review doesn't count.
    expect(await reviewedSince(db, { ...run, inputs: { prNumber: 8 } }, "abc")).toBeUndefined();
  });

  // gustwork#400: with only the new commits reviewed, what an incomplete review missed would never be.
  it("doesn't count a review that was posted incomplete", async () => {
    const run = await queued({ blueprint: "review-pr", inputs: { prNumber: 7 } });
    const reviewed = async (posted: Record<string, unknown>) => {
      const { id } = await queued({ blueprint: "review-pr", status: "succeeded", inputs: { prNumber: 7, headSha: "abc" } });
      await system.insert(runEvents).values({ organizationId: orgId, runId: id, event: { type: "review.posted", number: 7, findings: 0, blocking: 0, body: "", ...posted } });
    };
    await reviewed({ incomplete: true });
    expect(await reviewedSince(db, run, "abc")).toBeUndefined();
    // Another review of the same commit did read everything.
    await reviewed({});
    expect(await reviewedSince(db, run, "abc")).toBe("abc");
  });
});

describe("commitSettings", () => {
  const emitted: RunEvent[] = [];
  const emit = async (e: RunEvent) => void emitted.push(e);
  const ws = async () => (await system.select().from(workspaces).where(eq(workspaces.id, wsId)))[0]!;

  it("the workspace's own author first, without asking the code host", async () => {
    await system.update(workspaces).set({ commitAuthorName: "Bot", commitAuthorEmail: "bot@acme.test" }).where(eq(workspaces.id, wsId));
    const forge = { commitAuthor: async () => { throw new Error("must not be asked"); } } as Pick<Forge, "commitAuthor">;
    const s = await commitSettings(db, await ws(), null, forge, emit, "https://gustwork.acme.test");
    expect(s.identity).toEqual({ name: "Bot", email: "bot@acme.test" });
    expect(s.settingsUrl).toBe(`https://gustwork.acme.test/w/${wsId}?tab=settings#ws-commits`);
  });

  it("the code host's bot account, else gustwork[bot] with a log line saying why", async () => {
    const s = await commitSettings(db, await ws(), null, { commitAuthor: async () => ({ name: "acme-bot", email: "1+acme-bot@users.noreply.github.com" }) }, emit, "http://x");
    expect(s.identity.name).toBe("acme-bot");
    emitted.length = 0;
    const fallback = await commitSettings(db, await ws(), null, { commitAuthor: async () => { throw new Error("403"); } }, emit, "http://x");
    expect(fallback.identity.name).toBe("gustwork[bot]");
    expect(emitted).toEqual([expect.objectContaining({ type: "log", step: "setup", message: expect.stringContaining("403") })]);
  });

  it("no co-author for someone who hasn't linked their GitHub account: their own email stays out of the history", async () => {
    const [u] = await system.insert(users).values({ organizationId: orgId, name: "Ada", email: "ada@acme.test" }).returning();
    await system.update(workspaces).set({ commitCoAuthor: true, commitAuthorName: null, commitAuthorEmail: null }).where(eq(workspaces.id, wsId));
    const s = await commitSettings(db, await ws(), u!.id, { commitAuthor: async () => ({ name: "acme[bot]", email: "1+acme[bot]@users.noreply.github.com" }) }, emit, "http://x");
    expect(s.coAuthors).toEqual([]);
  });

  it("a co-author with a linked GitHub account by GitHub's no-reply address, so their own stays private", async () => {
    const [u] = await system.insert(users).values({ organizationId: orgId, name: "Ben", email: "ben@acme.test", githubLogin: "ben", githubUserId: 42 }).returning();
    await system.update(workspaces).set({ commitCoAuthor: true, commitAuthorName: null, commitAuthorEmail: null }).where(eq(workspaces.id, wsId));
    const bot = (email: string) => ({ commitAuthor: async () => ({ name: "acme[bot]", email }) });
    const on = async (email: string) => (await commitSettings(db, await ws(), u!.id, bot(email), emit, "http://x")).coAuthors;
    expect(await on("1+acme[bot]@users.noreply.github.com")).toEqual([{ name: "Ben", email: "42+ben@users.noreply.github.com" }]);
    expect(await on("1+acme[bot]@noreply.github.acme.test")).toEqual([{ name: "Ben", email: "42+ben@noreply.github.acme.test" }]);
    expect(await on("bot@acme.test")).toEqual([]);
    // Also when the workspace's commits have an author of their own.
    await system.update(workspaces).set({ commitAuthorName: "Bot", commitAuthorEmail: "bot@acme.test" }).where(eq(workspaces.id, wsId));
    expect(await on("1+acme[bot]@users.noreply.github.com")).toEqual([{ name: "Ben", email: "42+ben@users.noreply.github.com" }]);
  });

  it("a co-author by email on hosts where nobody can link an account", async () => {
    const [u] = await system.insert(users).values({ organizationId: orgId, name: "Cem", email: "cem@acme.test" }).returning();
    await system.update(workspaces).set({ commitCoAuthor: true, commitAuthorName: null, commitAuthorEmail: null }).where(eq(workspaces.id, wsId));
    expect((await commitSettings(db, await ws(), u!.id, { kind: "gitlab" }, emit, "http://x")).coAuthors).toEqual([{ name: "Cem", email: "cem@acme.test" }]);
  });
});

describe("executor", () => {
  /** An executor whose run can't get as far as a sandbox: everything past the checks throws if reached. */
  function setup(blueprints: Map<string, Blueprint>, overrides: Partial<ExecutorDeps> = {}) {
    const notified: { runId: string; latest?: string; body?: string }[] = [];
    let woke = 0;
    const durable = durableRuns({ db, workerId: "w1", blueprints, enqueue: async () => {}, sandboxes: { list: async () => [], remove: async () => {} } });
    const unreachable = () => {
      throw new Error("not reached in this test");
    };
    const deps = {
      db,
      log: createLogger({ service: "worker-test" }),
      metrics: gustworkMetrics(),
      blueprints,
      durable,
      hosts: { refresh: async () => {}, forgeFor: unreachable, hostOf: () => "github" },
      pools: {} as never,
      egress: { proxy: { lease: unreachable }, host: "proxy", port: 1 },
      git: { grant: unreachable },
      open: false,
      globalAllow: [],
      defaultSandboxRate: undefined,
      live: { begin: unreachable, end: async () => {} },
      checks: { refusal: async () => null, runAccess: unreachable, runGuest: unreachable, billingOf: unreachable } as never,
      budgets: { gate: unreachable },
      models: { forRun: unreachable },
      toolGateway: unreachable,
      output: {} as never,
      issues: { move: async () => {}, sessionIssue: async () => undefined, report: async () => {} } as never,
      handoffs: {} as never,
      notifications: { notifySlack: async () => {}, recordRun: async (_tx: unknown, run: { id: string }, i: { latest?: string; body?: string }) => (notified.push({ runId: run.id, latest: i.latest, body: i.body }), []), send: async () => {}, baseUrl: async () => "http://x" } as never,
      engine: { prompts: {} as never, clock: { sleep: async () => {}, now: () => Date.now() } },
      isPreset: () => false,
      enqueueRun: async () => {},
      wakeRunQueue: async () => void woke++,
      ...overrides,
    } as ExecutorDeps;
    return { ...executor(deps), durable, notified, woke: () => woke };
  }

  const finished = async (id: string) => (await system.select().from(runs).where(eq(runs.id, id)))[0]!;

  it("an unknown blueprint fails the run with the reason, tells its starter, and frees the slot", async () => {
    const run = await queued({ blueprint: "nope" });
    const { execute, notified, woke, durable } = setup(new Map());
    await withOrganization(orgId, () => execute(run.id));
    const row = await finished(run.id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe('unknown blueprint "nope"');
    expect(notified).toEqual([{ runId: run.id, latest: "Run failed", body: 'unknown blueprint "nope"' }]);
    expect(woke()).toBe(1);
    expect(durable.active.size).toBe(0);
  });

  it.each<[string, Partial<ExecutorDeps>]>([
    ["the issue it came from can't be moved", { issues: { move: async () => { throw new Error("not available") }, report: async () => {} } as never }],
    ["its Slack thread can't be updated", { notifications: { notifySlack: async () => { throw new Error("not available") }, recordRun: async () => [], send: async () => {} } as never }],
  ])("a start that fails because %s ends the run and frees the slot (gustwork#377)", async (_what, broken) => {
    const run = await queued();
    const { execute, durable, woke } = setup(new Map(), broken);
    await withOrganization(orgId, () => execute(run.id)).catch(() => {});
    expect(await finished(run.id)).toMatchObject({ status: "failed", error: "not available", finishedAt: expect.any(Date) });
    expect(durable.active.size).toBe(0);
    expect(woke()).toBe(1);
  });

  it("a run that printed what Postgres can't store keeps its events and ends with its own error (gustwork#454)", async () => {
    const run = await queued();
    const agent = { name: "implement", timeoutMinutes: 60, steps: [{ id: "a", kind: "agent" }] } as unknown as Blueprint;
    const { execute, notified } = setup(new Map([["implement", agent]]), {
      models: {
        forRun: async (_run: unknown, _ws: unknown, emit: (e: RunEvent) => Promise<void>) => {
          await emit({ type: "log", step: "model", message: "PNG\0\0 and half an emoji: 📦".slice(0, -1) });
          throw new Error("docker run failed: exec format error\0");
        },
      } as never,
    });
    await withOrganization(orgId, () => execute(run.id));
    const stored = await system.select({ event: runEvents.event }).from(runEvents).where(eq(runEvents.runId, run.id));
    expect(stored.map((r) => r.event.message)).toEqual(["PNG and half an emoji: �"]);
    expect(await finished(run.id)).toMatchObject({ status: "failed", error: "docker run failed: exec format error" });
    expect(notified).toEqual([{ runId: run.id, latest: "Run failed", body: "docker run failed: exec format error" }]);
  });

  it("a run whose access changed while it waited fails with the refusal, before any model key exists", async () => {
    const run = await queued();
    const agent = { name: "implement", timeoutMinutes: 60, steps: [{ id: "a", kind: "agent" }] } as unknown as Blueprint;
    const { execute } = setup(new Map([["implement", agent]]), { checks: { refusal: async () => "Claude isn't allowed for your team." } as never });
    await withOrganization(orgId, () => execute(run.id));
    expect(await finished(run.id)).toMatchObject({ status: "failed", error: "Claude isn't allowed for your team." });
  });

  it("a run refused before it has a sandbox says why in its session, and tells the issue it came from (gustwork#456)", async () => {
    const [session] = await system.insert(sessions).values({ organizationId: orgId, workspaceId: wsId, title: "Refunds" }).returning();
    const run = await queued({ sessionId: session!.id });
    const reported: unknown[] = [];
    const agent = { name: "implement", timeoutMinutes: 60, steps: [{ id: "a", kind: "agent" }] } as unknown as Blueprint;
    const { execute } = setup(new Map([["implement", agent]]), {
      checks: { refusal: async () => "The Checkout budget is used up." } as never,
      issues: { move: async () => {}, report: async (r: { id: string }, outcome: unknown) => void reported.push([r.id, outcome]) } as never,
    });
    await withOrganization(orgId, () => execute(run.id));
    const said = await system.select({ content: messages.content, runId: messages.runId }).from(messages).where(eq(messages.sessionId, session!.id));
    expect(said).toEqual([{ content: "Run failed: The Checkout budget is used up.", runId: run.id }]);
    expect(reported).toEqual([[run.id, { status: "failed", question: false, prs: [] }]]);
  });

  describe("the sandbox's environment (gustwork#323)", () => {
    const plan = { name: "plan", timeoutMinutes: 60, steps: [{ id: "a", kind: "agent" }] } as unknown as Blueprint;
    /** Runs a plan as far as its proxy lease, and returns the hosts it would be allowed and the run. */
    async function leaseOf(values: Partial<typeof runs.$inferInsert> = {}) {
      const run = await queued({ blueprint: "plan", ...values });
      const allowed: string[][] = [];
      const { execute } = setup(new Map([["plan", plan]]), {
        checks: { refusal: async () => null, runAccess: async () => ({ teams: [], subject: [] }), runGuest: async () => null } as never,
        models: { forRun: async () => ({ revoke: () => {}, provider: "p", model: {}, chat: {} }) } as never,
        hosts: { refresh: async () => {}, forgeFor: () => ({ kind: "github", ciStatus: async () => ({}) }), hostOf: () => "github" } as never,
        egress: { proxy: { lease: (l: { allow: string[] }) => { allowed.push(l.allow); throw new Error("stop at the lease"); } } as never, host: "proxy", port: 1 },
      });
      await withOrganization(orgId, () => execute(run.id));
      const row = await finished(run.id);
      expect(row.error).toContain("stop at the lease");
      return { hosts: allowed[0]!, environmentId: row.environmentId };
    }
    const environment = async (values: Partial<typeof environments.$inferInsert>) =>
      (await system.insert(environments).values({ organizationId: orgId, name: "locked-down", image: "img", allowedHosts: ["registry.npmjs.org"], ...values }).returning())[0]!;

    it("a plan run without one gets the default environment's hosts, and keeps it", async () => {
      const env = await environment({ isDefault: true });
      const { hosts, environmentId } = await leaseOf();
      expect(hosts).toContain("registry.npmjs.org");
      expect(hosts).not.toContain("pypi.org");
      expect(environmentId).toBe(env.id);
    });

    it("the team's default comes before the organization's, and a run's own before both", async () => {
      await environment({ name: "org", isDefault: true });
      const own = await environment({ name: "own", allowedHosts: ["own.example.com"] });
      const env = await environment({ name: "team", allowedHosts: ["team.example.com"] });
      const [team] = await system.insert(teams).values({ organizationId: orgId, name: "Payments", defaults: { environmentId: env.id } }).returning();
      await system.update(workspaces).set({ teamId: team!.id }).where(eq(workspaces.id, wsId));
      expect(await leaseOf()).toEqual({ hosts: ["proxy:1", "team.example.com"], environmentId: env.id });
      expect(await leaseOf({ environmentId: own.id })).toEqual({ hosts: ["proxy:1", "own.example.com"], environmentId: own.id });
    });

    it("with no environment at all, the built-in hosts under the organization's egress ceiling", async () => {
      expect((await leaseOf()).hosts).toContain("pypi.org");
      await system.update(organizations).set({ policy: { unitEgress: ["registry.npmjs.org"] } }).where(eq(organizations.id, orgId));
      try {
        expect(await leaseOf()).toEqual({ hosts: ["proxy:1", "registry.npmjs.org"], environmentId: null });
      } finally {
        await system.update(organizations).set({ policy: {} }).where(eq(organizations.id, orgId));
      }
    });
  });

  describe("what Java and Go need in its sandbox (gustwork#401, gustwork#402)", () => {
    const build = parseBlueprint(`{ name: build, use: implement, steps: [{ id: box, kind: provision }, { id: build, kind: run, cmd: "./gradlew build" }] }`);
    const file = { path: "~/.config/go/env", content: "GOPRIVATE=git.acme.internal\n" };
    /** Runs `./gradlew build` in a sandbox whose own proxy starts, or doesn't, and returns every command it got. */
    async function commandsOf(o: { open?: boolean; starts?: boolean }) {
      const env = (await system.insert(environments).values({ organizationId: orgId, name: "java", image: "img" }).returning())[0]!;
      const run = await queued({ blueprint: "build", environmentId: env.id });
      const commands: { cmd: string; env?: Record<string, string> }[] = [];
      const box = {
        id: "box",
        exec: async (cmd: string, opts?: { env?: Record<string, string> }) => {
          commands.push({ cmd, env: opts?.env });
          if (!cmd.startsWith("node -e ")) return { exitCode: 0, stdout: "", stderr: "" };
          return o.starts === false ? { exitCode: 127, stdout: "", stderr: "sh: 1: node: not found" } : { exitCode: 0, stdout: '{"self":["box"],"options":""}\n', stderr: "" };
        },
        destroy: async () => {},
      };
      const { execute } = setup(new Map([["build", build]]), {
        open: o.open ?? false,
        checks: { refusal: async () => null, runAccess: async () => ({ teams: [], subject: [] }), runGuest: async () => null } as never,
        hosts: { refresh: async () => {}, forgeFor: () => ({ kind: "github", ciStatus: async () => ({}) }), hostOf: () => "github" } as never,
        egress: { proxy: { lease: () => ({ token: "a-lease", url: () => "http://gustwork:a-lease@proxy:1", release: () => {} }) } as never, host: "proxy", port: 1 },
        git: { grant: () => () => {} } as never,
        live: { begin: () => ({ provide: (p: unknown) => p, onEvent: async () => {}, end: async () => {} }) } as never,
        pools: {
          environmentHostsById: new Map(),
          environmentFilesById: new Map(),
          environmentConfigFiles: async () => new Map([[env.id, [file]]]),
          target: () => ({ image: "img", environmentName: "java" }),
          imageRefusal: () => null,
          warm: { claim: async () => box },
          sandboxOrigin: () => ({ url: "http://git/acme/api" }),
        } as never,
        toolGateway: (() => undefined) as never,
        output: { save: async () => undefined } as never,
        handoffs: { shortPathHandOff: async () => null, continueChange: async () => {} } as never,
      });
      await withOrganization(orgId, () => execute(run.id));
      expect(await finished(run.id)).toMatchObject({ status: "succeeded", error: null });
      const logs = (await system.select().from(runEvents).where(eq(runEvents.runId, run.id))).flatMap(({ event }) => ((event as RunEvent).type === "log" ? [(event as { message: string }).message] : []));
      return { commands, at: (start: string) => commands.findIndex((c) => c.cmd.includes(start)), logs };
    }

    it("is there before the first step, after the environment's own files, and none of it holds the run's password", async () => {
      const { commands, at } = await commandsOf({});
      expect(at("gustwork-file '~/.config/go/env'")).toBe(0);
      expect(at("GOPROXY")).toBeGreaterThan(0);
      expect(at("node -e ")).toBeGreaterThan(0);
      const build = commands[at("./gradlew build")]!;
      expect(at("./gradlew build")).toBe(commands.length - 1);
      expect(build.env).toMatchObject({ HTTPS_PROXY: "http://gustwork:a-lease@proxy:1", JAVA_TOOL_OPTIONS: expect.stringContaining("-Dhttps.proxyHost=127.0.0.1") });
      expect(build.env!.JAVA_TOOL_OPTIONS).toContain("|proxy|box ");
      expect(build.env!.JAVA_TOOL_OPTIONS).not.toContain("a-lease");
      // The sandbox's own proxy reads it from its variables; a command line is there for every process to see.
      expect(commands[at("node -e ")]!.env).toMatchObject({ HTTP_PROXY: "http://gustwork:a-lease@proxy:1" });
      expect(commands.map((c) => c.cmd).join("\n")).not.toContain("a-lease");
    });

    it("is left out where a sandbox has a network of its own", async () => {
      const { commands, at } = await commandsOf({ open: true });
      expect([at("GOPROXY"), at("node -e ")]).toEqual([-1, -1]);
      expect(commands[at("./gradlew build")]!.env ?? {}).not.toHaveProperty("JAVA_TOOL_OPTIONS");
    });

    it("never fails a run: the log says what won't work", async () => {
      const { commands, at, logs } = await commandsOf({ starts: false });
      expect(commands[at("./gradlew build")]!.env).toMatchObject({ HTTPS_PROXY: "http://gustwork:a-lease@proxy:1" });
      expect(logs).toContain("Maven, Gradle and other Java programs can't download anything in this sandbox: the proxy they need didn't start (sh: 1: node: not found). It takes Node.js 18 or newer in the environment's image.");
    });
  });

  it("does nothing for a run that is no longer queued", async () => {
    const run = await queued({ status: "cancelled" });
    const { execute, notified } = setup(new Map());
    await withOrganization(orgId, () => execute(run.id));
    expect((await finished(run.id)).status).toBe("cancelled");
    expect(notified).toEqual([]);
  });
});
