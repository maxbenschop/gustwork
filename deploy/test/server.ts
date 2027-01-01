/**
 * A server for the tests of deploy/install.sh: a temp directory for each test, and `docker`, `curl` and the
 * rest replaced by scripts that record how they were called. The installer itself runs for real.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";

export const SCRIPT = resolve(import.meta.dirname, "../install.sh");
export const SECRETS = ["GUSTWORK_SECRET_KEY", "POSTGRES_PASSWORD"] as const;
export const INSTALL = ["install", "--domain", "gustwork.example.com", "--email", "ana@example.com", "--yes"];

/** This test's directory, and the install in it. */
export let tmp: string;
export let dir: string;

/**
 * Answers what the installer asks. In COMPOSE_IMAGES, `{v}` is the release .env names, as in the real
 * compose file. AT_PULL is the signal the installer gets while it pulls. A database that is restored
 * lands in $LOADED.
 */
const DOCKER = `#!/bin/sh
echo "docker $*" >> "$CALLS"
case "$1 $2" in
  "info --format") echo "\${CPUS:-4} $((\${MEM_MB:-8192} * 1048576)) /nonexistent/docker" ;;
  "compose version") echo "\${COMPOSE_VERSION:-2.29.1}" ;;
  "image inspect") case " \${IMAGES_MISSING:-} " in *" $3 "*) exit 1 ;; esac ;;
  "image ls") printf '%s\\n' \${IMAGES_HERE:-} | grep "^$5:" ;;
  "image rm") case " \${IMAGES_USED:-} " in *" $3 "*) echo "conflict: container is using its referenced image" >&2; exit 1 ;; esac ;;
  "compose --project-directory")
    case "$*" in
      *" config --images") printf '%s\\n' \${COMPOSE_IMAGES:-} | sed "s/{v}/$(sed -n 's/^GUSTWORK_VERSION=//p' "$GUSTWORK_DIR/.env")/" ;;
      *" pull "*)
        [ -z "\${AT_PULL:-}" ] || kill "-$AT_PULL" "$PPID"
        [ "\${PULL:-}" != fail ] || exit 1 ;;
      *" ps -q "*) [ -n "\${STOPPED:-}" ] || echo abc123 ;;
      *" run --rm --no-deps -T migrate")
        echo "[migrate] applying 0042_teams"
        [ "\${MIGRATE:-}" != fail ] || { echo "Migration 0042_teams failed and was rolled back; the database is at the migration before it. out of shared memory" >&2; exit 1; } ;;
      *" up -d "*) [ "\${UP:-}" != fail ] || exit 1 ;;
      *" ps -a --format "*) printf '%s\\n' postgres/running/healthy/0 caddy/running//0 migrate/exited//0 web/running/unhealthy/0 worker/created//0 ;;
      *" logs --no-log-prefix --tail 20 "*) echo "the log of $(echo "$*" | sed 's/.* //')" ;;
      *" psql "*"select image from environments"*) printf '%s\\n' \${ENVIRONMENT_IMAGES:-} ;;
      *" psql "*"rename to gustwork_before"*) [ "\${SWAP:-}" != fail ] || { echo 'ERROR:  database "gustwork" is being accessed by other users' >&2; exit 3; } ;;
      *" psql "*" -1 -d "*) cat > "$LOADED"; [ "\${LOAD:-}" != fail ] || { echo "ERROR:  could not extend file: No space left on device" >&2; exit 3; } ;;
      *"gustwork auth link nobody@"*) echo "No member with the email nobody@example.com." >&2; exit 1 ;;
      *"gustwork auth link "*) echo "Sign-in link for Ana <ana@example.com>, valid 15 minutes, once:"; echo; echo "  https://gustwork.example.com/auth/email?token=tok123" ;;
      *"gustwork url "*) [ "\${SAVE_ADDRESS:-}" != fail ] || { echo "Usage: pnpm gustwork auth link <email>" >&2; exit 1; } ;;
      *"gustwork doctor") echo "ok    Database  Connected." ;;
      *pg_dump*)
        echo "-- PostgreSQL database dump"
        case "\${PG_DUMP:-}" in died) exit 137 ;; cut-off) exit 0 ;; esac
        echo "-- PostgreSQL database dump complete" ;;
    esac ;;
esac
exit 0
`;

/**
 * For a download, writes the file; there is no release 9.9.9. OPENS is who can open Gustwork's address:
 * everybody (by default), only this server, when it asks itself ("here"), or nobody ("no").
 */
const CURL = `#!/bin/sh
echo "curl $*" >> "$CALLS"
out="" asks=everybody
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; fi
  if [ "$1" = "--resolve" ]; then asks=here; fi
  case "$1" in http*) url="$1" ;; esac
  shift
done
case "$url" in
  */v9.9.9/*) exit 22 ;;
  */api/health) case "\${OPENS:-$asks}" in "$asks") ;; *) exit 7 ;; esac ;;
esac
if [ -n "$out" ] && [ "$out" != /dev/null ]; then echo "# from $url" > "$out"; fi
exit 0
`;

/** The table lives in $CRONTAB_FILE. */
const CRONTAB = `#!/bin/sh
echo "crontab $*" >> "$CALLS"
case "$1" in
  -l) [ -f "$CRONTAB_FILE" ] || { echo "no crontab for you" >&2; exit 1; }; cat "$CRONTAB_FILE" ;;
  -) cat > "$CRONTAB_FILE" ;;
esac
`;

const STUBS = {
  docker: DOCKER,
  curl: CURL,
  crontab: CRONTAB,
  systemctl: `#!/bin/sh\necho "systemctl $*" >> "$CALLS"\n`,
  // 100 GB free, whatever the machine running the tests has.
  df: `#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/x 209715200 104857600 104857600 50% /"\n`,
};

/** Shared by the tests of a file: macOS checks every new script on its first run, which adds up. */
let stubs: string;

beforeAll(() => {
  stubs = mkdtempSync(join(tmpdir(), "gustwork-stubs-"));
  for (const [name, script] of Object.entries(STUBS)) writeFileSync(join(stubs, name), script, { mode: 0o755 });
});
afterAll(() => rmSync(stubs, { recursive: true, force: true }));

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "gustwork-install-"));
  dir = join(tmp, "gustwork");
  mkdirSync(join(tmp, "bin"));
  mkdirSync(join(tmp, "stubs"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** Where commands come from: this test's own stubs, the shared ones, then `rest`. */
export const pathWith = (rest: string) => `${join(tmp, "stubs")}:${stubs}:${rest}`;

export const runEnv = () => ({
  PATH: pathWith("/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin"),
  HOME: tmp,
  GUSTWORK_DIR: dir,
  GUSTWORK_BIN_DIR: join(tmp, "bin"),
  GUSTWORK_URL_INTERVAL: "0",
  CALLS: join(tmp, "calls.log"),
  CRONTAB_FILE: join(tmp, "crontab"),
  LOADED: join(tmp, "loaded.sql"),
  GUSTWORK_SCHEDULER: "cron",
  GUSTWORK_SYSTEMD_DIR: join(tmp, "systemd"),
});

export function run(script: string, args: string[], extra: Record<string, string> = {}) {
  const r = spawnSync("sh", [script, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...runEnv(), ...extra } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

export const gustwork = (...args: string[]) => run(SCRIPT, args);

/** What .env says. */
export const env = () =>
  Object.fromEntries(
    readFileSync(join(dir, ".env"), "utf8")
      .split("\n")
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );

/** Every call of a stub so far, one per line. */
export const calls = () => (existsSync(join(tmp, "calls.log")) ? readFileSync(join(tmp, "calls.log"), "utf8") : "");
export const forgetCalls = () => writeFileSync(join(tmp, "calls.log"), "");

export const repoFile = (path: string) => readFileSync(resolve(import.meta.dirname, "../..", path), "utf8");
