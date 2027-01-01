/**
 * Runs deploy/install.sh for real, with stand-ins for `docker` and `curl` (server.ts). Proves what the
 * installer writes and that running it again never changes a secret. Moving to another release: move.test.ts.
 * Putting a backup back: restore.test.ts.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { calls, dir, env, gustwork, INSTALL, pathWith, repoFile, run, runEnv, SCRIPT, SECRETS, tmp } from "./server";

describe("gustwork install", () => {
  it("writes .env with generated secrets, the Caddyfile and the gustwork command, starts everything and prints the sign-in link", () => {
    const r = gustwork(...INSTALL);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);

    const e = env();
    expect(e).toMatchObject({
      GUSTWORK_DOMAIN: "gustwork.example.com",
      GUSTWORK_URL: "https://gustwork.example.com",
      GUSTWORK_OWNER_EMAIL: "ana@example.com",
      GUSTWORK_ATTACH_URL: "wss://gustwork.example.com/_attach",
      GUSTWORK_SSH_HOST: "gustwork.example.com",
      GUSTWORK_BIND: "0.0.0.0",
      GUSTWORK_TRUSTED_PROXIES: "1",
      // 4 vCPU and 8 GB: one vCPU and 2 GB for Gustwork itself, 3 GB per run.
      GUSTWORK_WORKER_CONCURRENCY: "2",
    });
    expect(Buffer.from(e.GUSTWORK_SECRET_KEY!, "base64")).toHaveLength(32);
    expect(e.POSTGRES_PASSWORD).toMatch(/^[0-9a-f]{48}$/);
    // The newest release names its own version, and GitHub issues the webhook secret with the App
    // (Admin → Setup): one in .env would override it and break every delivery.
    expect(e).not.toHaveProperty("GUSTWORK_VERSION");
    expect(e).not.toHaveProperty("GITHUB_WEBHOOK_SECRET");
    expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);

    const caddy = readFileSync(join(dir, "caddy/Caddyfile"), "utf8");
    expect(caddy).toContain("gustwork.example.com {");
    expect(caddy).toContain("email ana@example.com");
    expect(caddy).toMatch(/handle \/_attach\* \{\s+reverse_proxy worker:3200/);
    expect(caddy).toMatch(/handle \{\s+reverse_proxy web:3000/);
    expect(caddy).toContain("\n\theader Strict-Transport-Security max-age=31536000\n");

    expect(readFileSync(join(dir, "docker-compose.yml"), "utf8")).toBe(repoFile("docker-compose.yml"));
    expect(readFileSync(join(dir, "compose.server.yml"), "utf8")).toBe(repoFile("deploy/compose.server.yml"));
    expect(existsSync(join(dir, "compose.local.yml"))).toBe(false);
    expect(readlinkSync(join(tmp, "bin/gustwork"))).toBe(join(dir, "gustwork"));

    const log = calls();
    expect(log).toContain(`-f ${dir}/docker-compose.yml -f ${dir}/compose.server.yml pull --quiet`);
    expect(log).toContain("up -d --wait");
    expect(log).toContain("curl -fsS --connect-timeout 5 --max-time 10 -o /dev/null https://gustwork.example.com/api/health");
    expect(log.indexOf("pull --quiet")).toBeLessThan(log.indexOf("up -d --wait"));
    expect(log).not.toContain("docker build");

    expect(r.out).toContain("Gustwork is running at https://gustwork.example.com");
    expect(r.out).toContain("https://gustwork.example.com/auth/email?token=tok123");
    expect(r.out).toContain("ok    Database  Connected.");
  });

  it("never changes existing secrets when run again, even with a new domain", () => {
    expect(gustwork(...INSTALL).code).toBe(0);
    const before = env();
    writeFileSync(join(dir, ".env"), `${readFileSync(join(dir, ".env"), "utf8").replace("GUSTWORK_WORKER_CONCURRENCY=2", "GUSTWORK_WORKER_CONCURRENCY=6")}GITHUB_APP_ID=12345\n`);

    const again = gustwork("install", "--yes");
    expect(again.code).toBe(0);
    expect(again.out).toContain("everything else was left as it is");
    expect(again.out).not.toContain("GUSTWORK_OWNER_EMAIL only names the owner");
    expect(again.out).not.toContain("The address changed");
    expect(env()).toEqual({ ...before, GITHUB_APP_ID: "12345", GUSTWORK_WORKER_CONCURRENCY: "6" });

    const moved = gustwork("install", "--domain", "Agents.Example.com", "--yes");
    expect(moved.code).toBe(0);
    expect(moved.out).toContain("The address changed");
    const after = env();
    for (const k of SECRETS) expect(after[k], k).toBe(before[k]);
    expect(after).toMatchObject({
      GUSTWORK_DOMAIN: "agents.example.com",
      GUSTWORK_URL: "https://agents.example.com",
      GUSTWORK_ATTACH_URL: "wss://agents.example.com/_attach",
      GUSTWORK_OWNER_EMAIL: "ana@example.com",
      GITHUB_APP_ID: "12345",
    });
    expect(readFileSync(join(dir, "caddy/Caddyfile"), "utf8")).toContain("agents.example.com {");
    // One line per key: nothing was appended twice.
    const keys = readFileSync(join(dir, ".env"), "utf8").split("\n").filter((l) => l.includes("=")).map((l) => l.split("=")[0]);
    expect(new Set(keys).size).toBe(keys.length);
  });

  // The address saved in the app wins over GUSTWORK_URL, so a corrected domain has to reach the
  // database, or links and single sign-on keep using the old one (gustwork#426).
  it("saves a changed domain in the app too, before it prints a sign-in link", () => {
    expect(gustwork(...INSTALL).code).toBe(0);
    expect(calls()).not.toContain("gustwork url");
    expect(gustwork("install", "--yes").code).toBe(0);
    expect(calls()).not.toContain("gustwork url");

    const moved = gustwork("install", "--domain", "agents.example.com", "--yes");
    expect(moved.code).toBe(0);
    const log = calls();
    expect(log).toContain("gustwork url https://agents.example.com");
    expect(log.lastIndexOf("gustwork auth link")).toBeGreaterThan(log.indexOf("gustwork url https://agents.example.com"));
    expect(moved.out).toContain("The address changed. Links, emails and single sign-on use https://agents.example.com from now on.");
    expect(moved.out).not.toContain("Admin → Security");
    // Once is enough.
    expect(gustwork("install", "--yes").code).toBe(0);
    expect(calls().split("gustwork url ")).toHaveLength(2);
  });

  it("finishes saving a changed domain after a run that stopped before it could", () => {
    expect(gustwork(...INSTALL).code).toBe(0);
    const moved = run(SCRIPT, ["install", "--domain", "agents.example.com", "--yes"], { SAVE_ADDRESS: "fail" });
    // A worker from before this command: the owner still learns what to do.
    expect(moved.code).toBe(0);
    expect(moved.out).toContain("The address changed. Also save it in the app under Admin → Security");
    const again = gustwork("install", "--yes");
    expect(again.code).toBe(0);
    expect(again.out).toContain("use https://agents.example.com from now on");
  });

  it("keeps secrets from an .env written by hand", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".env"), 'GUSTWORK_SECRET_KEY="kept-by-hand"\nPOSTGRES_PASSWORD=mine\n');
    expect(gustwork(...INSTALL).code).toBe(0);
    const file = readFileSync(join(dir, ".env"), "utf8");
    expect(file).toContain('GUSTWORK_SECRET_KEY="kept-by-hand"\n');
    expect(file).toContain("POSTGRES_PASSWORD=mine\n");
  });

  it("serves localhost over plain HTTP, on this machine only", () => {
    const r = gustwork("install", "--domain", "localhost", "--yes");
    expect(r.code).toBe(0);
    expect(env()).toMatchObject({
      GUSTWORK_URL: "http://localhost",
      GUSTWORK_ATTACH_URL: "ws://localhost/_attach",
      GUSTWORK_BIND: "127.0.0.1",
      GUSTWORK_OWNER_EMAIL: "owner@gustwork.localhost",
    });
    const caddy = readFileSync(join(dir, "caddy/Caddyfile"), "utf8");
    expect(caddy).toContain("http://localhost {");
    expect(caddy).not.toContain("email");
    expect(caddy).not.toContain("Strict-Transport-Security");
  });

  it("downloads the release's files when it runs outside a checkout, pinned with --version", () => {
    const copy = join(tmp, "install.sh");
    writeFileSync(copy, readFileSync(SCRIPT));
    const r = run(copy, [...INSTALL, "--version", "v0.3.0"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(env().GUSTWORK_VERSION).toBe("0.3.0");
    const base = "https://github.com/maxbenschop/gustwork/releases/download/v0.3.0";
    expect(readFileSync(join(dir, "docker-compose.yml"), "utf8")).toBe(`# from ${base}/docker-compose.yml\n`);
    expect(readFileSync(join(dir, "compose.server.yml"), "utf8")).toBe(`# from ${base}/compose.server.yml\n`);
    expect(readFileSync(join(dir, "gustwork"), "utf8")).toBe(`# from ${base}/install.sh\n`);
    expect(statSync(join(dir, "gustwork")).mode & 0o111).not.toBe(0);
  });

  it("stays on the installed release when run again: nothing is downloaded, the newest release least of all", () => {
    const copy = join(tmp, "install.sh");
    writeFileSync(copy, readFileSync(SCRIPT));
    expect(run(copy, INSTALL).code).toBe(0);
    const latest = "https://github.com/maxbenschop/gustwork/releases/latest/download";
    expect(calls()).toContain(`${latest}/docker-compose.yml`);
    expect(env()).not.toHaveProperty("GUSTWORK_VERSION");
    // What a newer release would replace.
    for (const f of ["docker-compose.yml", "compose.server.yml"]) writeFileSync(join(dir, f), `# installed ${f}\n`);
    writeFileSync(join(dir, "gustwork"), readFileSync(SCRIPT), { mode: 0o755 });
    writeFileSync(join(tmp, "calls.log"), "");

    // As the docs say: edit .env, then `gustwork install` to apply it.
    const again = run(join(dir, "gustwork"), ["install", "--yes"]);
    expect(again.err).toBe("");
    expect(again.code).toBe(0);
    expect(again.out).toContain("Keeping the release that is installed");
    expect(calls()).not.toContain("/releases/");
    expect(calls()).not.toContain("pg_dump");
    expect(calls()).toContain("up -d --wait");
    for (const f of ["docker-compose.yml", "compose.server.yml"]) expect(readFileSync(join(dir, f), "utf8")).toBe(`# installed ${f}\n`);
    expect(readFileSync(join(dir, "gustwork"), "utf8")).toBe(readFileSync(SCRIPT, "utf8"));

    // Naming a release moves to it, after the same backup `gustwork upgrade` takes.
    writeFileSync(join(tmp, "calls.log"), "");
    expect(run(join(dir, "gustwork"), ["install", "--yes", "--version", "0.4.0"]).code).toBe(0);
    const log = calls();
    expect(log).toContain("/releases/download/v0.4.0/docker-compose.yml");
    expect(log.indexOf("pg_dump")).toBeGreaterThan(-1);
    expect(log.indexOf("pg_dump")).toBeLessThan(log.indexOf("/releases/download/v0.4.0/"));
  });

  it("says that a new --email does not change the owner of an install that is set up, and why no sign-in link came", () => {
    expect(gustwork(...INSTALL).code).toBe(0);
    const r = gustwork("install", "--email", "nobody@example.com", "--yes");
    expect(r.code).toBe(0);
    expect(env().GUSTWORK_OWNER_EMAIL).toBe("nobody@example.com");
    expect(r.out).not.toContain("Updated the address and owner");
    expect(r.out).toContain("GUSTWORK_OWNER_EMAIL only names the owner before first-run");
    expect(r.out).toContain("Admin → People");
    expect(r.err).toContain("Could not make a sign-in link for nobody@example.com:");
    expect(r.err).toContain("No member with the email nobody@example.com.");
    expect(r.out).toContain("Sign in at https://gustwork.example.com/sign-in");
    expect(existsSync(join(dir, ".auth-link.err"))).toBe(false);
  });

  // The documented one-liner: the script arrives on stdin and the questions are asked on the terminal.
  it.skipIf(spawnSync("python3", ["--version"]).status !== 0)("piped into sh on a terminal, asks there, exits by itself and never runs what is typed next", () => {
    const marker = join(tmp, "typed-line-ran");
    const r = spawnSync("python3", [resolve(import.meta.dirname, "pty-run.py"), `cat '${SCRIPT}' | sh -s -- install --domain gustwork.example.com`, "Your email", `ana@example.com\necho ran > '${marker}'\n`], {
      encoding: "utf8",
      env: { ...runEnv(), GUSTWORK_REPO: "example/none" },
    });
    // 124 is the helper's timeout: the shell was still waiting on the terminal for more commands.
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain("Your email (the owner account, and certificate notices): ");
    expect(r.stdout).toContain("Gustwork is running at https://gustwork.example.com");
    expect(env().GUSTWORK_OWNER_EMAIL).toBe("ana@example.com");
    expect(existsSync(marker)).toBe(false);
  });

  it("builds the images from the checkout with --build", () => {
    const r = gustwork(...INSTALL, "--build");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const root = resolve(import.meta.dirname, "../..");
    expect(env().GUSTWORK_SOURCE).toBe(realpathSync(root));
    expect(readFileSync(join(dir, "compose.local.yml"), "utf8")).toContain("image: gustwork-worker:local");
    const log = calls();
    for (const image of ["gustwork-web:local", "gustwork-worker:local", "gustwork-sandbox:local"]) expect(log).toContain(`docker build -q --label gustwork.build=checkout -t ${image}`);
    expect(log).toContain(`-f ${dir}/compose.local.yml pull --quiet postgres caddy`);

    // Naming a release goes back to published images.
    expect(gustwork("upgrade", "0.3.0").code).toBe(0);
    expect(env()).not.toHaveProperty("GUSTWORK_SOURCE");
    expect(existsSync(join(dir, "compose.local.yml"))).toBe(false);
  });

  it("stops on a server below the minimum size, unless forced", () => {
    const small = { CPUS: "1", MEM_MB: "2048" };
    const r = run(SCRIPT, INSTALL, small);
    expect(r.code).toBe(1);
    expect(r.out).toContain("too small (minimum 2 vCPU)");
    expect(r.err).toContain("This server is too small for Gustwork");
    expect(existsSync(join(dir, ".env"))).toBe(false);
    expect(calls()).not.toContain("up -d");

    expect(run(SCRIPT, [...INSTALL, "--force"], small).code).toBe(0);
    expect(env().GUSTWORK_WORKER_CONCURRENCY).toBe("1");
  });

  // The kernel keeps some memory, so a server never reports the size it is sold as (gustwork#21).
  it.each([
    ["4 GB", "3900", "1"],
    ["8 GB", "7941", "2"],
    ["16 GB", "15990", "4"],
  ])("sizes a %s server that reports %s MB for %s agents at a time", (_, mb, runs) => {
    const r = run(SCRIPT, INSTALL, { CPUS: "8", MEM_MB: mb });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Agents   ${runs} at a time`);
    expect(env().GUSTWORK_WORKER_CONCURRENCY).toBe(runs);
  });

  it("refuses a Docker Compose too old for the server layer", () => {
    const r = run(SCRIPT, INSTALL, { COMPOSE_VERSION: "v2.20.3" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("Docker Compose 2.20.3 is too old");
    expect(existsSync(join(dir, ".env"))).toBe(false);
  });

  it.each([
    [["--domain", "203.0.113.7", "--email", "a@b.co"], "not a domain name"],
    [["--domain", "gustwork.example.com", "--email", "nobody"], "email address is needed"],
    [["--domain", "gustwork.example.com", "--email", "ana@localhost"], "email address is needed"],
    [["--email", "a@b.co"], "A domain is needed"],
    [["--domain", "gustwork.example.com", "--email", "a@b.co", "--build", "--version", "1.0.0"], "can't be combined"],
  ])("refuses %j", (args, message) => {
    const r = gustwork("install", ...args, "--yes");
    expect(r.code).toBe(1);
    expect(r.err).toContain(message);
    expect(existsSync(join(dir, ".env"))).toBe(false);
  });

  // Behind NAT, or with a name that only other machines resolve to it, a server can't open its own
  // address: that is no reason to stop before the backups and the sign-in link (gustwork#420).
  it("finishes when only this server can't open the address, and says so", () => {
    const r = run(SCRIPT, INSTALL, { OPENS: "here" });
    expect(r.code).toBe(0);
    expect(calls()).toContain("curl -fsS --noproxy * --max-time 10 --resolve gustwork.example.com:443:127.0.0.1 -o /dev/null https://gustwork.example.com/api/health");
    expect(r.err).toContain("Gustwork answers, but this server can't open https://gustwork.example.com by its own name");
    expect(r.err).not.toContain("Error");
    expect(r.out).toContain("Gustwork is running at https://gustwork.example.com");
    expect(r.out).toContain("/auth/email?token=tok123");
    expect(readdirSync(join(dir, "backups"))).toHaveLength(1);
    // A server with one address for everybody is asked nothing twice.
    expect(calls().split("/api/health")).toHaveLength(3);
  });

  it("says what to check when the address never answers, and still leaves a sign-in link and backups", () => {
    const r = run(SCRIPT, INSTALL, { OPENS: "no", GUSTWORK_URL_ATTEMPTS: "3" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("https://gustwork.example.com does not answer yet");
    expect(r.err).toContain("gustwork.example.com must point at this server");
    expect(r.err).toContain("gustwork compose restart caddy");
    expect(r.out).not.toContain("Gustwork is running at");
    expect(r.out).toContain("/auth/email?token=tok123");
    expect(r.out).toContain("Nightly at 03:15 from cron");
    expect(r.out).toContain("ok    Database  Connected.");
    expect(readdirSync(join(dir, "backups"))).toHaveLength(1);
  });

  it("shows the log of what didn't start", () => {
    const r = run(SCRIPT, INSTALL, { UP: "fail" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("The last log lines of web:\nthe log of web");
    for (const fine of ["postgres", "caddy", "migrate", "worker"]) expect(r.err).not.toContain(`the log of ${fine}`);
    expect(r.err).toContain("Gustwork did not start.");
    expect(r.err).not.toContain("To go back");
  });

  it("adds a setting on a line of its own when .env was edited by hand and lacks its last newline, and keeps a link to it", () => {
    mkdirSync(dir, { recursive: true });
    const kept = join(tmp, "kept.env");
    writeFileSync(kept, "GUSTWORK_SECRET_KEY=kept-by-hand\nPOSTGRES_PASSWORD=mine", { mode: 0o640 });
    symlinkSync(kept, join(dir, ".env"));
    expect(gustwork(...INSTALL).code).toBe(0);
    expect(env()).toMatchObject({ GUSTWORK_SECRET_KEY: "kept-by-hand", POSTGRES_PASSWORD: "mine", GUSTWORK_DOMAIN: "gustwork.example.com" });
    expect(gustwork("install", "--domain", "agents.example.com", "--yes").code).toBe(0);
    expect(env()).toMatchObject({ GUSTWORK_SECRET_KEY: "kept-by-hand", POSTGRES_PASSWORD: "mine", GUSTWORK_DOMAIN: "agents.example.com" });
    expect(readlinkSync(join(dir, ".env"))).toBe(kept);
    expect(statSync(kept).mode & 0o777).toBe(0o600);
  });
});

describe("the gustwork command after install", () => {
  it("needs an install", () => {
    const r = gustwork("doctor");
    expect(r.code).toBe(1);
    expect(r.err).toContain("Run `gustwork install` first");
  });

  it("finds its install through the link on the PATH", () => {
    gustwork(...INSTALL);
    writeFileSync(join(tmp, "calls.log"), "");
    const r = spawnSync("gustwork", ["doctor"], {
      encoding: "utf8",
      env: { PATH: `${join(tmp, "bin")}:${pathWith("/usr/bin:/bin:/usr/sbin:/sbin")}`, HOME: join(tmp, "elsewhere"), CALLS: join(tmp, "calls.log") },
    });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(calls()).toContain(`--project-directory ${realpathSync(dir)} `);
  });

  it("doctor runs the checks in the worker, and other commands pass through to it", () => {
    gustwork(...INSTALL);
    writeFileSync(join(tmp, "calls.log"), "");
    expect(gustwork("doctor").code).toBe(0);
    expect(calls()).toContain("exec -T worker gustwork doctor");
    expect(gustwork("auth", "link", "ana@example.com").out).toContain("/auth/email?token=tok123");
    expect(gustwork("compose", "logs", "worker").code).toBe(0);
    expect(calls()).toContain("compose.server.yml logs worker");
  });

  it("upgrade backs up the database, pulls the named version and restarts without touching secrets", () => {
    gustwork(...INSTALL);
    const before = env();
    writeFileSync(join(tmp, "calls.log"), "");
    const r = gustwork("upgrade", "v0.2.0");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(env()).toEqual({ ...before, GUSTWORK_VERSION: "0.2.0" });
    const log = calls();
    const order = ["pg_dump -U gustwork gustwork", "pull --quiet", "up -d --wait", "gustwork doctor"].map((s) => log.indexOf(s));
    expect(order.every((n) => n >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);

    // Without a version: back to whatever the newest release pins.
    expect(gustwork("upgrade").code).toBe(0);
    expect(env()).toEqual(before);
  });

  it.each(["died", "cut-off"])("upgrade stops before changing anything when the database dump %s halfway", (how) => {
    gustwork(...INSTALL);
    const before = env();
    const installed = readdirSync(join(dir, "backups"));
    expect(installed).toHaveLength(1);
    writeFileSync(join(tmp, "calls.log"), "");
    const r = run(SCRIPT, ["upgrade", "0.2.0"], { PG_DUMP: how });
    expect(r.code).toBe(1);
    expect(r.err).toContain("The database backup failed or is incomplete, so nothing was changed.");
    expect(env()).toEqual(before);
    expect(calls()).not.toContain("pull");
    expect(calls()).not.toContain("up -d");
    // No truncated file left to be mistaken for a backup: only the one install took.
    expect(readdirSync(join(dir, "backups"))).toEqual(installed);
  });
});

describe("backups", () => {
  const backups = () => readdirSync(join(dir, "backups")).filter((f) => f.endsWith(".sql.gz"));
  const crontab = () => (existsSync(join(tmp, "crontab")) ? readFileSync(join(tmp, "crontab"), "utf8") : "");

  it("install takes the first backup and schedules a nightly one from cron, once, next to the entries already there", () => {
    writeFileSync(join(tmp, "crontab"), "0 1 * * * /usr/local/bin/something-else\n");
    const r = gustwork(...INSTALL);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(backups()).toHaveLength(1);
    expect(statSync(join(dir, "backups", backups()[0]!)).mode & 0o077).toBe(0);
    expect(r.out).toContain("Nightly at 03:15 from cron");
    expect(r.out).toContain("ok    Backups   The newest database backup is 0 hours old");
    expect(r.out).toContain("no backup contains it");

    expect(gustwork("install", "--yes").code).toBe(0);
    const lines = crontab().trim().split("\n");
    expect(lines).toEqual(["0 1 * * * /usr/local/bin/something-else", `15 3 * * * PATH='${runEnv().PATH}' GUSTWORK_DIR='${dir}' '${dir}/gustwork' backup >>'${dir}/backups/backup.log' 2>&1 # gustwork-backup`]);
    // Running again takes no second backup: one is there.
    expect(backups()).toHaveLength(1);
  });

  it("uses a systemd timer where systemd runs", () => {
    mkdirSync(join(tmp, "systemd"));
    const r = run(SCRIPT, INSTALL, { GUSTWORK_SCHEDULER: "systemd" });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("systemd timer gustwork-backup.timer (`systemctl list-timers gustwork-backup.timer`)");
    const service = readFileSync(join(tmp, "systemd/gustwork-backup.service"), "utf8");
    expect(service).toContain(`Environment=GUSTWORK_DIR=${dir}`);
    expect(service).toContain(`ExecStart=${dir}/gustwork backup`);
    expect(service).toContain(`Environment=HOME=${tmp}`);
    const timer = readFileSync(join(tmp, "systemd/gustwork-backup.timer"), "utf8");
    expect(timer).toContain("OnCalendar=*-*-* 03:15:00");
    expect(timer).toContain("Persistent=true");
    expect(calls()).toContain("systemctl enable --now gustwork-backup.timer");
    expect(crontab()).toBe("");

    // Opting out removes it, and stays out when install runs again.
    const off = run(SCRIPT, ["install", "--no-backup-schedule", "--yes"], { GUSTWORK_SCHEDULER: "systemd" });
    expect(off.code).toBe(0);
    expect(off.out).toContain("Nightly backups are off");
    expect(env().GUSTWORK_BACKUP_SCHEDULE).toBe("off");
    expect(existsSync(join(tmp, "systemd/gustwork-backup.timer"))).toBe(false);
    expect(calls()).toContain("systemctl disable --now gustwork-backup.timer");
    expect(run(SCRIPT, ["install", "--yes"], { GUSTWORK_SCHEDULER: "systemd" }).code).toBe(0);
    expect(existsSync(join(tmp, "systemd/gustwork-backup.timer"))).toBe(false);

    expect(run(SCRIPT, ["install", "--backup-schedule", "--yes"], { GUSTWORK_SCHEDULER: "systemd" }).code).toBe(0);
    expect(env()).not.toHaveProperty("GUSTWORK_BACKUP_SCHEDULE");
    expect(existsSync(join(tmp, "systemd/gustwork-backup.timer"))).toBe(true);
  });

  it("gustwork backup writes a complete compressed dump on the server, not in the worker", () => {
    gustwork(...INSTALL);
    writeFileSync(join(tmp, "calls.log"), "");
    for (const f of backups()) rmSync(join(dir, "backups", f));
    const r = gustwork("backup");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(backups()).toHaveLength(1);
    expect(r.out).toContain(`Backed up the database to ${dir}/backups/${backups()[0]}`);
    const dump = spawnSync("gzip", ["-dc", join(dir, "backups", backups()[0]!)], { encoding: "utf8" }).stdout;
    expect(dump).toContain("PostgreSQL database dump complete");
    expect(calls()).toContain("exec -T postgres pg_dump -U gustwork gustwork");
    expect(calls()).not.toContain("worker gustwork backup");
  });

  it.each(["died", "cut-off"])("gustwork backup exits non-zero and keeps nothing when the dump %s halfway", (how) => {
    gustwork(...INSTALL);
    const before = backups();
    const r = run(SCRIPT, ["backup"], { PG_DUMP: how });
    expect(r.code).toBe(1);
    expect(r.err).toContain("The database backup failed or is incomplete");
    expect(backups()).toEqual(before);
  });

  it("keeps two weeks, and never fewer than the ten newest", () => {
    gustwork(...INSTALL);
    const old = (name: string, days: number) => {
      const f = join(dir, "backups", `gustwork-${name}.sql.gz`);
      writeFileSync(f, "");
      const t = Date.now() / 1000 - days * 24 * 3600;
      utimesSync(f, t, t);
      return `gustwork-${name}.sql.gz`;
    };
    const young = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((d) => old(`young-${d}`, d));
    const stale = [27, 28, 29, 30].map((d) => old(`stale-${d}`, d));
    expect(gustwork("backup").code).toBe(0);
    for (const f of young) expect(backups()).toContain(f);
    for (const f of stale) expect(backups()).not.toContain(f);

    // A server that missed weeks of backups still has the ten newest.
    for (const f of young) rmSync(join(dir, "backups", f));
    for (let d = 30; d < 42; d++) old(`ancient-${d}`, d);
    expect(gustwork("backup").code).toBe(0);
    expect(backups()).toHaveLength(10);
  });

  it("--to copies every backup off the server from then on, and is saved only once it works", () => {
    gustwork(...INSTALL);
    const nas = join(tmp, "nas/gustwork");
    const r = gustwork("backup", "--to", nas);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(env().GUSTWORK_BACKUP_TO).toBe(nas);
    expect(readdirSync(nas)).toHaveLength(1);

    // The nightly run, with nothing named: the saved target.
    expect(gustwork("backup").code).toBe(0);
    expect(readdirSync(nas).length).toBeGreaterThanOrEqual(1);
    expect(calls()).not.toContain("rclone");

    // An rclone remote without rclone: refused before the dump, and not saved.
    const before = backups();
    const missing = run(SCRIPT, ["backup", "--to", "offsite:gustwork"], { PATH: pathWith("/usr/bin:/bin:/usr/sbin:/sbin") });
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("needs rclone");
    expect(backups()).toEqual(before);
    expect(env().GUSTWORK_BACKUP_TO).toBe(nas);

    writeFileSync(join(tmp, "stubs/rclone"), `#!/bin/sh\necho "rclone $*" >> "$CALLS"\n`, { mode: 0o755 });
    expect(gustwork("backup", "--to", "offsite:gustwork").code).toBe(0);
    expect(calls()).toMatch(/rclone copy \S+\/backups\/gustwork-\S+\.sql\.gz offsite:gustwork/);
    expect(env().GUSTWORK_BACKUP_TO).toBe("offsite:gustwork");

    writeFileSync(join(tmp, "stubs/rclone"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    const failed = gustwork("backup");
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("but copying it to offsite:gustwork failed");

    expect(gustwork("backup", "--to", "off").code).toBe(0);
    expect(env()).not.toHaveProperty("GUSTWORK_BACKUP_TO");
    expect(gustwork("backup", "--to", "nonsense").err).toContain("--to needs a directory");
  });

  it("doctor reports the newest backup's age: ok, a warning after 36 hours, a failure when there is none", () => {
    gustwork(...INSTALL);
    const [file] = backups();
    const path = join(dir, "backups", file!);
    const hoursAgo = (h: number) => utimesSync(path, Date.now() / 1000 - h * 3600, Date.now() / 1000 - h * 3600);

    hoursAgo(30);
    let r = gustwork("doctor");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`ok    Backups   The newest database backup is 30 hours old: ${path}`);

    hoursAgo(40);
    r = gustwork("doctor");
    expect(r.code).toBe(0);
    expect(r.out).toContain("WARN  Backups   The newest database backup is 40 hours old");

    hoursAgo(24 * 5 + 1);
    expect(gustwork("doctor").out).toContain("is 5 days old");

    rmSync(path);
    r = gustwork("doctor");
    expect(r.code).toBe(1);
    expect(r.out).toContain(`FAIL  Backups   No database backup in ${dir}/backups.`);
    expect(r.out).toContain("Fix: run `gustwork backup`");
    // The worker's checks still run.
    expect(r.out).toContain("ok    Database  Connected.");
  });

  it("upgrade schedules the nightly backup on a server installed before it existed", () => {
    gustwork(...INSTALL);
    writeFileSync(join(tmp, "crontab"), "0 1 * * * /usr/local/bin/something-else\n");
    const unscheduled = gustwork("doctor");
    expect(unscheduled.out).toContain("Nothing runs it nightly: `gustwork install` schedules it.");

    const r = gustwork("upgrade");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("Nightly at 03:15 from cron");
    expect(crontab()).toContain("0 1 * * * /usr/local/bin/something-else");
    expect(crontab()).toContain("backup >>");
    expect(r.out).not.toContain("Nothing runs it nightly");

    // An opt-out survives the upgrade.
    expect(gustwork("install", "--no-backup-schedule", "--yes").code).toBe(0);
    expect(gustwork("upgrade").code).toBe(0);
    expect(crontab()).not.toContain("gustwork-backup");
  });

  it("doctor names the missing schedule instead of a unit that isn't there", () => {
    gustwork(...INSTALL);
    writeFileSync(join(tmp, "crontab"), "");
    const [file] = backups();
    const t = Date.now() / 1000 - 40 * 3600;
    utimesSync(join(dir, "backups", file!), t, t);
    const r = gustwork("doctor");
    expect(r.out).toContain("Nothing runs it nightly. Fix: run `gustwork install` to schedule it");
    expect(r.out).not.toContain("systemctl status");
  });

  it("a saved target that stopped working still gets the local backup, fails the run, and shows in doctor", () => {
    gustwork(...INSTALL);
    writeFileSync(join(tmp, "stubs/aws"), `#!/bin/sh\necho "aws $*" >> "$CALLS"\n`, { mode: 0o755 });
    expect(gustwork("backup", "--to", "s3://bucket/gustwork").code).toBe(0);
    expect(calls()).toMatch(/aws s3 cp --only-show-errors \S+\.sql\.gz s3:\/\/bucket\/gustwork\/gustwork-/);
    expect(gustwork("doctor").out).not.toContain("Off-site");

    // The nightly run without aws on its PATH.
    rmSync(join(tmp, "stubs/aws"));
    for (const f of backups()) rmSync(join(dir, "backups", f));
    const r = run(SCRIPT, ["backup"], { PATH: pathWith("/usr/bin:/bin:/usr/sbin:/sbin") });
    expect(r.code).toBe(1);
    expect(r.err).toContain("needs the aws CLI");
    expect(r.err).toContain("but it was not copied to s3://bucket/gustwork");
    expect(backups()).toHaveLength(1);

    const marker = join(dir, "backups/.offsite-ok");
    const t = Date.now() / 1000 - 3 * 24 * 3600;
    utimesSync(marker, t, t);
    const doctor = gustwork("doctor");
    expect(doctor.code).toBe(0);
    expect(doctor.out).toContain("ok    Backups");
    expect(doctor.out).toContain("WARN  Off-site  The last copy to s3://bucket/gustwork was 3 days ago.");
    rmSync(marker);
    expect(gustwork("doctor").out).toContain("WARN  Off-site  No backup has been copied to s3://bucket/gustwork yet.");
  });

  it("clears partial dumps an interrupted run left behind, once they are a day old", () => {
    gustwork(...INSTALL);
    const stale = join(dir, "backups/gustwork-20260101-031500.sql.gz.partial");
    const fresh = join(dir, "backups/gustwork-20991231-031500.sql.gz.partial");
    writeFileSync(stale, "");
    writeFileSync(`${stale}.status`, "");
    writeFileSync(fresh, "");
    const t = Date.now() / 1000 - 2 * 24 * 3600;
    utimesSync(stale, t, t);
    utimesSync(`${stale}.status`, t, t);
    expect(gustwork("backup").code).toBe(0);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(`${stale}.status`)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });
});

describe("without internet access, from an offline bundle", () => {
  const IMAGES = ["ghcr.io/maxbenschop/gustwork-web:1.4.2", "ghcr.io/maxbenschop/gustwork-worker:1.4.2", "ghcr.io/maxbenschop/gustwork-sandbox:1.4.2", "postgres:17", "caddy:2"];
  /** An unpacked bundle as scripts/offline-bundle.sh lays it out: the installer is its `gustwork`. */
  function bundle() {
    const b = join(tmp, "gustwork-offline-1.4.2-linux-amd64");
    mkdirSync(b);
    writeFileSync(join(b, "gustwork"), repoFile("deploy/install.sh"));
    writeFileSync(join(b, "docker-compose.yml"), "# the bundle's compose file\n");
    writeFileSync(join(b, "compose.server.yml"), "# the bundle's server layer\n");
    writeFileSync(join(b, "images.txt"), `${IMAGES.join("\n")}\n`);
    writeFileSync(join(b, "images.tar"), "");
    writeFileSync(join(b, "VERSION"), "1.4.2\n");
    return b;
  }
  const INTERNAL = ["install", "--domain", "gustwork.corp.internal", "--email", "ana@example.com", "--yes"];

  it("installs the bundle's release from the bundle: nothing is downloaded or pulled", () => {
    const b = bundle();
    const r = run(join(b, "gustwork"), [...INTERNAL, "--tls", "internal"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);

    expect(readFileSync(join(dir, "docker-compose.yml"), "utf8")).toBe("# the bundle's compose file\n");
    expect(readFileSync(join(dir, "compose.server.yml"), "utf8")).toBe("# the bundle's server layer\n");
    expect(readFileSync(join(dir, "gustwork"), "utf8")).toBe(repoFile("deploy/install.sh"));
    expect(env()).toMatchObject({ GUSTWORK_VERSION: "1.4.2", GUSTWORK_TLS: "internal", GUSTWORK_URL: "https://gustwork.corp.internal" });
    expect(env()).not.toHaveProperty("GUSTWORK_REGISTRY");

    const log = calls();
    expect(log).toContain(`docker load -i ${realpathSync(b)}/images.tar`);
    expect(log).not.toContain("pull");
    expect(log).not.toContain("github.com");
    expect(log).not.toContain("get.docker.com");
    expect(log.indexOf("docker load")).toBeLessThan(log.indexOf("up -d --wait"));
    // Caddy signs with its own authority and asks nobody on the internet; this machine may not trust it yet.
    const caddy = readFileSync(join(dir, "caddy/Caddyfile"), "utf8");
    expect(caddy).toMatch(/gustwork\.corp\.internal \{\s+tls internal/);
    expect(caddy).not.toContain("email");
    // A browser without Caddy's root could no longer click past the warning.
    expect(caddy).not.toContain("Strict-Transport-Security");
    expect(log).toContain("curl -fsS -k --connect-timeout 5 --max-time 10 -o /dev/null https://gustwork.corp.internal/api/health");
  });

  it("serves HTTPS with a certificate from your own authority, and keeps it when run again", () => {
    const b = bundle();
    writeFileSync(join(tmp, "cert.pem"), "CERT\n");
    writeFileSync(join(tmp, "key.pem"), "KEY\n");
    expect(run(join(b, "gustwork"), [...INTERNAL, "--tls-cert", join(tmp, "cert.pem"), "--tls-key", join(tmp, "key.pem")]).code).toBe(0);
    expect(readFileSync(join(dir, "caddy/Caddyfile"), "utf8")).toContain("tls /etc/caddy/certs/cert.pem /etc/caddy/certs/key.pem\n\theader Strict-Transport-Security max-age=31536000\n");
    expect(readFileSync(join(dir, "caddy/certs/cert.pem"), "utf8")).toBe("CERT\n");
    expect(readFileSync(join(dir, "caddy/certs/key.pem"), "utf8")).toBe("KEY\n");
    expect(env().GUSTWORK_TLS).toBe("files");

    expect(gustwork("install", "--yes").code).toBe(0);
    expect(readFileSync(join(dir, "caddy/Caddyfile"), "utf8")).toContain("tls /etc/caddy/certs/cert.pem");

    const half = run(join(b, "gustwork"), [...INTERNAL, "--tls-cert", join(tmp, "cert.pem")]);
    expect(half.code).toBe(1);
    expect(half.err).toContain("--tls-cert and --tls-key must both name a file");
  });

  it("reconfigures through the installed command with no way out: the images are already here, so nothing is pulled or loaded", () => {
    const b = bundle();
    expect(run(join(b, "gustwork"), [...INTERNAL, "--tls", "internal"]).code).toBe(0);
    writeFileSync(join(tmp, "calls.log"), "");

    // The installed copy has no bundle next to it, and ghcr.io can't be reached from here.
    const offline = { PULL: "fail", COMPOSE_IMAGES: IMAGES.join(" ") };
    const r = run(join(dir, "gustwork"), ["install", "--domain", "new.corp.internal", "--yes"], offline);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("nothing to pull");
    expect(env()).toMatchObject({ GUSTWORK_URL: "https://new.corp.internal", GUSTWORK_VERSION: "1.4.2", GUSTWORK_TLS: "internal" });
    expect(readFileSync(join(dir, "caddy/Caddyfile"), "utf8")).toContain("new.corp.internal {");
    const log = calls();
    expect(log).not.toContain(" pull ");
    expect(log).not.toContain("docker load");
    expect(log).not.toContain("github.com");
    expect(log).toContain("up -d --wait");
  });

  it("stops before anything is written when an image is gone and can't be pulled, and names the bundle", () => {
    const b = bundle();
    expect(run(join(b, "gustwork"), [...INTERNAL, "--tls", "internal"]).code).toBe(0);
    const before = { env: readFileSync(join(dir, ".env"), "utf8"), caddy: readFileSync(join(dir, "caddy/Caddyfile"), "utf8") };
    writeFileSync(join(tmp, "calls.log"), "");

    // For example after `docker image prune -a`, which removes the sandbox image when no run is on.
    const offline = { PULL: "fail", COMPOSE_IMAGES: IMAGES.join(" "), IMAGES_MISSING: IMAGES[2]! };
    const r = run(join(dir, "gustwork"), ["install", "--domain", "new.corp.internal", "--yes"], offline);
    expect(r.code).toBe(1);
    expect(r.err).toContain("offline bundle");
    expect(r.err).toContain("Nothing was changed.");
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe(before.env);
    expect(readFileSync(join(dir, "caddy/Caddyfile"), "utf8")).toBe(before.caddy);
    expect(calls()).not.toContain("up -d --wait");

    // The bundle's own `gustwork` loads them again and applies the change.
    const fromBundle = run(join(b, "gustwork"), ["install", "--domain", "new.corp.internal", "--yes"], offline);
    expect(fromBundle.err).toBe("");
    expect(fromBundle.code).toBe(0);
    expect(calls()).toContain(`docker load -i ${realpathSync(b)}/images.tar`);
    expect(env().GUSTWORK_URL).toBe("https://new.corp.internal");
  });

  it("images push loads the bundle, retags every image for your registry and pushes it", () => {
    const b = bundle();
    const r = run(join(b, "gustwork"), ["images", "push", "--registry", "registry.internal/gustwork/"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const log = calls();
    expect(log).toContain(`docker load -i ${realpathSync(b)}/images.tar`);
    for (const image of IMAGES) {
      const target = `registry.internal/gustwork/${image.split("/").at(-1)}`;
      expect(log).toContain(`docker tag ${image} ${target}`);
      expect(log).toContain(`docker push --quiet ${target}`);
    }
    expect(r.out).toContain("./gustwork install --registry registry.internal/gustwork");
    expect(r.out).toContain("GUSTWORK_REGISTRY=registry.internal/gustwork\n");
    expect(r.out).toContain("GUSTWORK_POSTGRES_IMAGE=registry.internal/gustwork/postgres:17");

    expect(run(join(b, "gustwork"), ["images", "list"]).out).toBe(`${IMAGES.join("\n")}\n`);
    const none = run(join(b, "gustwork"), ["images", "push"]);
    expect(none.code).toBe(1);
    expect(none.err).toContain("push needs --registry");
  });

  it("install --registry runs every image from your registry instead of loading the archive", () => {
    const b = bundle();
    expect(run(join(b, "gustwork"), [...INTERNAL, "--tls", "internal", "--registry", "registry.internal/gustwork"]).code).toBe(0);
    expect(env()).toMatchObject({
      GUSTWORK_REGISTRY: "registry.internal/gustwork",
      GUSTWORK_POSTGRES_IMAGE: "registry.internal/gustwork/postgres:17",
      GUSTWORK_CADDY_IMAGE: "registry.internal/gustwork/caddy:2",
      GUSTWORK_VERSION: "1.4.2",
    });
    const log = calls();
    expect(log).toContain("pull --quiet");
    expect(log).not.toContain("docker load");
    expect(log).not.toContain("github.com");
  });

  it("upgrade from a newer bundle moves to that bundle's release", () => {
    const b = bundle();
    expect(run(join(b, "gustwork"), [...INTERNAL, "--tls", "internal"]).code).toBe(0);
    writeFileSync(join(b, "VERSION"), "1.5.0\n");
    writeFileSync(join(b, "docker-compose.yml"), "# 1.5.0\n");
    const r = run(join(b, "gustwork"), ["upgrade"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(env().GUSTWORK_VERSION).toBe("1.5.0");
    expect(readFileSync(join(dir, "docker-compose.yml"), "utf8")).toBe("# 1.5.0\n");
    expect(calls()).not.toContain("github.com");
  });

  it("the compose files take every image from GUSTWORK_REGISTRY and friends", () => {
    const compose = repoFile("docker-compose.yml");
    const images = [...compose.matchAll(/^\s+image: (.+)$/gm)].map((m) => m[1]!);
    expect(images.length).toBeGreaterThan(0);
    for (const image of images) expect(image).toMatch(/^\$\{GUSTWORK_(REGISTRY:-ghcr\.io\/maxbenschop\}\/gustwork-|POSTGRES_IMAGE:-postgres:17\})/);
    expect(repoFile("deploy/compose.server.yml")).toContain("image: ${GUSTWORK_CADDY_IMAGE:-caddy:2}");
  });

  it("the hand-run compose file publishes on 127.0.0.1 only and has no database password of its own", () => {
    const compose = repoFile("docker-compose.yml");
    const published = [...compose.matchAll(/^\s+ports: \[(.+)\]$/gm)].flatMap((m) => m[1]!.split(",").map((p) => p.trim().replace(/"/g, "")));
    expect(published).toHaveLength(4);
    for (const port of published) expect(port).toMatch(/^(127\.0\.0\.1|\$\{GUSTWORK_BIND:-127\.0\.0\.1\}):/);
    // Postgres does not follow GUSTWORK_BIND: opening the web app up must not open the database.
    expect(published.find((p) => p.endsWith(":5432"))).toMatch(/^127\.0\.0\.1:/);
    expect(compose).not.toContain("gustwork:gustwork@");
    expect(compose.match(/\$\{POSTGRES_PASSWORD:\?set POSTGRES_PASSWORD in \.env\}/g)).toHaveLength(2);
    expect(compose).not.toMatch(/POSTGRES_PASSWORD:-/);
    // The checkout's development password stays out of a release: the workflow and the bundle blank it.
    expect(repoFile(".env.example")).toMatch(/^POSTGRES_PASSWORD=gustwork$/m);
    for (const f of [".github/workflows/release.yml", "scripts/offline-bundle.sh"]) expect(repoFile(f)).toContain("sed 's/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=/'");
    // Every copy of the hand-run steps says to set it, the release notes' copy included.
    expect(repoFile(".github/workflows/release.yml")).toContain('echo "# in .env: set GUSTWORK_SECRET_KEY (openssl rand -base64 32) and POSTGRES_PASSWORD (openssl rand -hex 24)"');
    expect(repoFile(".env.example")).toMatch(/^# Letters and digits only/m);
  });

  // Docker only starts what has a policy: without one for Postgres, web and worker come back without a database (gustwork#425).
  it("every service of the hand-run compose file comes back after a reboot, apart from the two that run once", () => {
    const services = repoFile("docker-compose.yml").split(/^services:$/m)[1]!.split(/^volumes:$/m)[0]!.split(/^ {2}(?=[a-z-]+:$)/m).slice(1);
    const policy = Object.fromEntries(services.map((s) => [s.slice(0, s.indexOf(":")), /^ {4}restart: "?([a-z-]+)"?$/m.exec(s)?.[1]]));
    expect(policy).toEqual({ postgres: "unless-stopped", migrate: "no", "sandbox-image": "no", web: "unless-stopped", worker: "unless-stopped" });
  });

  it("images needs a bundle", () => {
    const r = gustwork("images", "load");
    expect(r.code).toBe(1);
    expect(r.err).toContain("needs an offline bundle");
  });
});
