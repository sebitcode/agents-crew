// Test only. Every test file loads this (through helpers.mjs, or by importing it) and, with --import,
// so does every node child: the home folder of a test run is a temp one. A test that forgets
// AGENTS_CREW_LOG_DIR then lands in that folder, never in the real ~/.agents-crew (nor in ~/.claude,
// ~/.codex or ~/.config). os.userInfo() is covered too, for the fall back to the account folder.
// Production code has no such switch.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";

if (!process.env.CREW_TEST_HOME) {
  const home = mkdtempSync(join(os.tmpdir(), "crew-account-"));
  // Nothing inherited from the shell of the user may point a test at a real folder.
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("AGENTS_CREW_") || ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME"].includes(k)) delete process.env[k];
  }
  Object.assign(process.env, { CREW_TEST_HOME: home, HOME: home, USERPROFILE: home });
  // A hook started by a test must not run the real caveman-blocks on a test repo, or on this one.
  process.env.AGENTS_CREW_BLOCKS_AUTO = "off";
  process.on("exit", () => {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows may hold a handle briefly; the temp folder is disposable.
    }
  });
}
const preload = `--import=${import.meta.url}`;
if (!String(process.env.NODE_OPTIONS ?? "").includes(preload)) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} ${preload}`.trim();

const real = os.userInfo;
os.userInfo = (...args) => ({ ...real(...args), homedir: process.env.CREW_TEST_HOME });
syncBuiltinESMExports();
