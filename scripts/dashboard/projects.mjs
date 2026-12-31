// Which stored folders are one project, for the dashboard's repo selector. No dependencies.
// key: canonRepo of the git root under its real path. A linked worktree goes by its main repo. A home folder
// or drive that is a repo (dotfiles) does not stand for the folders in it. A folder that is gone, or that a
// link takes to another machine, is its own under the stored name; only a gone worktree can go by its repo.
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { gitRoot, unsafeRoot } from "../hooks/lib.mjs";
import { canonRepo } from "../lib/notes.mjs";
import { isNetworkPath } from "../lib/preview.mjs";
import { mainRepo, reachesNetwork, realPath } from "../lib/safety.mjs";

const TTL_MS = 60_000;
const SLOW = 100; // an answer is kept at least this many times as long as it took
// <repo>/.claude/worktrees/<name>, where Claude Code puts its worktrees; of nested ones, the outermost repo.
const WORKTREE = /^(.+?)(?:\/\.claude\/worktrees\/[^/]+)+$/;

// canonRepo stores a drive root as "c:", which Windows reads as the current folder of that drive.
export const rooted = (path) => (process.platform === "win32" && /^[a-z]:$/i.test(path) ? `${path}/` : path);
export const keyFor = (path) => rooted(canonRepo(rooted(path)));

// A mapped drive can lead to a share: that name is not used.
export function realDir(dir) {
  const real = realPath(dir);
  return isNetworkPath(real) ? dir : real;
}

// now: the clock, for tests. listed: the folders that the dashboard lists.
export function createProjects({ now = Date.now, listed = () => [] } = {}) {
  const cache = new Map(); // stored folder -> { found, until }
  let names = { until: -Infinity }; // the listed folders by canonRepo: { byName, until }

  function listedAs(name) {
    if (now() >= names.until) names = { byName: new Map([...listed()].map((f) => [canonRepo(rooted(f)), f])), until: now() + TTL_MS };
    return names.byName.get(name);
  }

  // The listed repo that a folder which is gone was a worktree of, by the names alone; or null.
  function repoOfGone(folder) {
    const name = WORKTREE.exec(canonRepo(folder))?.[1];
    const repo = name && listedAs(name);
    const found = repo && find(repo);
    return found?.git && canonRepo(found.root) === name ? found : null;
  }

  function lookUp(folder) {
    const own = { key: keyFor(folder), root: folder };
    if (reachesNetwork(folder)) return { ...own, away: true }; // before anything that follows a link
    if (!existsSync(folder)) return repoOfGone(folder) ?? own;
    const root = gitRoot(folder);
    if (!root || unsafeRoot(root)) return { ...own, key: keyFor(realDir(folder)) };
    const main = mainRepo(root);
    return { key: keyFor(realDir(main && !unsafeRoot(main) ? main : root)), root, git: true, tree: !!main && keyFor(realDir(root)) === keyFor(folder) };
  }

  // { key, root } of a stored folder; root: the top of its own repo, else the folder. git: root is a repo.
  // tree: the folder is the top of a linked worktree, under its real name.
  // away: a link takes it to another machine, so nothing may read it. null for what is not a local absolute
  // path, before any disk access. Answers are kept for a minute from when they came, slow ones for longer.
  function find(stored) {
    if (typeof stored !== "string") return null;
    if (!isAbsolute(rooted(stored)) || isNetworkPath(stored)) return null;
    const folder = resolve(rooted(stored));
    const start = now();
    const kept = cache.get(stored);
    if (kept && start < kept.until) return kept.found;
    const found = lookUp(folder);
    const end = now();
    cache.set(stored, { found, until: end + Math.max(TTL_MS, (end - start) * SLOW) });
    return found;
  }

  const keyOf = (folder) => find(folder)?.key ?? null;

  // times: Map of stored folder -> time in ms of its last chat, 0 when none. noted: those that only notes name.
  // -> [{ key, members, last }], the latest chat first; last is null without one. worktrees: the members that
  // are linked worktrees. notesOnly: true when only notes name all of them, else noted: those that are.
  function list(times, noted = new Set()) {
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
      .map(({ key, members, at }) => {
        const worktrees = members.sort().filter((m) => find(m).tree);
        const only = members.filter((m) => noted.has(m));
        const marks = only.length === members.length ? { notesOnly: true } : only.length ? { noted: only } : {};
        return { key, members, last: at ? new Date(at).toISOString() : null, ...(worktrees.length ? { worktrees } : {}), ...marks };
      });
  }

  return { find, keyOf, list };
}
