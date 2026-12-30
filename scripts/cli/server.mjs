// crew server ...: start, stop, restart, status and open the dashboard server.
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { ROOT } from "../hooks/lib.mjs";
import { out, parseArgs, printJson, runCli, UsageError } from "./common.mjs";

const USAGE = `Usage: crew server <command>

  start [--port N]    start the dashboard server (no-op when it runs)
  stop                stop the server
  restart [--port N]  stop, then start
  status [--json]     show whether the server runs
  open [--port N]     start if needed, then open the dashboard in the browser
                      (the link carries the token that unlocks agent editing)`;

const lifecycle = () => import("../dashboard/lifecycle.mjs");

function portOf(flags) {
  if (flags.port === undefined) return undefined;
  const n = Number(flags.port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new UsageError("--port must be an integer from 1 to 65535");
  return n;
}

const urlOf = (info, port) => `http://127.0.0.1:${info?.port ?? port}/`;

// The write token goes in the URL fragment only (never sent to the server, never printed here).
// The page moves it to sessionStorage and clears the fragment.
export const withFragment = (url, token) => (typeof token === "string" && /^[A-Za-z0-9_-]{16,}$/.test(token) ? `${url}#t=${token}` : url);

// Server info when a server answers /api/health (manual servers do not refresh server.json), else null.
async function liveInfo(lc) {
  const auto = lc.serverRunning();
  if (auto?.port) return auto;
  const info = lc.readServerInfo();
  if (!info || !Number.isInteger(info.port)) return null;
  const health = await lc.probeHealth(info.port);
  return health && health.pid === info.pid ? info : null;
}

// Starts the server unless one runs. Returns { url, started, token }.
async function ensureStarted(port, { auto = false } = {}) {
  const lc = await lifecycle();
  const running = await liveInfo(lc);
  if (running) return { url: urlOf(running, port), started: false, token: running.token };
  const res = await lc.startServer(port === undefined ? { auto } : { port, auto });
  if (res?.state !== "running") throw new Error(`could not start the server${res?.reason ? `: ${res.reason}` : ""}`);
  const info = lc.readServerInfo();
  const sameServer = info && res.url.includes(`:${info.port}/`);
  return { url: res.url, started: true, token: sameServer ? info.token : undefined };
}

async function stop() {
  const lc = await lifecycle();
  const res = await lc.stopServer({ timeoutMs: 5000 });
  if (res?.stopped) out(`Dashboard server stopped (pid ${res.pid}).`);
  else out(`Dashboard server not stopped${res?.reason ? `: ${res.reason}` : ""}.`);
  return res?.stopped || !res?.pid ? 0 : 1;
}

function openUrl(url) {
  let cmd;
  let args;
  if (process.platform === "win32") {
    cmd = process.env.ComSpec || `${process.env.SystemRoot || "C:\\Windows"}\\System32\\cmd.exe`;
    args = ["/c", "start", "", url];
  } else {
    cmd = process.platform === "darwin" ? "open" : "xdg-open";
    args = [url];
  }
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true, shell: false });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The URL is printed anyway.
  }
}

async function status(flags) {
  if (!flags.json) {
    const res = spawnSync(process.execPath, [join(ROOT, "scripts", "dashboard", "status.mjs")], { stdio: "inherit" });
    return res.status ?? 1;
  }
  const lc = await lifecycle();
  const live = await liveInfo(lc);
  const running = Boolean(live);
  const info = live ?? lc.readServerInfo() ?? {};
  const { token: _token, ...safe } = info;
  printJson({ ...safe, running });
  return 0;
}

async function handler(argv) {
  const [sub, ...rest] = argv;
  const { flags, pos } = parseArgs(rest, { bool: ["json"], str: ["port"] });
  if (pos.length) throw new UsageError(`unexpected argument ${pos[0]}`);
  const port = portOf(flags);
  switch (sub) {
    case "start": {
      const { url, started } = await ensureStarted(port);
      out(started ? `Dashboard server started: ${url}` : `Dashboard server already running: ${url}`);
      return 0;
    }
    case "stop":
      return stop();
    case "restart": {
      // Keep the mode. An auto server without a live chat lease would exit at once.
      const lc = await lifecycle();
      const wasAuto = (await liveInfo(lc))?.auto === true;
      const code = await stop();
      // After a crash there is nothing to stop: only a server that still answers is in the way.
      if (code !== 0 && (await liveInfo(lc))) return code;
      const auto = wasAuto && lc.liveLeaseCount() > 0;
      const { url } = await ensureStarted(port, { auto });
      out(`Dashboard server started: ${url}`);
      if (!auto) out("It runs until `crew server stop`.");
      return 0;
    }
    case "status":
      return status(flags);
    case "open": {
      const { url, token } = await ensureStarted(port);
      out(`Opening ${url}`);
      openUrl(withFragment(url, token));
      return 0;
    }
    default:
      throw new UsageError(sub ? `unknown command ${sub}` : "missing command");
  }
}

export async function run(argv) {
  return runCli("server", USAGE, argv, handler);
}
