/**
 * Checks sandbox egress on this machine against the real provider
 * (GUSTWORK_SANDBOX_PROVIDER: Docker by default, or Kubernetes or Firecracker with
 * their settings): starts the proxy, runs a sandbox, and confirms that only
 * allowed hosts are reachable and that git works only through the gateway.
 * Run with `gustwork check egress` on an install, or `pnpm --filter @gustwork/worker check:egress` in a checkout.
 * The exit code is the checks' verdict: a cleanup step that fails only prints a warning.
 */
import { withEnv } from "@gustwork/core";
import { EgressProxy, GIT_HOST, GitGateway, gitOriginUrl, GO_HOST, GO_MIRROR, GoGateway, JAVA_PROXY_PORT, prepareSandbox, proxyEnv, type BlockedRequest } from "@gustwork/egress";
import { removeNetwork } from "@gustwork/sandbox";
import { sandboxProviderName, startSandboxBackend } from "../src/sandbox-backend";

const image = process.env.GUSTWORK_SANDBOX_IMAGE ?? "gustwork-sandbox:local";
const network = "gustwork-sandbox-check";
const port = 13128;
const providerName = sandboxProviderName(process.env);

const gateway = new GitGateway();
const proxy = new EgressProxy({ local: { [GIT_HOST]: gateway.handler, [GO_HOST]: new GoGateway().handler } });
await proxy.listen(port);
// Its own Docker network and Kubernetes namespace, so a running worker's are left alone.
const backend = await startSandboxBackend(
  { ...process.env, GUSTWORK_SANDBOX_NETWORK: network, GUSTWORK_K8S_NAMESPACE: process.env.GUSTWORK_K8S_CHECK_NAMESPACE ?? "gustwork-check", GUSTWORK_K8S_NETWORK_POLICY: "manage" },
  { image, proxyPort: port, open: false, log: (m) => console.log(m) },
);
const exposed = { host: backend.proxyHost };
const blocked: BlockedRequest[] = [];
const lease = proxy.lease({ allow: ["registry.npmjs.org", GO_MIRROR], onBlocked: (b) => blocked.push(b) });
// A public repository needs no credential; real runs get the GitHub App's token added here.
gateway.grant(lease.token, {
  repo: "octocat/Hello-World",
  pushBranch: "gustwork/check",
  remote: async () => ({ url: "https://github.com/octocat/Hello-World.git", headers: {} }),
});
const cleanUp = async (what: string, step: () => Promise<void>) => {
  try {
    await step();
  } catch (e) {
    console.warn(`warning: could not clean up ${what}: ${e instanceof Error ? e.message : e}`);
  }
};
const tearDown = async () => {
  await cleanUp("the sandbox backend", () => backend.close());
  await cleanUp("the proxy", () => proxy.close());
  if (providerName === "docker") {
    await cleanUp(`the Docker network ${network}`, async () => {
      const problem = await removeNetwork(network);
      if (problem) throw new Error(problem);
    });
  }
};

const sandbox = await backend.provider.create({}).catch(async (e) => {
  await tearDown();
  throw e;
});
const sb = withEnv(sandbox, await prepareSandbox(sandbox, proxyEnv(lease.url(exposed.host, port))));

let failed = 0;
const expect = async (label: string, cmd: string, ok: (out: string, code: number) => boolean) => {
  const r = await sb.exec(cmd, { timeoutMs: 60_000 });
  const out = (r.stdout + r.stderr).trim();
  const pass = ok(out, r.exitCode);
  if (!pass) failed++;
  console.log(`${pass ? "ok  " : "FAIL"} ${label}${pass ? "" : `\n     exit ${r.exitCode}: ${out.slice(0, 300)}`}`);
};

try {
  await expect("https://example.com is refused by the proxy", "curl -sS -o /dev/null --max-time 10 https://example.com", (o) => o.includes("403"));
  await expect("http://example.com is refused by the proxy", "curl -sS -o /dev/null -w '%{http_code}' --max-time 10 http://example.com", (o) => o.startsWith("403"));
  await expect("bypassing the proxy finds no route", "curl -sS --noproxy '*' -o /dev/null --max-time 5 http://1.1.1.1", (_, c) => c !== 0);
  await expect("outside names do not resolve", "getent hosts example.com", (_, c) => c !== 0);
  await expect("the proxy needs the run's token", `curl -sS -o /dev/null --max-time 10 -x http://${exposed.host}:${port} https://registry.npmjs.org`, (o) => o.includes("407"));
  await expect("npm installs from an allowed registry", "cd /tmp && mkdir -p p && cd p && npm init -y >/dev/null && npm install --no-audit --no-fund is-odd", (_, c) => c === 0);
  await expect("git clones through the gateway", `git clone -q --depth 1 ${gitOriginUrl("octocat/Hello-World")} /tmp/hw`, (_, c) => c === 0);
  await expect("the clone holds no credential", "cat /tmp/hw/.git/config; env | grep -i -E 'github|ghs_|ghp_' || true", (o) => !/ghs_|ghp_|x-access-token|github_token/i.test(o));
  // A receive-pack request updating master, as `git push origin HEAD:master` would send it.
  const update = `${"0".repeat(40)} ${"1".repeat(40)} refs/heads/master\\0report-status\\n`;
  const pkt = `${(update.length - 2 + 4).toString(16).padStart(4, "0")}${update}0000`;
  await expect(
    "the gateway refuses a push to master",
    `printf '${pkt}' | curl -sS -X POST --data-binary @- -H 'content-type: application/x-git-receive-pack-request' ${gitOriginUrl("octocat/Hello-World")}/git-receive-pack`,
    (o) => o.includes("may only push"),
  );
  await expect("the gateway refuses other repositories", `git ls-remote ${gitOriginUrl("octocat/Spoon-Knife")}`, (o, c) => c !== 0 && o.includes("may only reach"));
  await expect("github.com is not reachable directly", "git ls-remote https://github.com/octocat/Hello-World.git HEAD", (_, c) => c !== 0);
  await expect("node fetch goes through the proxy", "node -e \"fetch('https://registry.npmjs.org/left-pad').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))\"", (_, c) => c === 0);
  // What a JVM uses: it takes no password for a proxy, so the sandbox has one on its loopback address that needs none.
  const java = `curl -sS -o /dev/null --max-time 20 -w '%{http_code}' -x http://127.0.0.1:${JAVA_PROXY_PORT}`;
  await expect("Java's way out reaches an allowed host", `${java} https://registry.npmjs.org/left-pad`, (o) => o === "200");
  await expect("Java's way out reaches no other host", `${java} https://example.org`, (o) => o.includes("403"));
  // The mirror redirects a module this large to a storage host that is closed to the sandbox. Its first bytes are enough.
  await expect("large Go modules come through the gateway", `curl -sS --max-time 60 http://${GO_HOST}/github.com/aws/aws-sdk-go/@v/v1.55.5.zip 2>/dev/null | head -c 2`, (o) => o === "PK");
  const reported = blocked.map((b) => `${b.host}:${b.port}`).sort().join(" ");
  const want = "example.com:443 example.com:80 example.org:443 github.com:443";
  if (reported !== want) failed++;
  console.log(`${reported === want ? "ok  " : "FAIL"} blocked requests were reported (${reported || "none"})`);
} finally {
  await cleanUp("the sandbox", () => sb.destroy());
  lease.release();
  await tearDown();
}
console.log(failed ? `\n${failed} check(s) failed` : `\nSandbox egress is locked down (${providerName}).`);
process.exit(failed ? 1 : 0);
