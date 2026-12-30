#!/usr/bin/env node
// SessionEnd hook for Claude Code and Codex.
// Drops this chat's dashboard lease and backs up this chat's transcript (brotli, see
// scripts/lib/backup.mjs; AGENTS_CREW_BACKUP=off disables it). Prints nothing. The dashboard
// server watches the leases and stops itself when none is live.

import { HOOK_BACKUP_MAX_BYTES, backupIssue, loadConfig, readStdin, saveBackupIssue } from "./lib.mjs";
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
      if (settings.enabled) {
        const res = bk.runBackup({ settings, current: { path: tp, id: input.session_id, cwd }, waitMs: 500, quality: 5, maxBytes: HOOK_BACKUP_MAX_BYTES });
        const issue = backupIssue(res);
        if (issue) saveBackupIssue(issue);
      }
    }
  } catch {
    // Backups are optional, but the user hears of the failure at the next start.
    saveBackupIssue({ errors: 1, large: [] });
  }
} catch {
  // Never fail the session.
}
