import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * docs/hosted.md section 3: on hosted Gustwork every request to a URL a tenant supplied goes
 * through `tenantFetch` (src/guard.ts). This test finds every place the server code uses the
 * global `fetch`, or builds an `HttpChatModel` (which fetches a model's base URL), and fails
 * for a file that is not on the reviewed list below.
 *
 * Adding a file here is a review step: say where its requests go. If any of them can go to a
 * URL a tenant typed, stored or returned to us, the file must use `tenantFetch` instead.
 */
type Reason =
  /** Requests a tenant-supplied URL, through `tenantFetch`. */
  | "guarded"
  /** The host is fixed in code, or set by the operator in the environment. */
  | "fixed host"
  /** A client component calling this app's own routes from the browser. */
  | "browser"
  /** Runs for the operator or on a person's own machine (doctor, CLI), with addresses they chose. */
  | "operator"
  /** This worker's own gateway on loopback. */
  | "own gateway";

const REVIEWED: Record<string, [Reason, string]> = {
  // The guard itself, and what is built on it.
  "packages/egress/src/guard.ts": ["guarded", "defines guardedFetch and tenantFetch; the plain fetch is the self-hosted branch"],
  "packages/egress/src/mcp.ts": ["guarded", "McpGateway's default for tests and self-hosted; the worker passes tenantFetch"],
  "packages/gateway/src/gateway.ts": ["guarded", "ModelGateway's default for tests and self-hosted; the worker passes tenantFetch"],
  "packages/gateway/src/chat.ts": ["guarded", "HttpChatModel's default; every caller is on this list"],
  "packages/gateway/src/probe.ts": ["guarded", "probeAgent's default for tests; \"test connection\" in the web app passes tenantFetch"],
  // Cloud credentials (gustwork#98). No address here is a tenant's: the clouds' token services, and the metadata services of
  // the machine itself, which is why this is not tenantFetch. The worker's own identity is never used on hosted (allowEnvironment).
  "packages/gateway/src/credentials.ts": ["fixed host", "sts.<region>.amazonaws.com, oauth2.googleapis.com, login.microsoftonline.com (or the operator's AZURE_AUTHORITY_HOST) and the cloud metadata services"],
  "apps/worker/src/index.ts": ["own gateway", "HttpChatModel calls this worker's model gateway on 127.0.0.1; the Slack client gets api.slack.com or the operator's GUSTWORK_SLACK_API_URL"],

  // GitHub. Self-hosted: github.com or the install's GitHub Enterprise Server. Hosted: github.com only,
  // the App setup routes refuse any other address (apps/web/app/(app)/admin/setup/github/*/route.ts).
  "packages/forge-github/src/auth.ts": ["fixed host", "GitHub API"],
  "packages/forge-github/src/code.ts": ["fixed host", "GitHub API"],
  "packages/forge-github/src/docs.ts": ["fixed host", "GitHub API"],
  "packages/forge-github/src/identity.ts": ["fixed host", "GitHub OAuth and API"],
  "packages/forge-github/src/index.ts": ["fixed host", "GitHub API"],
  "packages/forge-github/src/manifest.ts": ["fixed host", "GitHub App manifest conversion"],
  "packages/forge-github/src/webhook.ts": ["fixed host", "GitHub API: whether the person behind a /gustwork comment may push (mayStartWork), at the connection's API address"],

  // GitLab. Self-hosted only: gitlab.com or the install's own GitLab, whose address an owner sets (GITLAB_URL or the
  // setup checklist). Hosted never builds a client: the connect route, the webhook route and the worker all refuse it.
  "packages/forge-gitlab/src/client.ts": ["fixed host", "GitLab API"],
  "packages/forge-bitbucket/src/client.ts": ["fixed host", "Bitbucket API"],
  // Azure DevOps, the same way: dev.azure.com or the install's own Azure DevOps Server (AZURE_DEVOPS_URL or setup),
  // plus Microsoft Entra's token endpoint and the managed identity endpoint of the machine the worker runs on.
  "packages/forge-azure-devops/src/client.ts": ["fixed host", "Azure DevOps API and Microsoft Entra"],

  // Docs connectors: api.notion.com, api.atlassian.com (a site is named by its cloud id, not a URL), googleapis.com.
  "packages/docs-connectors/src/http.ts": ["fixed host", "Notion, Atlassian and Google APIs"],
  "packages/docs-connectors/src/oauth.ts": ["fixed host", "Notion, Atlassian and Google OAuth endpoints"],
  "packages/directory-google/src/index.ts": ["fixed host", "Google Admin SDK Directory API and Google OAuth token endpoint"],

  // Slack and issue trackers: one connection per install, from the environment. A hosted process refuses to start with them set.
  "packages/slack/src/client.ts": ["fixed host", "slack.com/api, or the operator's GUSTWORK_SLACK_API_URL"],
  "packages/notify/src/slack.ts": ["fixed host", "slack.com/api, or the operator's GUSTWORK_SLACK_API_URL"],
  "packages/notify/src/index.ts": ["fixed host", "passes fetch to the Slack client above"],
  "apps/web/lib/slack.ts": ["fixed host", "passes fetch to the Slack client above"],
  "packages/trackers/src/linear.ts": ["fixed host", "api.linear.app"],
  "packages/trackers/src/jira.ts": ["fixed host", "the operator's GUSTWORK_JIRA_URL"],
  // Audit streams (HALL-68): webhook, Splunk, Datadog, S3 and GCS URLs a tenant typed. Both callers (the worker and the web
  // app's "Send test event") pass tenantFetch, and a resolver that refuses private syslog hosts on hosted.
  "packages/audit-stream/src/index.ts": ["guarded", "createSink's default for tests and self-hosted; every caller passes tenantFetch"],
  "packages/db/src/keys.ts": ["fixed host", "the operator's key management service, GUSTWORK_KMS_URL"],
  "packages/secrets/src/index.ts": [
    "fixed host",
    "the operator's cloud KMS (GUSTWORK_KMS_URL), Vault (VAULT_ADDR), AWS and Google APIs, and their metadata and token endpoints. A secret reference only supplies a path under GUSTWORK_EXTERNAL_SECRETS, never a host (an ARN's region picks among *.amazonaws.com), and hosted follows no reference",
  ],

  "packages/sandbox-k8s/src/registry.ts": ["fixed host", "the operator's snapshot registry, and an environment image's registry, which on hosted must be on GUSTWORK_IMAGE_REGISTRIES before the worker creates anything from it (imageRefusal in apps/worker/src/pools.ts)"],
  "packages/doctor/src/index.ts": ["operator", "gustwork doctor: the install's own addresses and GitHub"],

  "apps/web/components/CommandPalette.tsx": ["browser", "/search/palette"],
  "apps/web/components/home/LiveUpdates.tsx": ["browser", "/api/my-work"],
  "apps/web/components/session/Live.tsx": ["browser", "/api/sessions/:id/presence"],
};

/** Tenant-reachable requests that are not guarded yet. Empty: keep it that way, or say here why not. */
const KNOWN_GAPS: Record<string, string> = {};

const root = resolve(import.meta.dirname, "../../..");
const SKIP_DIRS = new Set(["node_modules", ".next", "test", "tests", "e2e", "scripts", "dist", "coverage", "public"]);

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (!SKIP_DIRS.has(name)) sources(path, out);
    } else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && !/\.(test|spec|d)\.[a-z]+$/.test(name) && !/\.config\.[a-z]+$/.test(name)) out.push(path);
  }
  return out;
}

/** Uses of the global `fetch` as a call or as a value, and HttpChatModel constructions. Types (`typeof fetch`) and members (`this.fetch`, `opts.fetch`) are not uses. */
const USES = [
  /(?<![.\w$])fetch\s*\(/, // fetch(url)
  /(?:\?\?|\|\||=|,|\(|\?|:)\s*fetch\b(?!\s*[:(?.\w])/, // ?? fetch, = fetch, (token, fetch, url), cond ? fetch : x
  /^\s*fetch\s*,?\s*$/, // `fetch,` as a shorthand property on its own line
  /[{,]\s*fetch\s*[},]/, // { fetch }
  /new\s+HttpChatModel\s*\(/,
];

function uses(file: string): number[] {
  const lines = readFileSync(file, "utf8").split("\n");
  const found: number[] = [];
  let inBlockComment = false;
  lines.forEach((raw, i) => {
    let line = raw;
    if (inBlockComment) {
      const end = line.indexOf("*/");
      if (end < 0) return;
      line = line.slice(end + 2);
      inBlockComment = false;
    }
    line = line.replace(/\/\*.*?\*\//g, "");
    const open = line.indexOf("/*");
    if (open >= 0) {
      inBlockComment = true;
      line = line.slice(0, open);
    }
    line = line.replace(/(^|\s)\/\/.*$/, "");
    // `typeof fetch` is a type, and a method named fetch is not the global.
    line = line.replace(/typeof\s+fetch\b/g, "typeof F").replace(/\b(?:private|public|protected|readonly|async)\s+fetch\b/g, "member");
    if (USES.some((re) => re.test(line))) found.push(i + 1);
  });
  return found;
}

const scanned = [join(root, "apps/web"), join(root, "apps/worker/src"), ...readdirSync(join(root, "packages")).map((p) => join(root, "packages", p, "src"))].filter((d) => {
  try {
    return statSync(d).isDirectory();
  } catch {
    return false;
  }
});
const found = new Map<string, number[]>();
for (const dir of scanned) {
  for (const file of sources(dir)) {
    const lines = uses(file);
    if (lines.length) found.set(relative(root, file), lines);
  }
}

describe("requests from server code", () => {
  it("finds the call sites it is meant to find", () => {
    // If the scan breaks (a moved directory, a changed pattern), it must not pass by finding nothing.
    for (const file of ["packages/gateway/src/gateway.ts", "packages/egress/src/mcp.ts", "apps/worker/src/index.ts", "packages/doctor/src/index.ts", "apps/web/components/session/Live.tsx"]) {
      expect([...found.keys()], file).toContain(file);
    }
  });

  it("uses fetch only in reviewed files", () => {
    const unreviewed = [...found].filter(([file]) => !REVIEWED[file] && !KNOWN_GAPS[file]).map(([file, lines]) => `${file}:${lines.join(",")}`);
    expect(unreviewed, "these files use fetch or HttpChatModel: use tenantFetch from @gustwork/egress for a tenant-supplied URL, then add the file to REVIEWED with where its requests go").toEqual([]);
  });

  it("keeps the reviewed list to files that still use fetch", () => {
    const stale = [...Object.keys(REVIEWED), ...Object.keys(KNOWN_GAPS)].filter((file) => !found.has(file));
    expect(stale, "remove these from the list").toEqual([]);
  });

  it("requests tenant-supplied URLs with tenantFetch where the list says so", () => {
    const text = (file: string) => readFileSync(join(root, file), "utf8");
    for (const file of ["apps/web/lib/provider-models.ts", "apps/web/lib/provider-input.ts", "apps/worker/src/slack-webhook.ts", "packages/auth/src/oidc.ts"]) {
      expect(text(file), file).toMatch(/\btenantFetch\b/);
    }
    const worker = text("apps/worker/src/index.ts");
    expect(worker).toMatch(/new ModelGateway\(\{[^}]*fetch: tenantFetch/);
    expect(worker).toMatch(/new McpGateway\(\{[^}]*fetch: tenantFetch/);
    // The worker's own chat client only ever talks to its gateway on loopback (apps/worker/src/model-access.ts).
    expect(worker.match(/new HttpChatModel\(/g)).toHaveLength(1);
    expect(text("apps/worker/src/model-access.ts")).toMatch(/baseUrl: local\.baseUrl/);
    expect(text("packages/auth/src/oidc.ts")).toMatch(/\[oidc\.customFetch\]: tenantFetch/);
  });
});
