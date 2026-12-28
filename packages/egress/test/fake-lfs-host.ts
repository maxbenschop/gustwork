import { spawn } from "node:child_process";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

/** The credential only the gateway holds, as the code host expects it. */
export const HOST_TOKEN = "ghs_secret";
export const CREDENTIAL = `Basic ${Buffer.from(`x-access-token:${HOST_TOKEN}`).toString("base64")}`;
/** What a pre-signed storage URL and its header carry: neither may reach a sandbox. */
export const SIGNATURE = "c2lnbmVkLXN0b3JhZ2Utc2VjcmV0";
export const MEDIA_TOKEN = "media-token-secret";

/** How the stand-in hands out LFS storage, after the two hosts the gateway is checked against. */
export type LfsStyle = "github" | "gitlab";

export interface FakeLfsHost {
  port: number;
  /** oid → content, across every repository. */
  objects: Map<string, Buffer>;
  /** Headers of every request the code host itself got. */
  seen: IncomingHttpHeaders[];
  /** Storage requests: method and path with query. */
  storage: string[];
  /** Batch request bodies, as the host got them. */
  batches: { operation: string; transfers?: string[] }[];
  verified: string[];
  close(): Promise<void>;
}

const listen = (server: Server) => new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as AddressInfo).port)));
const read = async (req: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
};

/**
 * A code host with Git LFS, serving the bare repositories under `root` with `git http-backend`.
 * Every request must carry the gateway's credential.
 *
 * - `github`: storage is another server (another origin, as GitHub's media host is). Its URLs are
 *   pre-signed and come with an `Authorization` header of their own; uploads are verified on the host.
 * - `gitlab`: storage is the host itself (`…/gitlab-lfs/objects/<oid>`), with the credential repeated
 *   in each action's header along with `Transfer-Encoding: chunked` (GitLab's `upload_headers`), and no
 *   verify step. A PUT must be chunked and carry no length.
 */
export async function startLfsHost(root: string, style: LfsStyle): Promise<FakeLfsHost> {
  const objects = new Map<string, Buffer>();
  const seen: IncomingHttpHeaders[] = [];
  const storage: string[] = [];
  const batches: FakeLfsHost["batches"] = [];
  const verified: string[] = [];

  const store = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url!, "http://x");
      storage.push(`${req.method} ${req.url}`);
      const oid = url.pathname.split("/")[2]!;
      if (url.searchParams.get("X-Amz-Signature") !== SIGNATURE || req.headers.authorization !== `RemoteAuth ${MEDIA_TOKEN}`) {
        // Like S3: the error quotes the request it refused.
        return void res.writeHead(403, { "content-type": "application/xml" }).end(`<Error><Code>SignatureDoesNotMatch</Code><Url>${req.url}</Url></Error>`);
      }
      if (req.method === "PUT") {
        if (req.headers["transfer-encoding"] || !req.headers["content-length"]) return void res.writeHead(411).end();
        objects.set(oid, await read(req));
        return void res.writeHead(200).end();
      }
      const found = objects.get(oid);
      if (!found) return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": found.length, "x-amz-request-id": "r1" }).end(found);
    })();
  });
  const storePort = await listen(store);

  let port = 0;
  const host = createServer((req, res) => {
    void (async () => {
      seen.push(req.headers);
      if (req.headers.authorization !== CREDENTIAL) return void res.writeHead(401, { "www-authenticate": 'Basic realm="x"', "lfs-authenticate": 'Basic realm="x"' }).end();
      const url = new URL(req.url!, "http://x");
      const lfs = /^\/(.+?)\.git\/(info\/lfs\/objects\/batch|info\/lfs\/verify|gitlab-lfs\/objects\/([0-9a-f]{64})(?:\/\d+)?)$/.exec(url.pathname);
      if (!lfs) return cgi(req, res, root, url);
      const [, repo, what, oid] = lfs;
      if (what === "info/lfs/objects/batch") {
        const ask = JSON.parse((await read(req)).toString()) as { operation: string; transfers?: string[]; objects: { oid: string; size: number }[] };
        batches.push({ operation: ask.operation, transfers: ask.transfers });
        const here = `http://127.0.0.1:${port}/${repo}.git`;
        const reply = ask.objects.map((o) => {
          if (ask.operation === "download" && !objects.has(o.oid)) return { ...o, error: { code: 404, message: `Object does not exist, see http://127.0.0.1:${storePort}/store/${o.oid}?X-Amz-Signature=${SIGNATURE}` } };
          if (style === "gitlab") {
            const header = { Authorization: CREDENTIAL };
            if (ask.operation === "download") return { ...o, authenticated: true, actions: { download: { href: `${here}/gitlab-lfs/objects/${o.oid}`, header } } };
            return objects.has(o.oid) ? o : { ...o, authenticated: true, actions: { upload: { href: `${here}/gitlab-lfs/objects/${o.oid}/${o.size}`, header: { ...header, "Content-Type": "application/octet-stream", "Transfer-Encoding": "chunked" } } } };
          }
          const signed = { href: `http://127.0.0.1:${storePort}/store/${o.oid}?X-Amz-Signature=${SIGNATURE}`, header: { Authorization: `RemoteAuth ${MEDIA_TOKEN}` }, expires_in: 3600 };
          if (ask.operation === "download") return { ...o, actions: { download: signed } };
          // The verify action names the host itself and brings no header: the gateway's own credential is the one that fits.
          return objects.has(o.oid) ? o : { ...o, actions: { upload: signed, verify: { href: `${here}/info/lfs/verify` } } };
        });
        return void res.writeHead(200, { "content-type": "application/vnd.git-lfs+json" }).end(JSON.stringify({ transfer: "basic", objects: reply }));
      }
      if (what === "info/lfs/verify") {
        const { oid: checked, size } = JSON.parse((await read(req)).toString()) as { oid: string; size: number };
        if (objects.get(checked)?.length !== size) return void res.writeHead(404).end();
        verified.push(checked);
        return void res.writeHead(200).end();
      }
      if (req.method === "PUT") {
        // As the nginx in front of GitLab does: a request with both a length and a chunked body is malformed.
        if (req.headers["transfer-encoding"] && req.headers["content-length"]) return void res.writeHead(400).end();
        if (req.headers["transfer-encoding"] !== "chunked") return void res.writeHead(411).end();
        objects.set(oid!, await read(req));
        return void res.writeHead(200).end();
      }
      const found = objects.get(oid!);
      if (!found) return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": found.length }).end(found);
    })();
  });
  port = await listen(host);

  return {
    port,
    objects,
    seen,
    storage,
    batches,
    verified,
    close: async () => {
      host.close();
      store.close();
    },
  };
}

function cgi(req: IncomingMessage, res: import("node:http").ServerResponse, root: string, url: URL) {
  const child = spawn("git", ["http-backend"], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method!,
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      REMOTE_USER: "x-access-token",
      ...(req.headers["content-encoding"] ? { HTTP_CONTENT_ENCODING: req.headers["content-encoding"] } : {}),
      ...(req.headers["git-protocol"] ? { GIT_PROTOCOL: String(req.headers["git-protocol"]) } : {}),
    },
  });
  req.pipe(child.stdin);
  const out: Buffer[] = [];
  child.stdout.on("data", (d: Buffer) => out.push(d));
  child.on("close", () => {
    const all = Buffer.concat(out);
    const end = all.indexOf("\r\n\r\n");
    const headers: Record<string, string> = {};
    let status = 200;
    for (const h of all.subarray(0, end).toString().split("\r\n")) {
      const [k, ...v] = h.split(": ");
      if (k!.toLowerCase() === "status") status = parseInt(v.join(": "));
      else headers[k!] = v.join(": ");
    }
    res.writeHead(status, headers).end(all.subarray(end + 4));
  });
}

export const hostRoot = (dir: string) => join(dir, "upstream");
