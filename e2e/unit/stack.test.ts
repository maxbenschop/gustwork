import { afterEach, describe, expect, it, vi } from "vitest";

// env.ts reads the environment when it is imported, so each case imports the modules fresh.
async function load(vars: Record<string, string>) {
  vi.resetModules();
  for (const [k, v] of Object.entries(vars)) vi.stubEnv(k, v);
  return import("../src/stack");
}
afterEach(() => vi.unstubAllEnvs());

const parse = (text: string) => Object.fromEntries(text.split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

describe("the fresh install's .env", () => {
  it("pins the published version and points Slack at the mock", async () => {
    const { installEnv } = await load({ GUSTWORK_E2E_IMAGES: "1.4.0" });
    const vars = parse(installEnv({ GITHUB_APP_ID: "42", GITHUB_APP_PRIVATE_KEY: "-----BEGIN KEY-----\nabc\n-----END KEY-----\n", GITHUB_TOKEN: "ghp_person" }));
    expect(vars.GUSTWORK_VERSION).toBe("1.4.0");
    expect(vars.GUSTWORK_SLACK_API_URL).toBe("http://host.docker.internal:3999/api");
    expect(vars.GUSTWORK_URL).toBe("http://localhost:3000");
    // One line, as a .env needs, and the App wins over a personal token.
    expect(vars.GITHUB_APP_PRIVATE_KEY).toBe("-----BEGIN KEY-----\\nabc\\n-----END KEY-----\\n");
    expect(vars.GITHUB_TOKEN).toBeUndefined();
    expect(Buffer.from(vars.GUSTWORK_SECRET_KEY!, "base64")).toHaveLength(32);
    // docker-compose.yml refuses to start without one.
    expect(vars.POSTGRES_PASSWORD).toBe("gustwork-e2e");
  });
  it("leaves the version out for images built from the checkout and falls back to a token", async () => {
    const { installEnv } = await load({ GUSTWORK_E2E_IMAGES: "build" });
    const vars = parse(installEnv({ GITHUB_TOKEN: "ghp_person" }));
    expect(vars.GUSTWORK_VERSION).toBeUndefined();
    expect(vars.GITHUB_TOKEN).toBe("ghp_person");
    expect(vars.GITHUB_APP_ID).toBeUndefined();
    expect(vars.GUSTWORK_RUN_BUDGET_USD).toBe("2");
  });
  it("runs with the default CPUs of a new install, unless they are set (gustwork#463)", async () => {
    const { installEnv } = await load({ GUSTWORK_E2E_IMAGES: "build" });
    expect(parse(installEnv({})).GUSTWORK_SANDBOX_CPUS).toBeUndefined();
    expect(parse(installEnv({ GUSTWORK_SANDBOX_CPUS: "3" })).GUSTWORK_SANDBOX_CPUS).toBe("3");
  });
});

describe("the fresh install on a network without internet access", () => {
  it("writes nothing about GitHub or a registry when nothing is set", async () => {
    const { installEnv } = await load({ GUSTWORK_E2E_IMAGES: "1.4.0" });
    const vars = parse(installEnv({ GITHUB_TOKEN: "ghp_person" }));
    for (const key of ["GITHUB_URL", "GITHUB_API_URL", "GUSTWORK_REGISTRY", "GUSTWORK_POSTGRES_IMAGE"]) expect(vars[key], key).toBeUndefined();
  });
  it("points the install at the GitHub Enterprise Server the suite uses, API URL derived", async () => {
    const { installEnv } = await load({});
    const vars = parse(installEnv({ GITHUB_APP_ID: "42", GITHUB_APP_PRIVATE_KEY: "key", GUSTWORK_E2E_GITHUB_URL: "https://ghe.internal/" }));
    expect(vars.GITHUB_URL).toBe("https://ghe.internal");
    expect(vars.GITHUB_API_URL).toBe("https://ghe.internal/api/v3");
  });
  it("passes on GITHUB_URL and GITHUB_API_URL as before, and the suite's own settings win", async () => {
    const { installEnv } = await load({});
    const plain = parse(installEnv({ GITHUB_URL: "https://ghe.internal", GITHUB_API_URL: "https://ghe.internal/api/v3" }));
    expect([plain.GITHUB_URL, plain.GITHUB_API_URL]).toEqual(["https://ghe.internal", "https://ghe.internal/api/v3"]);
    // What GitHub Actions sets on github.com: only the API URL, and only that is written.
    const actions = parse(installEnv({ GITHUB_API_URL: "https://api.github.com" }));
    expect([actions.GITHUB_URL, actions.GITHUB_API_URL]).toEqual([undefined, "https://api.github.com"]);
    const both = parse(installEnv({ GITHUB_URL: "https://old.internal", GITHUB_API_URL: "https://old.internal/api/v3", GUSTWORK_E2E_GITHUB_URL: "https://ghe.internal", GUSTWORK_E2E_GITHUB_API_URL: "https://api.ghe.internal" }));
    expect([both.GITHUB_URL, both.GITHUB_API_URL]).toEqual(["https://ghe.internal", "https://api.ghe.internal"]);
  });
  it("pulls a published version from an internal registry", async () => {
    const { installEnv, composeOverride } = await load({ GUSTWORK_E2E_IMAGES: "1.4.0", GUSTWORK_E2E_REGISTRY: "registry.internal/gustwork/" });
    const vars = parse(installEnv({ GITHUB_TOKEN: "ghp_person", GUSTWORK_POSTGRES_IMAGE: "registry.internal/library/postgres:17" }));
    expect(vars.GUSTWORK_REGISTRY).toBe("registry.internal/gustwork");
    expect(vars.GUSTWORK_VERSION).toBe("1.4.0");
    expect(vars.GUSTWORK_POSTGRES_IMAGE).toBe("registry.internal/library/postgres:17");
    // The image names stay the published docker-compose.yml's own, built from GUSTWORK_REGISTRY.
    expect(composeOverride()).not.toContain("image:");
  });
  it("ignores the registry for images that are already on the machine", async () => {
    const { installEnv } = await load({ GUSTWORK_E2E_IMAGES: "local", GUSTWORK_E2E_REGISTRY: "registry.internal/gustwork" });
    expect(parse(installEnv({ GITHUB_TOKEN: "ghp_person" })).GUSTWORK_REGISTRY).toBeUndefined();
  });
});

describe("the compose override", () => {
  it("only moves ports and adds the host route for published images", async () => {
    const { composeOverride } = await load({ GUSTWORK_E2E_IMAGES: "1.4.0", GUSTWORK_E2E_WEB_PORT: "3100" });
    const yml = composeOverride();
    expect(yml).toContain('ports: !override ["3100:3000"]');
    expect(yml).toContain("host.docker.internal:host-gateway");
    expect(yml).not.toContain("image:");
  });
  it("swaps in the locally built images, sandbox included", async () => {
    const { composeOverride, LOCAL_IMAGES } = await load({ GUSTWORK_E2E_IMAGES: "local" });
    const yml = composeOverride();
    for (const tag of Object.values(LOCAL_IMAGES)) expect(yml).toContain(`image: ${tag}`);
    expect(yml).toContain(`GUSTWORK_SANDBOX_IMAGE: ${LOCAL_IMAGES.sandbox}`);
  });
});

describe("reading the web log", () => {
  it("finds nothing in a log without a setup code", async () => {
    const { setupCode } = await load({});
    expect(setupCode("▲ Next.js\n✓ Ready")).toBeUndefined();
  });
});
