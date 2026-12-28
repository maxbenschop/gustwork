/**
 * What a sweep (sweep.ts) replaces: Next.js outside a request, the database connection, the queue and
 * everything that would leave the process. Import it first in the test file; Vitest hoists the mocks.
 */
import { vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {}, updateTag: () => {}, refresh: () => {}, unstable_noStore: () => {} }));
vi.mock("next/navigation", () => {
  const signal = (digest: string) => Object.assign(new Error(digest), { digest });
  const redirect = (to: string): never => {
    throw signal(`NEXT_REDIRECT ${to}`);
  };
  return {
    redirect,
    permanentRedirect: redirect,
    notFound: (): never => {
      throw signal("NEXT_NOT_FOUND");
    },
    unstable_rethrow: (e: unknown) => {
      if (e && typeof e === "object" && "digest" in e) throw e;
    },
    usePathname: () => "/",
    useParams: () => ({}),
    useSearchParams: () => new URLSearchParams(),
    useRouter: () => ({ push() {}, replace() {}, refresh() {}, prefetch() {} }),
  };
});
vi.mock("next/headers", async () => {
  const { request } = await import("./sweep-request");
  const cookie = (name: string) => (name === "gustwork_session" && request.token ? { name, value: request.token } : undefined);
  return {
    cookies: async () => ({ get: cookie, getAll: () => [], has: (name: string) => !!cookie(name), set: () => {}, delete: () => {} }),
    headers: async () => new Headers({ host: request.host, "x-gustwork-path": "/" }),
  };
});
vi.mock("next/server", async (original) => {
  const { request } = await import("./sweep-request");
  return { ...(await original<typeof import("next/server")>()), after: (work: () => unknown) => void request.deferred.push(Promise.resolve().then(work)), connection: async () => {} };
});

vi.mock("@/lib/db", async () => {
  const { contextDb, explicitOrganization } = await import("@gustwork/db");
  const { request } = await import("./sweep-request");
  const { watched } = await import("./sweep");
  const requestOrganizationId = async () => request.org;
  const currentOrganizationId = async () => {
    const set = explicitOrganization();
    return set === undefined ? request.org : set;
  };
  return { db: watched(contextDb(requestOrganizationId, { connect: () => request.pool!.connect() })), currentOrganizationId, requestOrganizationId };
});
/** The handles that don't come from the request (sign-in, webhooks, tokens), on the same database. */
vi.mock("@gustwork/db", async (original) => {
  const real = await original<typeof import("@gustwork/db")>();
  const { request } = await import("./sweep-request");
  const pool = { connect: () => request.pool!.connect() };
  return {
    ...real,
    resolverDb: () => real.scopedDb(pool, () => null),
    orgDb: (id: string) => real.scopedDb(pool, () => id),
    resolve: (kind: Parameters<typeof real.resolve>[0], key: string) => real.resolve(kind, key, pool),
    soleOrganization: () => real.soleOrganization(pool),
    createOrganization: (name: string) => real.createOrganization(name, pool),
    listen: () => () => {},
  };
});

/** Nothing is queued for a worker. The one answer an action waits for, that a pull request is ready, comes at once. */
vi.mock("@/lib/queue", () => ({
  enqueueRun: async () => {},
  enqueueDocsSync: async () => {},
  enqueueBlueprintSync: async () => {},
  enqueueEval: async () => {},
  enqueueCodeIndex: async () => {},
  enqueueReadiness: async () => {},
  enqueuePullRequestReady: async (id: string) => {
    const [{ db }, { pullRequests }, { eq }] = await Promise.all([import("@/lib/db"), import("@gustwork/db"), import("drizzle-orm")]);
    await db.update(pullRequests).set({ draft: false, readyRequestedAt: null }).where(eq(pullRequests.id, id));
  },
  enqueueDoctor: async () => 0,
  enqueueDoctorAfterChange: async () => {},
}));

/** Nothing leaves the process either: HTTP finds nothing, and there is no mail or DNS. */
const offline = async (): Promise<never> => {
  throw new Error("There is no network in this test.");
};
vi.stubGlobal("fetch", async () => Response.json({ message: "Not Found" }, { status: 404 }));
vi.mock("node:dns/promises", () => ({ lookup: offline, resolveTxt: offline, default: { lookup: offline, resolveTxt: offline } }));
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail: offline, verify: offline, close: () => {} }) } }));
vi.mock("@/lib/provider-models", () => ({ listProviderModels: async () => ["m"] }));
vi.mock("@gustwork/gateway", async (original) => ({ ...(await original<typeof import("@gustwork/gateway")>()), HttpChatModel: class { complete = async () => "OK"; } }));
