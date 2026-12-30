// Which stored folders are one project, for the dashboard's repo selector. No dependencies.
// key: canonRepo of the git root under its real path. A linked worktree goes by its main repo. A home folder
// or drive that is a repo (dotfiles) does not stand for the folders in it, and a deleted folder is its own.
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { gitRoot, unsafeRoot } from "../hooks/lib.mjs";
import { canonRepo } from "../lib/notes.mjs";
import { isNetworkPath } from "../lib/preview.mjs";
import { mainRepo, realPath } from "../lib/safety.mjs";

const TTL_MS = 60_000;

// A mapped drive or a link can lead to a share: that name is not used.
function realKey(dir) {
  const real = realPath(dir);
  return canonRepo(isNetworkPath(real) ? dir : real);
}

function lookUp(folder) {
  if (!existsSync(folder)) return { key: canonRepo(folder), root: folder };
  const root = gitRoot(folder);
  if (!root || unsafeRoot(root)) return { key: realKey(folder), root: folder };
  const main = mainRepo(root);
  return { key: realKey(main && !unsafeRoot(main) ? main : root), root };
}

// now: the clock, for tests.
export function createProjects({ now = Date.now } = {}) {
  const cache = new Map(); // folder -> { key, root }
  let since = now();

  // { key, root } of a stored folder; root: the top of its own repo, else the folder. null for what is not a
  // local absolute path, before any disk access. Disk answers are kept for a minute.
  function find(folder) {
    if (typeof folder !== "string" || !isAbsolute(folder) || isNetworkPath(folder)) return null;
    if (now() - since >= TTL_MS) {
      cache.clear();
      since = now();
    }
    let found = cache.get(folder);
    if (!found) cache.set(folder, (found = lookUp(folder)));
    return found;
  }

  const keyOf = (folder) => find(folder)?.key ?? null;

  // times: Map of stored folder -> time in ms of its last chat, 0 when none.
  // -> [{ key, members, last }], the latest chat first; last is null without one.
  function list(times) {
    const byKey = new Map();
    for (const [folder, at] of times) {
      const key = keyOf(folder);
      if (key === null) continue;
      const project = byKey.get(key) ?? { key, members: [], at: 0 };
      project.members.push(folder);
      project.at = Math.max(project.at, at);
      byKey.set(key, project);
    }
    return [...byKey.values()]
      .sort((a, b) => b.at - a.at || a.key.localeCompare(b.key))
      .map(({ key, members, at }) => ({ key, members: members.sort(), last: at ? new Date(at).toISOString() : null }));
  }

  return { find, keyOf, list };
}
