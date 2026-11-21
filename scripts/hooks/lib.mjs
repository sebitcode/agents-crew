// Shared helpers for the Agents Crew hooks. No dependencies.
// A hook must never crash the session: every helper fails soft.

export function crewMode() {
  const mode = String(process.env.AGENTS_CREW_MODE ?? "strict").toLowerCase();
  return mode === "off" ? "off" : "strict";
}

export async function readStdin() {
  try {
    let raw = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) raw += chunk;
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function emit(hookEventName, additionalContext) {
  try {
    process.stdout.write(
      JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } }),
    );
  } catch {
    // Ignore: printing nothing is a valid success.
  }
}
