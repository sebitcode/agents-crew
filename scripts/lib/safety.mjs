// What a cloned repo must not be able to do through the tools the crew runs in it. No dependencies.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, parse, posix, relative, resolve, sep, win32 } from "node:path";

// git settings for every child, by environment so that they beat the repo's own config: no implicit
// bare repository (a clone can ship one as a plain folder) and no fsmonitor command. Appended after the
// user's GIT_CONFIG_* entries.
const GIT_SAFE = [["safe.bareRepository", "explicit"], ["core.fsmonitor", "false"]];

export function gitSafeEnv(env = process.env, platform = process.platform, guard = {}) {
  const out = { ...env };
  safePathEnv(out, platform, guard);
  // Windows variable names ignore case.
  const name = (key) => (platform === "win32" ? Object.keys(out).find((k) => k.toUpperCase() === key) : null) ?? key;
  const countKey = name("GIT_CONFIG_COUNT");
  const count = /^\d+$/.test(out[countKey] ?? "") ? Number(out[countKey]) : 0;
  GIT_SAFE.forEach(([key, value], i) => {
    out[name(`GIT_CONFIG_KEY_${count + i}`)] = key;
    out[name(`GIT_CONFIG_VALUE_${count + i}`)] = value;
  });
  out[countKey] = String(count + GIT_SAFE.length);
  // A partial clone would fetch a missing object, and the fetch runs what the repo's remote names.
  out[name("GIT_NO_LAZY_FETCH")] = "1";
  return out;
}

function realKey(p) {
  let real = resolve(p);
  try {
    real = realpathSync.native(real);
  } catch {
    // Missing or unreadable: compare the name as given.
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

const under = (dir, file) => {
  const rel = relative(dir, file);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

// The plain form of a Windows path to this machine: \\?\C:\x, \\.\C:\x and \\localhost\C$\x are C:\x.
function localForm(p) {
  if (process.platform !== "win32") return p;
  const plain = p.replace(/\//g, "\\").replace(/^\\\\[?.]\\UNC\\/i, "\\\\").replace(/^\\\\[?.]\\(?=[a-z]:)/i, "");
  const share = /^\\\\([^\\]+)\\([a-z])\$(?=\\|$)/i.exec(plain);
  const here = share && ["localhost", "127.0.0.1", "::1", hostname().toLowerCase()].includes(share[1].toLowerCase());
  return here ? `${share[2]}:${plain.slice(share[0].length) || "\\"}` : plain;
}

// The same folder by file identity: it catches the names that no text rule knows.
function sameTree(root, file) {
  const id = (p) => {
    try {
      const at = statSync(p, { bigint: true });
      return at.ino ? `${at.dev}:${at.ino}` : null;
    } catch {
      return null;
    }
  };
  const want = id(root);
  if (!want) return false;
  for (let at = resolve(file); ; at = dirname(at)) {
    if (id(at) === want) return true;
    if (dirname(at) === at) return false;
  }
}

// true when `file` is in `root`, by its name or by where it really is.
export function inside(root, file) {
  const lower = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  const near = localForm(file);
  return under(lower(resolve(root)), lower(resolve(near))) || under(realKey(root), realKey(near)) || sameTree(root, near);
}

const entry = (path) => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};
// existsSync without following a link, which a repo could point at a network host.
export const present = (path) => entry(path) !== null;

// The folder CodeGraph keeps its index in: CODEGRAPH_DIR when it is a plain name, as CodeGraph reads it.
export function codegraphDir(env = process.env) {
  const raw = String(env.CODEGRAPH_DIR ?? "").trim();
  return !raw || raw === "." || raw.includes("..") || /[\\/]/.test(raw) || isAbsolute(raw) ? ".codegraph" : raw;
}

// The instruction files that may link to each other, as CLAUDE.md -> AGENTS.md.
const SIBLINGS = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"];

// Reads the link's own text only: resolving a repo link could contact the host of a UNC target.
function linksSibling(path) {
  try {
    const target = readlinkSync(path);
    return SIBLINGS.includes(target) && entry(join(dirname(path), target))?.isFile() === true;
  } catch {
    return false;
  }
}

// Why `rel` must not be written, or null. kind: "file" or "folder". A link could lead out of the repo.
// linkToSibling: a link is fine when it names another instruction file beside it, a regular file.
function pathProblem(root, rel, kind, { linkToSibling = false } = {}) {
  const path = join(root, rel);
  const at = entry(path);
  if (!at) return null;
  if (at.isSymbolicLink()) return linkToSibling && linksSibling(path) ? null : `${rel} is a link`;
  return (kind === "folder" ? at.isDirectory() : at.isFile()) ? null : `${rel} is not a ${kind}`;
}

const first = (checks) => {
  for (const check of checks) {
    const why = check();
    if (why) return why;
  }
  return null;
};

// On Windows Node also looks for a program in the folder it runs in. Node 18 and 20 cannot turn that off;
// 22 and later skip it only when NoDefaultCurrentDirectoryInExePath is set in the calling process.
// CodeGraph before 0.9.0 runs on the user's Node, so a program there could run in place of the real one.
const programHere = (dir, names = ["git"]) => {
  if (process.platform !== "win32") return null;
  for (const name of names) {
    const file = [`${name}.exe`, `${name}.com`].find((f) => entry(join(dir, f)));
    if (file) return `${file} in the repo would run in place of ${name}`;
  }
  return null;
};

function indexProblem(root, name) {
  const dir = join(root, name);
  const why = first([
    () => pathProblem(root, name, "folder"),
    () => pathProblem(root, `${name}/codegraph.db`, "file"),
    () => pathProblem(root, `${name}/.gitignore`, "file"),
  ]);
  if (why) return why;
  // git before 2.38 does not know safe.bareRepository.
  const repo = ["HEAD", "config", "objects", "refs"].find((file) => entry(join(dir, file)));
  if (repo) return `${name} holds a git repository (${repo})`;
  const program = programHere(dir);
  if (program) return `${name}: ${program}`;
  try {
    const link = readdirSync(dir).find((file) => entry(join(dir, file))?.isSymbolicLink());
    return link ? `${name}/${link} is a link` : null;
  } catch {
    return null; // No folder.
  }
}

// Why CodeGraph must not run on this repo, or null. .codegraph-wsl is its own choice under WSL.
export function codegraphProblem(root, env = process.env) {
  // Windows drops a final dot or space, and takes "name::$INDEX_ALLOCATION" as the folder: our checks
  // would look at another name than CodeGraph opens.
  const raw = String(env.CODEGRAPH_DIR ?? "").trim();
  if (raw !== "." && /[. ]$|:/.test(raw)) return `CODEGRAPH_DIR "${raw}" is not a plain folder name`;
  return first([
    () => pathProblem(root, "codegraph.json", "file"),
    ...[...new Set([codegraphDir(env), ".codegraph", ".codegraph-wsl"])].map((name) => () => indexProblem(root, name)),
  ]);
}

export const blocksProblem = (root) =>
  first([
    () => pathProblem(root, ".blocks", "folder"),
    () => pathProblem(root, ".blocks/config.toml", "file"),
    () => pathProblem(root, ".blocks/INDEX.md", "file"),
    // The tool refuses a linked AGENTS.md and leaves a half setup.
    () => pathProblem(root, "AGENTS.md", "file"),
    () => pathProblem(root, "CLAUDE.md", "file", { linkToSibling: true }),
    () => pathProblem(root, "GEMINI.md", "file", { linkToSibling: true }),
  ]);

export const configProblem = (root) => pathProblem(root, ".agents-crew.json", "file");

// PATH without what a repo could fill: relative and empty entries (they mean the current folder) and, with
// `root`, entries inside it, also through a link. Returns { path, dropped }.
export function safePath(value, { platform = process.platform, root = null } = {}) {
  const win = platform === "win32";
  const tools = win ? win32 : posix;
  const delimiter = win ? ";" : ":";
  const kept = [];
  const dropped = [];
  for (const dir of String(value ?? "").split(delimiter)) {
    const bare = win ? dir.replace(/^"(.*)"$/, "$1") : dir;
    // Windows drops a dot or space at the end of a name, so such an entry is another folder than it reads.
    const odd = win && /(^|[\\/])(?!\.{1,2}([\\/]|$))[^\\/]*[. ](?=[\\/]|$)/.test(bare);
    // On Windows "\\tools" still depends on the current drive.
    const absolute = win ? /^([a-z]:[\\/]|\\\\)/i.test(bare) : tools.isAbsolute(bare);
    if (absolute && !odd && !(root && inRepo(root, bare, platform))) kept.push(bare);
    else if (dir) dropped.push(dir);
  }
  return { path: kept.join(delimiter), dropped };
}

// `inside`, also for the rules of a platform we are not on (by name only).
function inRepo(root, dir, platform) {
  if (platform === process.platform) return inside(root, dir);
  const tools = platform === "win32" ? win32 : posix;
  const rel = tools.relative(root, dir);
  return rel !== ".." && !rel.startsWith(`..${tools.sep}`) && !tools.isAbsolute(rel);
}

// Applies safePath to an environment, in place, under the one name PATH. Returns what was dropped.
export function safePathEnv(env, platform = process.platform, { root = null } = {}) {
  // Windows variable names ignore case, and node passes on the first of the duplicates by name.
  const keys = Object.keys(env).filter((key) => (platform === "win32" ? key.toUpperCase() === "PATH" : key === "PATH")).sort();
  if (!keys.length) return [];
  const { path, dropped } = safePath(env[keys[0]], { platform, root });
  for (const key of keys) delete env[key];
  // An empty PATH means the current folder on POSIX: none at all gives the system default.
  if (path) env.PATH = path;
  return dropped;
}

// The home folder of the account, not of HOME or USERPROFILE: a repo's tooling can set those.
export function accountHome() {
  try {
    return userInfo().homedir;
  } catch {
    return homedir(); // an account without a passwd entry
  }
}

// The repo whose PATH entries are ignored, or null: the outermost git root around `root` that does not
// hold the home folder. A repo that holds it (the home itself, or above it) is the user's own, and
// dropping it would drop every tool they installed there.
export function guardedRoot(root, home = accountHome()) {
  if (!root || inside(root, home)) return null;
  let out = resolve(root);
  for (let dir = dirname(out); dir !== dirname(dir) && !inside(dir, home); dir = dirname(dir)) {
    if (present(join(dir, ".git"))) out = dir;
  }
  return out;
}

// Says which PATH entries the CLI ignores, so that a tool that is then not found is no surprise.
export function noteDropped(ctx) {
  if (ctx.dropped.length) ctx.log(`Ignored PATH entries (relative, or inside this repo): ${ctx.dropped.map(shown).join(", ")}`);
}

const MAX_GIT_FILE = 8192;

// The first line of a small file of a repo (.git, commondir, gitdir). Type and size are checked first: a
// FIFO would block, and a huge file is not git's.
function gitLine(path) {
  const st = statSync(path);
  if (!st.isFile() || st.size > MAX_GIT_FILE) throw new Error(`not a git file: ${path}`);
  return readFileSync(path, "utf8").split("\n", 1)[0].trim();
}

// The repo's git folder. In a worktree or submodule .git is a file that names it.
export function gitDir(root) {
  const dir = join(root, ".git");
  if (!lstatSync(dir).isFile()) return dir;
  const line = gitLine(dir);
  if (!line.startsWith("gitdir:")) throw new Error(`not a gitdir file: ${dir}`);
  const target = resolve(root, line.slice("gitdir:".length).trim());
  if (reachesNetwork(target) && !reachesNetwork(root)) throw new Error(`git folder on another machine: ${dir}`);
  return target;
}

// The git root of the folder `start`, else `start` itself.
export function repoTop(start) {
  const from = resolve(start);
  let dir = from;
  for (let i = 0; i < 64; i++) {
    if (present(join(dir, ".git"))) return dir;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return from;
}

// \\server, //server, \\?\UNC\ and \\.\ : another machine or a device, by its name alone.
const onNetwork = (p) => /^[\\/]{2}/.test(p);

const MAX_LINKS = 40;

// Whether a path is, or leads through a link to, another machine or a device. It reads the text of each link
// on the way and follows none, so that host is not contacted. In doubt (too many links, a part that cannot be
// read) yes. A mapped drive has no link to read: it counts as local.
export function reachesNetwork(path) {
  const away = (p) => onNetwork(p) || /^[\\/]\?\?[\\/]/.test(p);
  const full = resolve(path);
  if (away(path) || away(full)) return true;
  let at = parse(full).root; // what is known to be real and local
  let parts = full.slice(at.length).split(sep);
  let links = 0;
  let inside = null; // Windows: what the last absolute link leads to
  while (parts.length) {
    const part = parts.shift();
    if (!part || part === ".") continue;
    if (part === "..") {
      at = dirname(at);
      continue;
    }
    const next = join(at, part);
    let target;
    try {
      target = lstatSync(next).isSymbolicLink() ? readlinkSync(next) : null;
    } catch (error) {
      return !["ENOENT", "ENOTDIR"].includes(error.code);
    }
    if (target === null) {
      at = next;
      continue;
    }
    if (away(target) || ++links > MAX_LINKS) return true;
    // Windows takes "x\\.." out of a target by name; elsewhere it is the parent of what x leads to.
    if (process.platform === "win32") {
      const absolute = isAbsolute(target);
      target = resolve(at, target);
      if (absolute) inside = target;
      // Windows counts ".." from where that link stands, not from what it leads to.
      else if (inside && relative(inside, target).split(sep)[0] === "..") return true;
    }
    if (isAbsolute(target)) at = parse(target).root;
    parts = [...(isAbsolute(target) ? target.slice(at.length) : target).split(sep), ...parts];
  }
  return false;
}

const nameKey = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));

// Never asks the network for a name.
export const realPath = (p) => {
  if (onNetwork(p)) return p;
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
};
const samePath = (a, b) => nameKey(realPath(a)) === nameKey(realPath(b));

// The main repo of the linked git worktree at `root`, or null. Read from its `.git` file and commondir
// without running git, and accepted only if the main repo's .git/worktrees/<name>/gitdir names this
// worktree. A submodule has no commondir and a nested repo has a .git folder: each is its own project.
export function mainRepo(root) {
  try {
    const dotGit = join(root, ".git");
    if (!lstatSync(dotGit).isFile()) return null;
    // Paths a repo wrote: never follow one to another machine.
    const near = (path) => {
      if (reachesNetwork(path) && !reachesNetwork(resolve(root))) throw new Error("network path");
      return path;
    };
    const named = (dir, file) => near(resolve(dir, gitLine(near(join(dir, file)))));
    const entry = near(gitDir(root));
    const common = named(entry, "commondir");
    if (basename(common) !== ".git" || !samePath(dirname(entry), near(join(common, "worktrees")))) return null;
    return samePath(named(entry, "gitdir"), dotGit) ? dirname(common) : null;
  } catch {
    return null;
  }
}

// A name that can mean another folder than the one it shows: a relative one and /proc/ follow the
// process (a repo's `../store` or /proc/self/cwd), and a control character breaks the line it is printed in.
const unplain = (dir) => !isAbsolute(dir) || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(dir) || /^\/+proc(\/|$)/.test(posix.normalize(dir));

// Whether the log folder `dir` is not one the user chose, for a chat in one of `chats`. A repository can
// ship its own data folder and point AGENTS_CREW_LOG_DIR, HOME or USERPROFILE at it. Foreign: a path
// that is not absolute (also from a relative HOME), has control characters or goes through /proc/; a
// network or device path (refused before any stat or open); and a folder inside the git repo of a chat
// folder (also the main repo of a worktree) or, without .git, inside the chat folder itself; never
// counted: a folder that holds `home`. The account's default folder is always the user's. Known limit:
// an absolute folder outside those is accepted, so without .git one beside the chat's folder passes.
export function foreignDir(dir, chats, home) {
  const own = join(home, ".agents-crew");
  if (isAbsolute(dir) && nameKey(dir) === nameKey(own)) return false;
  if (unplain(dir) || onNetwork(dir) || onNetwork(resolve(dir))) return true;
  return chats.some((cwd) => {
    const top = repoTop(cwd);
    return [top, resolve(cwd), mainRepo(top)].some((folder) => {
      const guarded = folder && guardedRoot(folder, home);
      return !!guarded && inside(guarded, resolve(dir));
    });
  });
}

// Whether codegraph.json asks CodeGraph to look into ignored folders. In doubt, yes.
function includesIgnored(repo) {
  const file = join(repo, "codegraph.json");
  if (entry(file)?.isSymbolicLink()) return true; // never followed
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return error.code !== "ENOENT";
  }
  try {
    return JSON.parse(text)?.includeIgnored !== undefined;
  } catch {
    return true;
  }
}

// The local git settings that cannot start a program, by name. Anything else in a repo's own config is a
// reason not to run git there for the user.
const ALLOWED = {
  core: "repositoryformatversion filemode bare logallrefupdates symlinks ignorecase precomposeunicode protecthfs protectntfs autocrlf eol safecrlf longpaths hidedotfiles untrackedcache fscache preloadindex quotepath commentchar whitespace compression loosecompression splitindex sharedrepository excludesfile attributesfile abbrev bigfilethreshold checkstat trustctime fsync fsyncmethod multipackindex commitgraph sparsecheckout sparsecheckoutcone notesref hookspath",
  extensions: "worktreeconfig objectformat compatobjectformat refstorage relativeworktrees partialclone preciousobjects noop",
  pull: "rebase ff",
  push: "default autosetupremote followtags",
  rebase: "autostash autosquash updaterefs",
  merge: "ff conflictstyle autostash",
  fetch: "prune prunetags recursesubmodules parallel writecommitgraph",
  commit: "gpgsign verbose",
  tag: "gpgsign sort",
  gpg: "format",
  blame: "ignorerevsfile",
  http: "proxy postbuffer version",
  https: "proxy",
  log: "date decorate",
  format: "pretty",
  column: "ui",
  init: "defaultbranch",
  index: "version sparse threads",
  feature: "manyfiles experimental",
  pack: "usesparse",
  maintenance: "auto strategy",
  gc: "auto autodetach",
  diff: "renames algorithm",
  worktree: "guessremote",
  lfs: "repositoryformatversion url pushurl fetchinclude fetchexclude locksverify",
  credential: "username",
  submodule: "active recurse alternatelocation alternateerrorstrategy",
  branch: "autosetuprebase autosetupmerge sort",
  remote: "pushdefault",
};
// Sections whose every setting is data.
const DATA = /^(user|author|committer|color|gui|advice|i18n|status|versionsort|rerere|gitflow)$/;
// Settings of one remote, submodule, and so on: section.<name>.variable
const NAMED = {
  remote: "url fetch push pushurl gh-resolved tagopt prune prunetags mirror skipdefaultupdate promisor partialclonefilter lfsurl lfspushurl",
  submodule: "url active branch ignore fetchrecursesubmodules update",
  lfs: "access locksverify",
  credential: "username provider",
  http: "extraheader sslcainfo sslverify",
  maintenance: "enabled schedule",
};
// The values that `git lfs install` writes.
const LFS = {
  clean: /^git-lfs clean -- %f$/,
  smudge: /^git-lfs smudge( --skip)? -- %f$/,
  process: /^git-lfs filter-process( --skip)?$/,
  required: /^(true|false)$/i,
};
const BOOLEAN = /^(true|false|yes|no|on|off|0|1|)$/i;

const lists = (table, section, variable) => table[section]?.split(" ").includes(variable) === true;

// Settings that name a file or folder git reads. A network or device path would be reached for.
const PATHS = /^(core\.(excludesfile|attributesfile|hookspath)|blame\.ignorerevsfile)$/;

// Hooks of the repo's own settings stay in the repo (husky's .husky/_) or its own git folder.
function hooksInRepo(value, repo) {
  if (/^(~|%\()/.test(value)) return false;
  const dir = resolve(repo, value);
  try {
    return inside(repo, dir) || inside(gitDir(repo), dir);
  } catch {
    return false;
  }
}

// true when the repo may set `key` (as git prints it) to `value`.
function harmless(key, value, repo) {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  const section = key.slice(0, first);
  const variable = key.slice(last + 1);
  const name = first === last ? null : key.slice(first + 1, last);
  if (DATA.test(section)) return true;
  // Before anything looks at the path.
  if (PATHS.test(key) && /^[\\/]{2}/.test(value)) return false;
  if (key === "core.hookspath") return hooksInRepo(value, repo);
  if (section === "filter") return name === "lfs" && LFS[variable]?.test(value) === true;
  if (name === null) {
    // A command there is a program; true and false are git's own monitor.
    if (key === "core.fsmonitor") return BOOLEAN.test(value);
    // Only the folder itself, as git writes it for a submodule: elsewhere git would work in other files.
    if (key === "core.worktree") {
      try {
        return realKey(resolve(gitDir(repo), value)) === realKey(repo);
      } catch {
        return false;
      }
    }
    return lists(ALLOWED, section, variable);
  }
  if (section === "branch") return variable !== "mergeoptions";
  // Extensions and transfer agents of git-lfs are programs.
  if (section === "lfs" && /^(extension|customtransfer)\./.test(name)) return false;
  // "helper::address" runs git-remote-helper.
  if (section === "remote" && /url$/.test(variable) && /^[\w+.-]+::/.test(value)) return false;
  if (key.startsWith("submodule.") && variable === "update" && value.startsWith("!")) return false;
  return lists(NAMED, section, variable);
}

// Why git commands in the repo could run a program that the repo itself brings, or null. An unpacked or
// copied folder has its own .git. Only commands that run nothing are used to look: config, rev-parse and
// ls-files. Submodules and repos nested in the work tree count too: CodeGraph runs git in them. A check
// that fails or takes longer than `limit` is a reason too.
export function gitConfigProblem(root, git, env = process.env, { limit = 30_000 } = {}) {
  // CodeGraph's npm launcher also starts tar, to fetch a missing bundle.
  const program = programHere(root, ["git", "tar"]);
  if (program) return program;
  if (!git) return null; // CodeGraph cannot run git either.
  const clean = { ...env, GIT_NO_LAZY_FETCH: "1" };
  for (const key of Object.keys(clean)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR)$/i.test(key)) delete clean[key];
  const deadline = Date.now() + limit;
  const call = (cwd, args) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) return { status: null };
    return spawnSync(git, args, { cwd, env: clean, encoding: "utf8", windowsHide: true, timeout, maxBuffer: 256 * 1024 * 1024 });
  };
  try {
    const todo = [root];
    for (const repo of todo) {
      const problem = repoProblem(root, repo, call, todo);
      if (problem) return `${repo === root ? "" : `${relative(root, repo)}: `}${problem}`;
    }
    return null;
  } catch (error) {
    return `the git config cannot be checked (${error.code ?? error.message})`;
  }
}

// One repo's own problem, or null. Adds the repos found inside it to `todo`.
function repoProblem(root, repo, call, todo) {
  const program = programHere(repo);
  if (program) return program;
  const res = call(repo, ["config", "--show-scope", "-z", "--list"]);
  if (res.status !== 0) return "git cannot read the config";
  const tokens = res.stdout.split("\0");
  let localHooks = false;
  let ownHooks = false;
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const at = tokens[i + 1].indexOf("\n");
    // A key without "=" means true.
    const key = at < 0 ? tokens[i + 1] : tokens[i + 1].slice(0, at);
    const value = at < 0 ? "true" : tokens[i + 1].slice(at + 1);
    const local = tokens[i] === "local" || tokens[i] === "worktree";
    if (key === "core.hookspath") local ? (localHooks = true) : (ownHooks = true);
    if (local && !harmless(key, value, repo)) return `local setting ${key} could run a program`;
  }
  // A .git folder without HEAD is no repository: git has nothing of it to run.
  const dot = join(repo, ".git");
  const empty = statSync(dot).isDirectory() && !existsSync(join(dot, "HEAD"));
  if (!empty) {
    // git status writes the index, and that runs this hook. Only the user's own hooks folder is fine.
    const hook = call(repo, ["rev-parse", "--git-path", "hooks/post-index-change"]);
    if (hook.status !== 0) return "git cannot find the hooks folder";
    const file = resolve(repo, hook.stdout.replace(/\r?\n$/, ""));
    if ([file, `${file}.exe`].some((f) => existsSync(f)) && !(ownHooks && !localHooks && !inside(root, file))) {
      return "the post-index-change hook runs a program";
    }
  }
  const nested = [call(repo, ["ls-files", "-z", "--stage", "--others", "--exclude-standard"])];
  // CodeGraph looks into ignored folders only when codegraph.json asks for it, and the root's file counts
  // for nested repos too.
  if (includesIgnored(root) || includesIgnored(repo)) nested.push(call(repo, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard"]));
  if (nested.some((r) => r.status !== 0)) return empty ? null : "git cannot list the files";
  for (const line of nested.flatMap((r) => r.stdout.split("\0"))) {
    // A submodule (mode 160000), or a folder that git does not look into.
    const staged = /^(\d{6}) [0-9a-f]+ \d\t/.exec(line);
    const path = staged ? (staged[1] === "160000" ? line.slice(staged[0].length) : null) : line.endsWith("/") ? line : null;
    if (path === null) continue;
    const dir = resolve(repo, path);
    if (todo.includes(dir) || !under(resolve(root), dir)) continue;
    const nestedGit = entry(join(dir, ".git"));
    if (nestedGit?.isSymbolicLink()) return "a nested .git is a link";
    if (nestedGit) todo.push(dir);
  }
  return null;
}

// Text for one line of a terminal: a path can hold control characters.
export const shown = (text) => String(text).replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, "?");

// Colours (SGR) stay; every other escape sequence and control character goes.
const UNSAFE = /(\x1b\[[0-9;:]*m)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[\s\S]?|[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f-\x9f]/g;
// A sequence cut off at the end of a chunk.
const PARTIAL = /\x1b(\[[0-?]*[ -/]*|\][^\x07\x1b]*\x1b?)?$/;

// A filter for one output stream of a tool: text in, what may be echoed out.
export function echoFilter() {
  const decoder = new TextDecoder();
  let held = "";
  return (chunk) => {
    let text = held + decoder.decode(chunk, { stream: true });
    const cut = PARTIAL.exec(text);
    held = cut && cut[0].length < 256 ? cut[0] : "";
    if (held) text = text.slice(0, -held.length);
    return text.replace(UNSAFE, (_, colour) => colour ?? "");
  };
}
