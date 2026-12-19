#!/usr/bin/env node
// SessionEnd hook for Claude Code and Codex.
// Drops this chat's dashboard lease and backs up this chat's transcript (brotli, see
// scripts/lib/backup.mjs; AGENTS_CREW_BACKUP=off disables it). Prints nothing. The dashboard
// server watches the leases and stops itself when none is live.

import { loadConfig, readStdin } from "./lib.mjs";
import { removeLease } from "../dashboard/lifecycle.mjs";

try {
  const input = await readStdin();
  removeLease(input.session_id);
  try {
    const tp = typeof input.transcript_path === "string" ? input.transcript_path : null;
    if (tp && String(process.env.AGENTS_CREW_BACKUP ?? "on").toLowerCase() !== "off") {
      const cwd = input.cwd ?? process.cwd();
      const bk = await import("../lib/backup.mjs");
      const settings = bk.backupSettings(loadConfig(cwd));
      if (settings.enabled) bk.runBackup({ settings, current: { path: tp, id: input.session_id, cwd }, waitMs: 500, quality: 5, maxBytes: 64 * 1024 * 1024 });
    }
  } catch {
    // Backups are optional.
  }
} catch {
  // Never fail the session.
}
