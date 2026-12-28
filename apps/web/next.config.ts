import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { NextConfig } from "next";
import { securityHeaders } from "./lib/security-headers";

const root = resolve(import.meta.dirname, "../..");

// One .env for the whole monorepo: load the root file in local development.
const rootEnv = resolve(root, ".env");
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

const config: NextConfig = {
  output: "standalone",
  poweredByHeader: false,
  headers: async () => securityHeaders(),
  devIndicators: { position: "bottom-right" },
  // Trace files from the monorepo root so the standalone build includes workspace packages.
  outputFileTracingRoot: root,
  transpilePackages: ["@gustwork/attach", "@gustwork/audit-stream", "@gustwork/auth", "@gustwork/core", "@gustwork/db", "@gustwork/directory-google", "@gustwork/docs-connectors", "@gustwork/egress", "@gustwork/forge-github", "@gustwork/gateway", "@gustwork/notify", "@gustwork/secrets", "@gustwork/telemetry", "@gustwork/trackers"],
  serverExternalPackages: ["pg", "pg-boss", "nodemailer"],
};

export default config;
