import { hashAttachToken, type AttachGrant, type Authorize } from "@gustwork/attach";
import { auditEvent, REPO_DIR, type Handback, type RunEvent, type Sandbox, type SandboxProvider, type TakeoverControl } from "@gustwork/core";
import { answeredWithin, auditEvents, explicitOrganization, resolve, runEvents, runs, sandboxSessions, takeovers, withOrganization, type Db, type SandboxEndpoints } from "@gustwork/db";
import { closeTakeovers, Stop } from "./durable";
import { and, asc, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";

/**
 * The sandboxes this worker holds, and everything people do with them:
 *
 * - publishes each sandbox on its `runs` row so the web app can offer "Attach";
 * - turns `takeovers` rows into the engine's TakeoverControl (the web app only writes rows);
 * - checks the credentials the terminal and SSH gateways receive, and records each session;
 * - keeps a finished run's sandbox for a while so a person can look at what the agent left.
 *
 * Each sandbox belongs to one run, so to one organization: everything done for it is scoped to
 * that organization (`withOrganization`), including the timers that look after every sandbox.
 */

/** How long the watch over every sandbox waits for Postgres each time. */
const TICK_ANSWER_MS = 10_000;

interface Takeover {
  id: string;
  userId: string | null;
  by: string;
  handback: Promise<Handback>;
  resolve: (h: Handback) => void;
}

interface Live {
  runId: string;
  /** The run's organization, as the run was scoped when it began (undefined: the install's only one). */
  org: string | null | undefined;
  sandbox?: Sandbox;
  /** Its sandbox has been removed. */
  gone: boolean;
  /** False once the blueprint has finished and the sandbox is only being kept. */
  running: boolean;
  secrets: string[];
  attached: number;
  /** Requested and not handed back yet. */
  takeover?: Takeover;
  /** The row behind the latest `takeover.started`, until its `takeover.ended`. */
  pausedFor?: string;
  listeners: Set<() => void>;
  /** Aborted to close browser terminals: on hand-back, and when the sandbox goes. */
  terminals: AbortController;
  /** Open connections by sandbox session id, aborted when that credential is revoked (the person was deprovisioned). */
  sessions: Map<string, { abort: AbortController; connections: number }>;
  cleanup: () => void | Promise<void>;
}

export class LiveSandboxes {
  private live = new Map<string, Live>();
  private timer?: NodeJS.Timeout;
  private ticks = 0;
  private busy = false;

  constructor(
    private db: Db,
    private opts: {
      endpoints: SandboxEndpoints;
      lingerMs: number;
      pollMs?: number;
      /** The organization of a sandbox session, by its token's hash (the resolver). */
      organizationOf?: (tokenHash: string) => Promise<string | null | undefined>;
      /** The handle for `start`, which clears this worker's sandboxes from every organization's runs. */
      system?: Db;
    },
  ) {}

  /** Runs `fn` scoped to `org` (as a run began: undefined means the install's only organization). */
  private within<T>(org: string | null | undefined, fn: () => Promise<T>): Promise<T> {
    return org === undefined ? fn() : withOrganization(org, fn);
  }

  /** Forgets sandboxes a previous process of this worker left on `runs` rows, then starts watching. */
  async start() {
    await (this.opts.system ?? this.db)
      .update(runs)
      .set({ sandboxId: null, sandboxEndpoints: null, sandboxExpiresAt: null })
      .where(sql`${runs.sandboxId} is not null and ${runs.sandboxEndpoints}->>'terminal' = ${this.opts.endpoints.terminal}`);
    this.timer = setInterval(() => void this.tick().catch((err) => console.error("[attach]", err)), this.opts.pollMs ?? 1000);
  }

  async stop() {
    clearInterval(this.timer);
    await Promise.all([...this.live.values()].map((live) => this.remove(live)));
  }

  /**
   * Call when a run starts. `cleanup` runs when the sandbox is finally removed
   * (it releases the run's network and git access, which a kept sandbox still needs).
   * A run may begin again here while an execution that lost it is still ending (gustwork#375):
   * each has a sandbox of its own, and ends that one.
   */
  begin(runId: string, opts: { secrets: string[]; cleanup: () => void | Promise<void>; /** Aborted when the run is stopped (cancelled, out of time, shutdown, lost). */ stopped?: AbortSignal }) {
    const live: Live = { runId, org: explicitOrganization(), gone: false, running: true, secrets: opts.secrets, attached: 0, listeners: new Set(), terminals: new AbortController(), sessions: new Map(), cleanup: opts.cleanup };
    this.live.set(runId, live);

    const control: TakeoverControl = {
      takeover: () => live.takeover && { by: live.takeover.by, handback: live.takeover.handback },
      onTakeover: (fn) => {
        live.listeners.add(fn);
        if (live.takeover) queueMicrotask(fn);
        return () => void live.listeners.delete(fn);
      },
    };

    /**
     * The engine's provider, with the sandbox published. `inner` may be anything that hands out
     * sandboxes (a warm pool included): we only decide when its `destroy` is called. When the
     * engine is done with a sandbox we keep it for `end`; when the run is stopped, it goes at once.
     */
    const provide = (inner: SandboxProvider): SandboxProvider => ({
      create: async (o) => {
        const sandbox = await inner.create(o);
        live.sandbox = sandbox;
        await this.db.update(runs).set({ sandboxId: sandbox.id, sandboxEndpoints: this.opts.endpoints }).where(eq(runs.id, runId));
        return {
          id: sandbox.id,
          warm: sandbox.warm,
          adopt: sandbox.adopt?.bind(sandbox),
          exec: (cmd, x) => sandbox.exec(cmd, x),
          spawn: sandbox.spawn && ((cmd, x) => sandbox.spawn!(cmd, x)),
          readFile: (p) => sandbox.readFile(p),
          writeFile: (p, c) => sandbox.writeFile(p, c),
          destroy: async () => {
            // Stopping a run kills its agent by removing the sandbox: that must still happen.
            if (opts.stopped?.aborted) await this.remove(live);
          },
        };
      },
    });

    /** Keeps `takeovers` and the run's status in step with what the engine reports. */
    const onEvent = async (e: RunEvent) => {
      if (e.type === "takeover.started") {
        live.pausedFor = live.takeover?.id;
        if (live.pausedFor) await this.db.update(takeovers).set({ startedAt: new Date() }).where(eq(takeovers.id, live.pausedFor));
        // Only a running run: one that was cancelled in the meantime stays cancelled.
        await this.db.update(runs).set({ status: "taken_over" }).where(and(eq(runs.id, runId), eq(runs.status, "running")));
      }
      if (e.type === "takeover.ended") {
        if (live.pausedFor) await this.db.update(takeovers).set({ endedAt: new Date(), filesChanged: e.filesChanged }).where(eq(takeovers.id, live.pausedFor));
        live.pausedFor = undefined;
        await this.db.update(runs).set({ status: "running" }).where(and(eq(runs.id, runId), eq(runs.status, "taken_over")));
      }
    };

    /** Call when the blueprint has finished. Keeps the sandbox for `lingerMs` when `keep` is set. */
    const end = async (keep: boolean) => {
      // Before any query: should one fail, `sweep` removes the sandbox.
      live.running = false;
      live.takeover = undefined;
      live.pausedFor = undefined;
      // A take-over the run never paused for (it was already finishing), or one it was stopped in, ends with the run.
      // Not when another execution has the run: an open take-over is that one's.
      const lost = opts.stopped?.reason instanceof Stop && opts.stopped.reason.kind === "lost";
      if (!lost) await closeTakeovers(this.db, runId);
      if (!live.sandbox || live.gone || !keep || this.opts.lingerMs <= 0) return this.remove(live);
      await this.db.update(runs).set({ sandboxExpiresAt: new Date(Date.now() + this.opts.lingerMs) }).where(eq(runs.id, runId));
    };

    return { control, provide, onEvent, end };
  }

  private async remove(live: Live) {
    if (live.gone) return;
    live.gone = true;
    if (this.live.get(live.runId) === live) this.live.delete(live.runId);
    live.terminals.abort();
    await live.sandbox?.destroy().catch(() => {});
    await Promise.resolve(live.cleanup()).catch(() => {});
    if (!live.sandbox) return;
    // Only what this sandbox put on the row: another execution of the run may have published its own.
    const published = and(eq(runs.id, live.runId), eq(runs.sandboxId, live.sandbox.id));
    await this.within(live.org, async () => {
      await this.db.update(runs).set({ sandboxId: null, sandboxEndpoints: null, sandboxExpiresAt: null }).where(published);
    }).catch(() => {});
  }

  private async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      // A query nobody answers must not keep revoked credentials alive.
      await answeredWithin(TICK_ANSWER_MS, async () => {
        await this.watchTakeovers();
        await this.closeRevoked();
        if (this.ticks++ % 5 === 0) await this.sweep();
      });
    } finally {
      this.busy = false;
    }
  }

  /**
   * Closes open terminals and SSH connections whose credential was revoked: the person was
   * deprovisioned (SCIM or removal). Called every second; public for tests.
   */
  async closeRevoked() {
    const open = [...this.live.values()].filter((l) => l.sessions.size > 0);
    for (const live of open) {
      const ids = [...live.sessions.keys()];
      const revoked = await this.within(live.org, async () => await this.db.select({ id: sandboxSessions.id }).from(sandboxSessions).where(and(inArray(sandboxSessions.id, ids), isNotNull(sandboxSessions.revokedAt))));
      for (const r of revoked) {
        live.sessions.get(r.id)?.abort.abort();
        live.sessions.delete(r.id);
      }
    }
  }

  /** Brings every run this worker holds in step with its `takeovers` rows. Called every second; public for tests. */
  async watchTakeovers() {
    const running = [...this.live.values()].filter((l) => l.running && l.sandbox);
    if (!running.length) return;
    // One query per organization the runs belong to (usually one).
    const rows: (typeof takeovers.$inferSelect)[] = [];
    for (const org of new Set(running.map((l) => l.org))) {
      const ids = running.filter((l) => l.org === org).map((l) => l.runId);
      rows.push(...(await this.within(org, async () => await this.db.select().from(takeovers).where(and(inArray(takeovers.runId, ids), isNull(takeovers.endedAt))).orderBy(asc(takeovers.requestedAt)))));
    }
    for (const live of running) {
      // One person drives at a time: the oldest open row is the take-over.
      const row = rows.find((r) => r.runId === live.runId);
      if (!row) continue;
      if (!live.takeover && row.id !== live.pausedFor) {
        if (row.handedBackAt) {
          // Asked and handed back before the run noticed: nothing to pause for.
          await this.within(live.org, async () => void (await this.db.update(takeovers).set({ endedAt: new Date() }).where(eq(takeovers.id, row.id))));
          continue;
        }
        let resolve!: (h: Handback) => void;
        const handback = new Promise<Handback>((r) => (resolve = r));
        live.takeover = { id: row.id, userId: row.userId, by: row.userName, handback, resolve };
        for (const fn of live.listeners) fn();
      } else if (live.takeover?.id === row.id && row.handedBackAt) {
        const t = live.takeover;
        live.takeover = undefined;
        // The agent is about to work again: the person's browser shell must not stay open next to it.
        live.terminals.abort();
        live.terminals = new AbortController();
        t.resolve({ by: t.by, note: row.note });
      }
    }
  }

  /** Removes kept sandboxes whose time is up, unless someone is still connected. Called every few seconds; public for tests. */
  async sweep() {
    const kept = [...this.live.values()].filter((l) => !l.running);
    if (!kept.length) return;
    for (const live of kept) {
      const [row] = await this.within(live.org, async () => await this.db.select({ id: runs.id, expiresAt: runs.sandboxExpiresAt }).from(runs).where(eq(runs.id, live.runId)));
      if (live.attached > 0 && row) {
        // Someone is connected: the clock only starts when they leave. Written down, so that the
        // reaper (which only sees the row) leaves the sandbox alone too.
        await this.within(live.org, async () => {
          await this.db
            .update(runs)
            .set({ sandboxExpiresAt: sql`greatest(${runs.sandboxExpiresAt}, ${new Date(Date.now() + this.opts.lingerMs).toISOString()}::timestamptz)` })
            .where(and(eq(runs.id, live.runId), isNotNull(runs.sandboxExpiresAt)));
        });
        continue;
      }
      if (!row || !row.expiresAt || row.expiresAt.getTime() <= Date.now()) await this.remove(live);
    }
  }

  /**
   * For the terminal and SSH gateways: is this credential good, and for which sandbox? The
   * credential's organization comes from the resolver; everything after runs scoped to it.
   */
  authorize: Authorize = async (token, via, client) => {
    const hash = hashAttachToken(token);
    const org = this.opts.organizationOf ? await this.opts.organizationOf(hash) : (await resolve("sandbox_session", hash))?.organizationId;
    if (org === null) return undefined;
    return this.within(org, () => this.authorizeScoped(token, via, client));
  };

  private authorizeScoped: Authorize = async (token, via, client) => {
    const [session] = await this.db
      .select()
      .from(sandboxSessions)
      .where(and(eq(sandboxSessions.tokenHash, hashAttachToken(token)), eq(sandboxSessions.via, via)));
    if (!session) return undefined;
    const live = this.live.get(session.runId);
    const sandbox = live?.sandbox;
    if (!live || !sandbox) return undefined;
    // While the run is going, the browser shell is for the person who took over, and only once the
    // agent has stopped for them: what they changed earlier would be missing from what the agent is told.
    if (via === "terminal" && live.running && (!live.takeover || live.takeover.userId !== session.userId || live.pausedFor !== live.takeover.id)) return undefined;

    // Checked and counted in one statement: the credential must not have expired, and a browser
    // terminal link works once, so of two connections that present it at the same moment only one
    // finds `connections = 0`. SSH clients and editors reconnect, so theirs works until it expires.
    const now = new Date();
    const [used] = await this.db
      .update(sandboxSessions)
      .set({ connectedAt: sql`coalesce(${sandboxSessions.connectedAt}, ${now.toISOString()}::timestamptz)`, connections: sql`${sandboxSessions.connections} + 1`, endedAt: null, clientIp: client.ip || null })
      .where(and(eq(sandboxSessions.id, session.id), gt(sandboxSessions.expiresAt, now), isNull(sandboxSessions.revokedAt), via === "terminal" ? eq(sandboxSessions.connections, 0) : undefined))
      .returning({ connections: sandboxSessions.connections });
    if (!used) return undefined;
    if (used.connections === 1) {
      const event: RunEvent = { type: "sandbox.session", by: session.userName, via };
      await this.db.insert(runEvents).values({ runId: session.runId, event });
      await this.audit(session, client.ip).catch((err) => console.error("[attach] could not write the audit event", err));
    }
    const hasRepo = (await sandbox.exec(`test -d ${REPO_DIR}`)).exitCode === 0;
    live.attached++;
    // One controller per credential: an SSH client may hold several connections with it, and revoking closes them all.
    const own = live.sessions.get(session.id) ?? { abort: new AbortController(), connections: 0 };
    own.connections++;
    live.sessions.set(session.id, own);
    let released = false;
    const grant: AttachGrant = {
      sandbox,
      cwd: hasRepo ? REPO_DIR : undefined,
      // Commits a person makes in the sandbox are theirs, not the bot's.
      env: {
        GUSTWORK_RUN_ID: session.runId,
        GIT_AUTHOR_NAME: session.userName,
        GIT_COMMITTER_NAME: session.userName,
        ...(session.userEmail ? { GIT_AUTHOR_EMAIL: session.userEmail, GIT_COMMITTER_EMAIL: session.userEmail } : {}),
      },
      secrets: live.secrets,
      revoked: via === "terminal" ? AbortSignal.any([live.terminals.signal, own.abort.signal]) : own.abort.signal,
      release: () => {
        if (released) return;
        released = true;
        live.attached--;
        if (--own.connections <= 0 && live.sessions.get(session.id) === own) live.sessions.delete(session.id);
        // Called from the connection's close handler, outside this scope: scope it again.
        void this.within(live.org, () => this.released(live, session.id)).catch(() => {});
      },
    };
    return grant;
  };

  /** The audit log's record of a first connection: who had a shell in which run's sandbox, and from where. */
  private async audit(session: typeof sandboxSessions.$inferSelect, ip: string | undefined) {
    const [run] = await this.db.select({ blueprint: runs.blueprint, workspaceId: runs.workspaceId }).from(runs).where(eq(runs.id, session.runId));
    // The session's organization, which is the run's: the event goes there whether or not a person is named.
    const org = { id: session.organizationId };
    if (!run) return;
    await this.db.insert(auditEvents).values(
      auditEvent(
        {
          action: "run.sandbox_opened",
          target: { type: "run", id: session.runId, name: `the ${run.blueprint.replace(/^repo:/, "")} run` },
          data: { via: session.via, workspaceId: run.workspaceId, sessionId: session.id },
        },
        { organizationId: org.id, actor: { id: session.userId, name: session.userName, kind: "person" }, source: session.via === "ssh" ? "cli" : "web", ip: ip || null },
      ),
    );
  }

  private async released(live: Live, sessionId: string) {
    await this.db.update(sandboxSessions).set({ endedAt: new Date() }).where(eq(sandboxSessions.id, sessionId));
    // The clock for a kept sandbox starts again when the last person leaves.
    if (!live.running && live.attached === 0 && this.live.has(live.runId)) {
      await this.db
        .update(runs)
        .set({ sandboxExpiresAt: sql`greatest(${runs.sandboxExpiresAt}, ${new Date(Date.now() + this.opts.lingerMs).toISOString()}::timestamptz)` })
        .where(eq(runs.id, live.runId));
    }
  }
}
