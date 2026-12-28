import pg from "pg";

/**
 * Subscribes to a Postgres NOTIFY channel on its own connection and reconnects
 * when that connection drops. `onReconnect` runs after every reconnect, because
 * notifications sent while disconnected are lost. Returns a function that stops listening.
 */
export function listen(channel: string, onPayload: (payload: string) => void, opts: { url?: string; onReconnect?: () => void } = {}): () => void {
  const url = opts.url ?? process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  if (!/^[a-z_][a-z0-9_]*$/.test(channel)) throw new Error("channel must be a plain identifier");
  let stopped = false;
  let client: pg.Client | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let first = true;

  const connect = () => {
    if (stopped) return;
    // A server that vanished never says so: probes start after 10 s without traffic, not after the kernel's two hours.
    const c = new pg.Client({ connectionString: url, keepAlive: true, keepAliveInitialDelayMillis: 10_000, connectionTimeoutMillis: 10_000 });
    client = c;
    let failed = false;
    const fail = (err?: unknown) => {
      if (failed || stopped) return;
      failed = true;
      if (err) console.error(`[listen ${channel}] connection lost, retrying`, err instanceof Error ? err.message : err);
      c.end().catch(() => {});
      retry = setTimeout(connect, 2000);
    };
    c.on("error", fail);
    c.on("end", () => fail());
    c.on("notification", (n) => {
      if (n.channel === channel && n.payload) onPayload(n.payload);
    });
    c.connect()
      .then(() => c.query(`listen ${channel}`))
      .then(() => {
        if (!first) opts.onReconnect?.();
        first = false;
      })
      .catch(fail);
  };
  connect();

  return () => {
    stopped = true;
    clearTimeout(retry);
    client?.end().catch(() => {});
  };
}
