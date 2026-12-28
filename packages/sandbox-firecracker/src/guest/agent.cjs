/*
 * Gustwork's guest agent: runs inside a microVM (as root, started by /gustwork/init)
 * and starts processes for the worker. Plain CommonJS with no dependencies, so
 * any image with node >= 18 can run it.
 *
 * Protocol: one TCP connection per process. Both ways, frames of
 * [type: u8][length: u32 BE][payload]. The first frame is START (JSON
 * { argv, env, cwd, pty: { cols, rows }, marker }); see ../frames.ts.
 */
"use strict";
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const { spawn, spawnSync } = require("node:child_process");

const T = { STDIN: 0, STDOUT: 1, STDERR: 2, EXIT: 3, RESIZE: 4, STDIN_END: 5, KILL: 6, START: 7 };
const MARKER = "GUSTWORK_EXEC_ID";
const MAX_FRAME = 16 * 1024 * 1024;

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}

/** What the image says processes run as: { uid, gid, home, user, env: ["K=V"], cwd }. All optional. */
let config = {};
const configPath = arg("config");
if (configPath) {
  try {
    config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (err) {
    console.error(`gustwork agent: cannot read ${configPath}: ${err.message}`);
  }
}

function frame(type, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload === undefined ? "" : String(payload));
  const head = Buffer.alloc(5);
  head[0] = type;
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

function decoder(onFrame) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 5) {
      const len = buf.readUInt32BE(1);
      if (len > MAX_FRAME) throw new Error("frame too large");
      if (buf.length < 5 + len) return;
      onFrame(buf[0], buf.subarray(5, 5 + len));
      buf = buf.subarray(5 + len);
    }
  };
}

/** Every process that was started under `marker`, by reading /proc (Linux only). */
function marked(marker) {
  const want = `${MARKER}=${marker}`;
  const pids = [];
  let entries = [];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return pids;
  }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    try {
      if (fs.readFileSync(`/proc/${e}/environ`, "utf8").split("\0").includes(want)) pids.push(Number(e));
    } catch {
      // Gone, or a kernel thread.
    }
  }
  return pids;
}

function signalAll(child, marker, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {}
  for (const pid of marked(marker)) {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const size = (n, fallback) => (Number.isInteger(n) && n > 0 && n < 10000 ? n : fallback);

function baseEnv() {
  const env = {};
  for (const kv of config.env || []) {
    const i = kv.indexOf("=");
    if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
  }
  if (!env.PATH) env.PATH = process.env.PATH || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  env.HOME = config.home || env.HOME || process.env.HOME || "/";
  if (config.user) env.USER = config.user;
  return env;
}

function handle(socket) {
  socket.setNoDelay(true);
  let child;
  let marker = "";
  let exited = false;
  let pts;
  let killTimer;
  const send = (type, payload) => {
    if (!socket.destroyed) socket.write(frame(type, payload));
  };
  const finish = (code, message) => {
    if (exited) return;
    exited = true;
    if (message) send(T.STDERR, message);
    send(T.EXIT, String(code));
    socket.end();
  };
  const kill = () => {
    if (!child || killTimer) return;
    signalAll(child, marker, "SIGTERM");
    killTimer = setTimeout(() => signalAll(child, marker, "SIGKILL"), 2000);
    killTimer.unref();
  };

  const start = (req) => {
    if (!Array.isArray(req.argv) || !req.argv.length) return finish(127, "gustwork agent: no command\n");
    marker = String(req.marker || `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const env = { ...baseEnv(), ...(req.env || {}), [MARKER]: marker };
    const cwd = req.cwd || config.cwd || "/";
    try {
      if (!fs.statSync(cwd).isDirectory()) throw new Error("not a directory");
    } catch {
      return finish(126, `gustwork agent: cannot run in ${cwd}: no such directory\n`);
    }
    let argv = req.argv.map(String);
    if (req.pty) {
      // util-linux `script` gives the command a terminal; node has none of its own.
      const cols = size(req.pty.cols, 80);
      const rows = size(req.pty.rows, 24);
      argv = ["script", "-qfec", `stty rows ${rows} cols ${cols} 2>/dev/null; exec ${argv.map(quote).join(" ")}`, "/dev/null"];
      delete env.SHELL;
    }
    const opts = { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] };
    if (Number.isInteger(config.uid) && process.getuid && process.getuid() === 0) {
      opts.uid = config.uid;
      opts.gid = Number.isInteger(config.gid) ? config.gid : config.uid;
    }
    try {
      child = spawn(argv[0], argv.slice(1), opts);
    } catch (err) {
      return finish(127, `gustwork agent: ${err.message}\n`);
    }
    child.on("error", (err) => finish(err.code === "ENOENT" ? 127 : 126, `gustwork agent: ${argv[0]}: ${err.message}\n`));
    child.stdin.on("error", () => {});
    child.stdout.on("data", (d) => send(T.STDOUT, d));
    child.stderr.on("data", (d) => send(T.STDERR, d));
    let code;
    let closed = false;
    const done = () => {
      if (code === undefined || exited) return;
      clearTimeout(killTimer);
      finish(code);
    };
    child.on("close", () => {
      closed = true;
      done();
    });
    child.on("exit", (c, signal) => {
      code = c !== null ? c : 128 + ((os.constants.signals && os.constants.signals[signal]) || 1);
      // A background child may hold the pipes open for good: do not wait for it.
      if (closed) done();
      else setTimeout(done, 300);
    });
  };

  const resize = (req) => {
    if (!child) return;
    if (!pts) {
      for (const pid of marked(marker)) {
        try {
          const link = fs.readlinkSync(`/proc/${pid}/fd/0`);
          if (link.startsWith("/dev/pts/")) {
            pts = link;
            break;
          }
        } catch {}
      }
    }
    if (pts) spawnSync("stty", ["-F", pts, "rows", String(size(req.rows, 24)), "cols", String(size(req.cols, 80))], { stdio: "ignore" });
  };

  const onFrame = (type, payload) => {
    if (!child && !exited && type !== T.START) return finish(127, "gustwork agent: expected START\n");
    if (type === T.START) {
      if (child || exited) return;
      let req;
      try {
        req = JSON.parse(payload.toString("utf8"));
      } catch {
        return finish(127, "gustwork agent: bad START\n");
      }
      start(req);
    } else if (type === T.STDIN) {
      if (child && child.stdin.writable) child.stdin.write(Buffer.from(payload));
    } else if (type === T.STDIN_END) {
      if (child) child.stdin.end();
    } else if (type === T.RESIZE) {
      try {
        resize(JSON.parse(payload.toString("utf8")));
      } catch {}
    } else if (type === T.KILL) {
      kill();
    }
  };

  const decode = decoder(onFrame);
  socket.on("data", (chunk) => {
    try {
      decode(chunk);
    } catch {
      kill();
      socket.destroy();
    }
  });
  socket.on("error", () => {});
  // The worker went away before the process ended: nobody is left to stop it.
  socket.on("close", () => {
    if (child && !exited) {
      exited = true;
      kill();
    }
  });
}

const server = net.createServer(handle);
server.on("error", (err) => {
  console.error(`gustwork agent: ${err.message}`);
  process.exit(1);
});
server.listen(Number(arg("port", "7070")), arg("host", "0.0.0.0"), () => {
  // The line tests and the console log wait for.
  console.log(`gustwork agent listening on ${server.address().port}`);
});
