// The detached child of the session start hook: checks the repo's git config, then runs codegraph and
// waits for it. The check runs here so that the session does not wait for it.
import { spawn } from "node:child_process";
import { findOnPath } from "../hooks/lib.mjs";
import { clearRefused, markFailed, markRefused } from "./codegraph-auto.mjs";
import { gitConfigProblem } from "./safety.mjs";

try {
  const { cmd, argv, verbatim, root, action } = JSON.parse(Buffer.from(process.argv[2], "base64url").toString("utf8"));
  const problem = gitConfigProblem(root, findOnPath("git"), process.env);
  if (problem) markRefused(root, problem, action);
  else {
    clearRefused(root);
    spawn(cmd, argv, { stdio: "ignore", windowsHide: true, windowsVerbatimArguments: verbatim })
      .on("error", () => markFailed(root))
      .on("exit", (code) => {
        if (code !== 0) markFailed(root, code);
      });
  }
} catch {
  // Skip: nothing runs.
}
