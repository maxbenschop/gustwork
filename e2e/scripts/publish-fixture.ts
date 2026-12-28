import { env } from "../src/env";
import { resetFixture } from "../src/github";

/**
 * Puts e2e/fixture on the fixture repository's default branch (docs/e2e.md, "The fixture
 * repository"). The suite does the same before every run; this is for the first time, to see
 * the fixture's own CI go green before Gustwork is pointed at it.
 */
if (!env.githubToken || !env.repo) throw new Error("Set GUSTWORK_E2E_REPO and GUSTWORK_E2E_GITHUB_TOKEN first (docs/e2e.md).");
const { sha, branch } = await resetFixture();
console.log(`${env.repo}: ${branch} is now the fixture (${sha.slice(0, 8)}). Open pull requests, issues and gustwork/ branches from earlier runs are closed.`);
