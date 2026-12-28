import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { checkPushPaths } from "../src/git-paths";

it("reaches a code host with a certificate from an authority of your own, as the worker does (gustwork#423)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gustwork-git-ca-"));
  const [key, cert, pack] = ["key.pem", "cert.pem", "empty.pack"].map((f) => join(dir, f)) as [string, string, string];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
  const header = Buffer.from("PACK\0\0\0\x02\0\0\0\0", "latin1");
  writeFileSync(pack, Buffer.concat([header, createHash("sha1").update(header).digest()]));
  // It has no repositories: asking for one that isn't there is far enough.
  const host = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_req, res) => void res.writeHead(404).end());
  await new Promise<void>((r) => host.listen(0, "127.0.0.1", r));
  const remote = async () => ({ url: `https://localhost:${(host.address() as AddressInfo).port}/acme/api.git`, headers: {} });
  const check = () => checkPushPaths(pack, 0, [{ newOid: "a".repeat(40), ref: "refs/heads/x" }], { scopes: ["services/payments/**"], remote, branch: "x", base: { branch: "main" } });
  try {
    vi.stubEnv("NODE_EXTRA_CA_CERTS", undefined);
    expect(await check()).toMatch(/couldn't check .*certificate/s);
    vi.stubEnv("NODE_EXTRA_CA_CERTS", cert);
    expect(await check()).toMatch(/couldn't check .*acme\/api\.git\/' not found/s);
  } finally {
    vi.unstubAllEnvs();
    host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
