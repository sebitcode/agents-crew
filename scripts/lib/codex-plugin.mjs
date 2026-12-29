// Codex plugin steps shared by scripts/install.mjs and `crew update`. No dependencies.
import { SLUG, pluginId } from "./claude-plugin.mjs";

export const REPO = "sebitcode/agents-crew";
export const MARKET = "agents-crew-marketplace";

// Gets the newest plugin from a marketplace that was added before. Safe to run again.
export const codexUpdateSteps = () => [["plugin", "marketplace", "upgrade", MARKET], ["plugin", "add", pluginId(MARKET)]];

// Reads the output of `codex plugin list`.
export const codexHasPlugin = (text) =>
  String(text)
    .split(/\r?\n/)
    .some((line) => line.includes(`${SLUG}@${MARKET}`) && /\binstalled\b/i.test(line) && !/\bnot[ -]installed\b/i.test(line));
