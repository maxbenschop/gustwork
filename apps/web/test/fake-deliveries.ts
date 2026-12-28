/**
 * The delivery functions of @gustwork/db (`claimDelivery`, `finishDelivery`, `releaseDelivery`,
 * `pruneDeliveries`) in memory, for webhook route tests (the real ones are tested on Postgres in
 * packages/db/test/webhook-deliveries.test.ts). Use it with
 * `vi.mock("@gustwork/db", async (orig) => ({ ...(await orig()), ...(await import("@/test/fake-deliveries")) }))`
 * and call `forgetDeliveries()` before each test.
 */
type Row = { claimedAt: number; handled: boolean };
const rows = new Map<string, Row>();
const key = (host: string, id: string) => `${host}\n${id}`;
/** `DELIVERY_STALE_MS` and `DELIVERY_RETENTION_MS`; importing @gustwork/db here would import the mock this file is part of. */
const STALE_MS = 2 * 60_000;
const RETENTION_MS = 7 * 86_400_000;

export async function claimDelivery(_db: unknown, host: string, id: string, now = new Date()): Promise<"claimed" | "handled" | "busy"> {
  const row = rows.get(key(host, id));
  if (row?.handled) return "handled";
  if (row && row.claimedAt >= now.getTime() - STALE_MS) return "busy";
  rows.set(key(host, id), { claimedAt: now.getTime(), handled: false });
  return "claimed";
}

const own = (host: string, id: string, claimedAt: Date) => {
  const row = rows.get(key(host, id));
  return row && !row.handled && row.claimedAt === claimedAt.getTime() ? row : null;
};

export async function finishDelivery(_db: unknown, host: string, id: string, claimedAt: Date): Promise<void> {
  const row = own(host, id, claimedAt);
  if (row) row.handled = true;
}

export async function releaseDelivery(_db: unknown, host: string, id: string, claimedAt: Date): Promise<void> {
  if (own(host, id, claimedAt)) rows.delete(key(host, id));
}

export async function pruneDeliveries(_db: unknown, now = new Date()): Promise<void> {
  for (const [k, row] of rows) if (row.claimedAt < now.getTime() - RETENTION_MS) rows.delete(k);
}

export const forgetDeliveries = () => rows.clear();
