#!/usr/bin/env node
// Prints one line: the dashboard URL if it runs, else why not and how to fix it.
// Read-only: never starts a server and writes nothing.
//
//   node scripts/dashboard/status.mjs [--help]

import { readFileSync } from "node:fs";
import { BUSY_TTL_MS, configuredPort, dashboardEnabled, portBusyPath, serverRunning, startErrors, stderrPath } from "./lifecycle.mjs";

const USAGE = "Usage: crew dashboard\nPrints the dashboard URL if it runs, else why not and how to fix it. Start or stop it: crew server.";

function line() {
  const en = dashboardEnabled();
  if (en.state === "off") return "Dashboard: off (AGENTS_CREW_UI=off). Unset AGENTS_CREW_UI and start a new chat to enable it.";
  if (en.state === "unsupported") return "Dashboard: unsupported. Needs Node 22.13+ (node:sqlite); upgrade Node.";
  const port = configuredPort();
  const info = serverRunning();
  if (info) return `Dashboard: running at http://127.0.0.1:${info.port ?? port}/`;
  try {
    const busy = JSON.parse(readFileSync(portBusyPath(), "utf8"));
    if (busy?.port === port && Date.now() - Date.parse(busy.at) < BUSY_TTL_MS) {
      if (busy.ours === true) return `Dashboard: running at http://127.0.0.1:${port}/`;
      return `Dashboard: port ${port} busy (another program holds it). Set AGENTS_CREW_UI_PORT to a free port and start a new chat.`;
    }
  } catch {
    // No busy marker.
  }
  if (startErrors()) return `Dashboard: not running; the last start wrote errors to ${stderrPath()}`;
  return "Dashboard: not started. On hosts with hooks it starts with a chat; otherwise ask the agent to open it (`crew server open`). From a clone: pnpm crew:ui.";
}

try {
  console.log(process.argv.slice(2).some((a) => a === "--help" || a === "-h") ? USAGE : line());
} catch {
  console.log("Dashboard: status unknown.");
}
