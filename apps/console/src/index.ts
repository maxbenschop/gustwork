/**
 * Starts the operator console (docs/operator-console.md). Refuses to start on a self-hosted
 * install, without our own SSO, or when its two database connections aren't what they must be:
 * DATABASE_URL as gustwork_app (row-level security applies to reads under a support grant), and
 * GUSTWORK_SYSTEM_DATABASE_URL as a role that sees every organization.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { beginOidc, finishOidc } from "@gustwork/auth";
import { assertSchemaCurrent, basePool, connectionRoleProblem, orgDb, systemDb, systemRoleProblem } from "@gustwork/db";
import { createConsole } from "./app";
import { consoleConfig } from "./config";

const settings = consoleConfig();
if (!settings.ok) {
  for (const p of settings.problems) console.error(`[console] ${p}`);
  process.exit(1);
}
const { config } = settings;

const system = systemDb();
await assertSchemaCurrent(system);
const problems = [await systemRoleProblem(system), await connectionRoleProblem(orgDb("00000000-0000-4000-8000-000000000000"))].filter(Boolean);
if (problems.length) {
  for (const p of problems) console.error(`[console] ${p}`);
  process.exit(1);
}

const handle = createConsole({ config, system, base: basePool(), oidc: { begin: beginOidc, finish: finishOidc } });

/** node:http → fetch Request, and back. */
async function serve(req: IncomingMessage, res: ServerResponse) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  else if (Array.isArray(v)) for (const x of v) headers.append(k, x);
  // The address comes from configuration, never from Host: links and the OIDC redirect URI use it.
  const request = new Request(new URL(req.url ?? "/", config.url), { method: req.method, headers, body: chunks.length && req.method !== "GET" && req.method !== "HEAD" ? Buffer.concat(chunks) : undefined });
  const response = await handle(request);
  res.statusCode = response.status;
  for (const [k, v] of response.headers) if (k !== "set-cookie") res.setHeader(k, v);
  const set = response.headers.getSetCookie();
  if (set.length) res.setHeader("set-cookie", set);
  res.end(Buffer.from(await response.arrayBuffer()));
}

createServer((req, res) => {
  serve(req, res).catch((err) => {
    console.error("[console]", err);
    if (!res.headersSent) res.statusCode = 500;
    res.end("Something went wrong.");
  });
}).listen(config.port, () => console.log(`[console] listening on :${config.port} for ${config.url}`));
