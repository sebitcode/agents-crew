// Stops a child together with everything it started. No dependencies.
import { spawnSync } from "node:child_process";
import { join } from "node:path";

// POSIX: the child leads its own process group, so the whole group can be signalled.
export const groupOptions = process.platform === "win32" ? {} : { detached: true };

export function killTree(child, signal = "SIGKILL") {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    spawnSync(taskkill, ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true, timeout: 10_000 });
  } else {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // The group is gone already.
    }
  }
  child.kill(signal);
}

const live = new Set();
const handlers = new Map();

function unhook() {
  for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  handlers.clear();
}

// A group of its own does not get Ctrl+C from the terminal: pass it on, then stop as usual.
// Returns the function that ends the tracking.
export function forwardSignals(child) {
  if (process.platform === "win32") return () => {};
  live.add(child);
  if (!handlers.size) {
    for (const signal of ["SIGINT", "SIGTERM"]) {
      const handler = () => {
        for (const c of live) killTree(c, signal);
        unhook();
        process.kill(process.pid, signal);
      };
      handlers.set(signal, handler);
      process.on(signal, handler);
    }
  }
  return () => {
    live.delete(child);
    if (!live.size) unhook();
  };
}
