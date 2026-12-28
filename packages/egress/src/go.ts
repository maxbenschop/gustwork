import type { IncomingMessage, ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LocalHandler } from "./proxy";
import { endWhenIdle, feed, IDLE_MS } from "./relay";

/**
 * The host Go downloads modules from: `GOPROXY=http://go.gustwork.internal`. Like the git gateway it
 * exists only inside the egress proxy.
 */
export const GO_HOST = "go.gustwork.internal";
/** Google's module mirror. The gateway serves a run only while this host is one its sandbox may reach. */
export const GO_MIRROR = "proxy.golang.org";
/** Where the mirror keeps large modules and Go's own toolchains: it redirects to a signed address in this bucket. */
const BUCKET = { origin: "https://storage.googleapis.com", path: "/proxy-golang-org-prod/" };

/**
 * Go's module mirror, for sandboxes (gustwork#402).
 *
 * `go` would follow the mirror's redirect to Google Cloud Storage itself. Allowing that host would open
 * every bucket there, a way out for anything an agent has read. So the worker follows it: to that one
 * bucket, once, and passes no other host's answer on. The sandbox can only ask for a path of the
 * mirror. Nothing else of its request goes out: no query, no header, no body.
 */
export class GoGateway {
  constructor(private opts: { request?: typeof httpsRequest; idleMs?: number } = {}) {}

  readonly handler: LocalHandler = (req, res, { url, allows }) => {
    // As if the sandbox had asked the mirror itself: a host that isn't on the list is refused, and reported.
    if (!allows(GO_MIRROR, 443)) return deny(res, 403, `${GO_MIRROR} is not one of the hosts this sandbox may reach`);
    if (req.method !== "GET") return deny(res, 405, "use GET");
    this.get(res, new URL(`https://${GO_MIRROR}${url.pathname}`), (answer) => {
      const status = answer.statusCode ?? 502;
      if (status < 300 || status >= 400) return pass(res, status, answer);
      answer.resume();
      const to = URL.canParse(answer.headers.location ?? "") ? new URL(answer.headers.location!) : undefined;
      if (to?.origin !== BUCKET.origin || !to.pathname.startsWith(BUCKET.path)) return deny(res, 502, `${GO_MIRROR} redirected to ${to?.host ?? "nowhere"}, which is not where it keeps modules`);
      this.get(res, to, (file) => {
        if (file.statusCode === 200) return pass(res, 200, file);
        file.resume();
        // Not the storage's own words: its error pages can quote the signed address.
        deny(res, 502, `${to.host} answered ${file.statusCode} for this module`);
      });
    });
  };

  private get(res: ServerResponse, url: URL, onAnswer: (answer: IncomingMessage) => void) {
    const idleMs = this.opts.idleMs ?? IDLE_MS;
    const up = (this.opts.request ?? httpsRequest)(url, { timeout: idleMs }, onAnswer);
    endWhenIdle(up, url.host, idleMs);
    up.on("error", (err) => deny(res, 502, `${url.host}: ${(err as NodeJS.ErrnoException).code ?? "request failed"}`));
    res.on("close", () => up.destroy());
    up.end();
  }
}

/** Streams an answer to the sandbox, with the headers `go` has a use for. */
function pass(res: ServerResponse, status: number, answer: IncomingMessage) {
  for (const name of ["content-type", "content-length"]) if (answer.headers[name] !== undefined) res.setHeader(name, answer.headers[name]);
  res.writeHead(status);
  feed(answer, res);
}

/** In plain text, which `go` prints after the status: the agent sees why. */
function deny(res: ServerResponse, code: number, message: string) {
  if (res.headersSent) return void res.destroy();
  res.writeHead(code, { "content-type": "text/plain; charset=utf-8" }).end(`Go module gateway: ${message}\n`);
}
