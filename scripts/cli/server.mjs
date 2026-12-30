// crew server ...: start, stop, restart, status and open the dashboard server.
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { ROOT } from "../hooks/lib.mjs";
import { cmpVersion } from "../lib/launcher.mjs";
import { out, parseArgs, printJson, runCli, UsageError } from "./common.mjs";

const USAGE = `Usage: crew server <command>

  start [--port N] [--auto]
                      start the dashboard server (no-op when it runs); --auto: it closes with the
                      last chat, and stays manual when no chat is live
  stop                stop the server
  restart [--port N]  stop, then start
  status [--json]     show whether the server runs
  open [--port N]     start if needed, then open the dashboard in the browser
                      (the link carries a one-time code that unlocks editing for that tab)`;

const lifecycle = () => import("../dashboard/lifecycle.mjs");

function portOf(flags) {
  if (flags.port === undefined) return undefined;
  const n = Number(flags.port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new UsageError("--port must be an integer from 1 to 65535");
  return n;
}

const urlOf = (info, port) => `http://127.0.0.1:${info?.port ?? port}/`;

// A one-time code from the running server (POST /api/open-code). Process arguments can be read by other
// accounts, so the write token itself never goes into the link. null when the server cannot give one as it
// is: 404 (an older version) or 403 (another key). "" when there is a target and the code is one without it:
// an older version ignores the target. Anything else is tried twice and then thrown, so that a
// busy server is not restarted: that would take the key away from every open tab.
async function openCode(url, token, target) {
  let refusal;
  for (let tries = 1, waits = 0; tries <= 2; tries++) {
    try {
      const res = await fetch(new URL("/api/open-code", url), {
        method: "POST",
        headers: { "X-Crew-Token": String(token), "Content-Type": "application/json" },
        body: JSON.stringify(target ? { open: target } : {}),
        redirect: "error", // the token header goes to this server only
        signal: AbortSignal.timeout(target ? 15000 : 3000), // the server looks at the target first
      });
      // An error answer of ours has a text and a code; a missing route (an older version) has no code.
      const body = await res.json().catch(() => null);
      // A server that was just started may not have its database yet (503, with or without a code).
      if (target && res.status === 503 && (body?.code ?? "STARTING") === "STARTING" && waits++ < 20) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        tries--;
        continue;
      }
      if (!res.ok && target && typeof body?.code === "string") refusal = Object.assign(new Error(String(body.error)), { code: body.code });
      else {
        if (res.status === 403 || res.status === 404) return null;
        if (res.ok && /^[A-Za-z0-9_-]{16,}$/.test(body?.code)) return target && body.target !== true ? "" : body.code;
      }
    } catch {
      // No usable answer: try once more.
    }
    if (refusal) throw refusal;
  }
  throw new Error(`the dashboard server on port ${new URL(url).port} did not answer: try \`crew server open\` again`);
}

// Stop, then start in the mode the server had. stopOld resolves false when a server is still in the way:
// nothing is started then, and the result is null.
async function restart(lc, port, stopOld) {
  const wasAuto = (await liveInfo(lc))?.auto === true;
  if (!(await stopOld())) return null;
  // An auto server without a live chat lease would exit at once.
  const auto = wasAuto && lc.liveLeaseCount() > 0;
  return { ...(await ensureStarted(port, { auto })), auto };
}

const noKey = (port) => `port ${port} is held by a server this account has no key for, so nothing was opened: run \`crew server open --port <n>\` with a free port`;

// Opens the dashboard with a code in the URL fragment (never sent to the server, never printed here), and
// never without one: whatever else answers on the port could show a page of its own. A server of ours that
// gives no code, such as an older version, is restarted here: the user runs nothing first.
// spawnFn: tests pass their own. wanted: --port, for when the server found cannot be used. target: what
// the page shows first, {repo, path, transcript?} or {transcript, ref}. A running server older than the
// plugin, or one whose answer does not say that it took the target, is restarted too. Not one that another
// process has replaced since pid was seen: that one is used.
export async function openDashboard({ url, token, started, version, pid }, spawnFn = spawn, wanted, target) {
  const own = target && !started ? (await lifecycle()).VERSION : undefined;
  const isOld = !!own && cmpVersion(own, version) > 0;
  let code = token && !isOld ? await openCode(url, token, target) : null;
  if (!code) {
    const lc = await lifecycle();
    const port = Number(new URL(url).port);
    let server;
    const next = pid && lc.readServerInfo((i) => i.port === port && i.pid !== pid && lc.ownPid(i.pid));
    const replaced = !!next && (await lc.probeHealth(port))?.pid === next.pid;
    if (replaced) server = { url: urlOf(next, port), token: next.token };
    else {
      try {
        // Only a server on this port that stopServer verifies as our dashboard, and no forced kill here.
        const match = (info) => info.port === port && (!pid || info.pid === pid);
        server = await restart(lc, port, async () => (await lc.stopServer({ timeoutMs: 5000, match, kill: false })).stopped);
      } catch (e) {
        throw new Error(`the old dashboard server was stopped and the new one did not start (${e.message}): run \`crew server restart\``);
      }
    }
    const why = isOld ? "was older than the plugin" : code === "" ? "could not show this file" : "gave no one-time code";
    if (server) {
      if (!replaced) out(`Restarted the dashboard server: the running one ${why}.`);
    } else if (isOld) throw new Error(`the dashboard server on port ${port} is older than the plugin and did not stop: run \`crew server restart\``);
    else if (wanted && wanted !== port) server = await startOn(lc, wanted);
    if (server) {
      ({ url, token } = server);
      code = token ? await openCode(url, token, target) : null;
    }
    if (!code) {
      const at = new URL(url).port;
      throw new Error(code === "" ? `the dashboard server on port ${at} does not take a file to show, so nothing was opened: run \`crew server restart\`` : noKey(at));
    }
  }
  out(`Opening ${url}`);
  openUrl(`${url}#c=${code}`, spawnFn);
}

// Server info when a server answers /api/health (manual servers do not refresh server.json), else null.
async function liveInfo(lc) {
  const auto = lc.serverRunning();
  if (auto?.port) return auto;
  const info = lc.readServerInfo((i) => lc.ownPid(i.pid)); // any other file is a leftover
  if (!info || !Number.isInteger(info.port)) return null;
  const health = await lc.probeHealth(info.port);
  return health && health.pid === info.pid ? info : null;
}

// Starts the server unless one runs. Returns { url, started, token }.
export async function ensureStarted(port, { auto = false } = {}) {
  const lc = await lifecycle();
  const running = await liveInfo(lc);
  if (running) return { url: urlOf(running, port), started: false, token: running.token, version: running.version, pid: running.pid };
  return startOn(lc, port, auto);
}

async function startOn(lc, port, auto = false) {
  const res = await lc.startServer(port === undefined ? { auto } : { port, auto });
  if (res?.state !== "running") throw new Error(`could not start the server${res?.reason ? `: ${res.reason}` : ""}`);
  // The file of this server: a leftover file of another one must not hide its key.
  const info = lc.readServerInfo((i) => res.url.includes(`:${i.port}/`) && lc.ownPid(i.pid));
  return { url: res.url, started: true, token: info?.token, pid: info?.pid };
}

async function stop() {
  const lc = await lifecycle();
  const res = await lc.stopServer({ timeoutMs: 5000 });
  if (res?.stopped) out(`Dashboard server stopped (pid ${res.pid}).`);
  else out(`Dashboard server not stopped${res?.reason ? `: ${res.reason}` : ""}.`);
  return res?.stopped || !res?.pid ? 0 : 1;
}

function openUrl(url, spawnFn) {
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
    const child = spawnFn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true, shell: false });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The URL is printed anyway, without the code.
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
  const { flags, pos } = parseArgs(rest, { bool: ["json", "auto"], str: ["port"] });
  if (pos.length) throw new UsageError(`unexpected argument ${pos[0]}`);
  const port = portOf(flags);
  if (flags.auto && sub !== "start") throw new UsageError("--auto goes with start");
  switch (sub) {
    case "start": {
      // An auto server without a live chat lease would exit at once.
      const auto = !!flags.auto && (await lifecycle()).liveLeaseCount() > 0;
      const { url, started } = await ensureStarted(port, { auto });
      out(started ? `Dashboard server started: ${url}` : `Dashboard server already running: ${url}`);
      return 0;
    }
    case "stop":
      return stop();
    case "restart": {
      // Keep the mode. An auto server without a live chat lease would exit at once.
      const lc = await lifecycle();
      let code = 0;
      const res = await restart(lc, port, async () => {
        code = await stop();
        // After a crash there is nothing to stop: only a server that still answers is in the way.
        return code === 0 || !(await liveInfo(lc));
      });
      if (!res) return code;
      out(`Dashboard server started: ${res.url}`);
      if (!res.auto) out("It runs until `crew server stop`.");
      return 0;
    }
    case "status":
      return status(flags);
    case "open": {
      await openDashboard(await ensureStarted(port), spawn, port);
      return 0;
    }
    default:
      throw new UsageError(sub ? `unknown command ${sub}` : "missing command");
  }
}

export async function run(argv) {
  return runCli("server", USAGE, argv, handler);
}
