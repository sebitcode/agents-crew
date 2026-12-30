// The images, videos, sounds and texts of a repo, and the images of a chat. The repo is untrusted: its
// links are never followed, its git settings are checked before git runs, and names that look like a
// secret are neither listed nor opened. Read only. No dependencies.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream, lstatSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { findOnPath, gitRoot, unsafeRoot } from "../hooks/lib.mjs";
import { IMAGE_REF_RE, extractImage, foldText, validTranscript } from "./backup.mjs";
import { isNetworkPath } from "./preview.mjs";
import { groupOptions, killTree } from "./child-tree.mjs";
import { gitDir, gitSafeEnv, guardedRoot, inside, present, shown } from "./safety.mjs";

const PLAIN = "text/plain; charset=utf-8";
// type -> extension -> MIME type. HTML is never an asset.
export const ASSET_MIME = {
  image: {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
    avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon", svg: "image/svg+xml",
  },
  video: { mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", m4v: "video/mp4", ogv: "video/ogg" },
  audio: { mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", flac: "audio/flac", opus: "audio/ogg" },
  text: { md: PLAIN, txt: PLAIN, json: PLAIN, csv: PLAIN },
};
export const ASSET_TYPES = Object.keys(ASSET_MIME);
export const ASSET_SORTS = ["date", "size"];
export const DEFAULT_LIMIT = 60;
export const MAX_ASSETS = 5000;
export const LIST_TIMEOUT_MS = 10_000;
export const MAX_LIST_BYTES = 64 * 1024 * 1024;
export const LIST_CACHE_MS = 15_000;
export const MAX_CHAT_IMAGES = 200;
export const MAX_CHAT_BYTES = 200 * 1024 * 1024;
const MAX_PATH = 4096;
const STAT_BATCH = 64;
const MAX_CHAT_PATHS = 5000; // paths of one chat that are looked up on disk

const BY_EXT = new Map(ASSET_TYPES.flatMap((type) => Object.entries(ASSET_MIME[type]).map(([ext, mime]) => [`.${ext}`, { type, mime }])));
const kindOf = (path) => BY_EXT.get(extname(path).toLowerCase());

const fail = (code, message, cause) => Object.assign(new Error(message, { cause }), { code });

// ---- Names ----

const DEVICE = /^(con|prn|aux|nul|clock\$|conin\$|conout\$|(com|lpt)[\d¹²³])\s*(\.|$)/i;
// The rules of every system apply on every system: a name that Windows reads as another file is refused.
const badSegment = (s) => s === "" || /[. ]$/.test(s) || /~\d/.test(s) || DEVICE.test(s);
const badPath = (path) =>
  typeof path !== "string" || path.length > MAX_PATH || /[\\:\p{Cc}]/u.test(path) || path.split("/").some(badSegment);

const SECRET_NAMES = new Set([".git", ".ssh", ".aws", ".gnupg", ".kube", ".npmrc", ".netrc", ".pypirc", ".htpasswd"]);
const SECRET_EXTENSIONS = new Set("pem key p12 pfx jks keystore ppk asc gpg kdbx crt cer der".split(" "));
// "tokens" is not here: design tokens are no secret.
const SECRET_WORDS = new Set("secret secrets credential credentials password passwords passwd token private".split(" "));
const SSH_KEY = /(^|[^a-z])id_(rsa|dsa|ecdsa|ed25519)/;

// In a data file these also speak of keys and sign-ins. Not in notes or media: auth.md and key-visual.png stay.
const DATA_FILE = /\.(json|txt|csv)$/i;
const DATA_SECRET_WORDS = new Set("key keys apikey jwt bearer mnemonic cookie cookies auth wallet recovery".split(" "));

// apiToken and APIToken are two words, PassWord is also one.
function wordsOf(name) {
  const camel = name.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2");
  return `${name} ${camel}`.toLowerCase().split(/\P{L}+/u);
}

function secretSegment(segment) {
  const name = segment.toLowerCase();
  if (name.startsWith(".env") || SECRET_NAMES.has(name) || SSH_KEY.test(name)) return true;
  // Every extension counts: server.key.txt is a key too.
  if (name.split(".").slice(1).some((ext) => SECRET_EXTENSIONS.has(ext))) return true;
  return wordsOf(segment).some((word) => SECRET_WORDS.has(word));
}

const secretData = (name) =>
  DATA_FILE.test(name) && wordsOf(name).some((word, i, words) => DATA_SECRET_WORDS.has(word) || (word === "service" && words[i + 1] === "account"));

// The words of a data file count for its own name only: auth/package.json stays.
function isSecret(path) {
  const segments = path.split("/");
  return segments.some(secretSegment) || secretData(segments.at(-1));
}

// ---- One asset ----

// The root as an absolute path. A network path is refused by its name, before anything looks at it.
function localRoot(root) {
  if (typeof root !== "string" || !root || isNetworkPath(root) || isNetworkPath(resolve(root))) {
    throw fail("BAD_PATH", "the repo must not be a network or device path");
  }
  return resolve(root);
}

const diskError = (error) =>
  error.code === "ELOOP" ? fail("BAD_PATH", "the path goes through a link", error) : fail("NOT_FOUND", "no such file, or it cannot be read", error);

// macOS can store an accented name in its decomposed form.
const sameName = (a, b) => a === b || (process.platform === "darwin" && a.normalize("NFC") === b.normalize("NFC"));

// Each real path must be the one that was asked for: a link, or another case of a letter, is another path.
async function assertReal(file) {
  const real = await realpath(file).catch((error) => {
    throw diskError(error);
  });
  if (!sameName(real, file)) throw fail("NOT_FOUND", "no file of exactly this name");
}

// Checks the name and every folder on the way. Returns the absolute file, its lstat and its kind.
async function check(root, path) {
  const from = localRoot(root);
  if (badPath(path)) throw fail("BAD_PATH", "the path must be relative to the repo, with plain names and /");
  if (isSecret(path)) throw fail("HIDDEN", "the name looks like a secret");
  const kind = kindOf(path);
  if (!kind) throw fail("NOT_ASSET", "not an image, video, audio or text file");
  let file;
  let at;
  try {
    file = await realpath(from);
    const segments = path.split("/");
    for (const [i, segment] of segments.entries()) {
      file = join(file, segment);
      at = await lstat(file, { bigint: true });
      if (at.isSymbolicLink()) throw fail("BAD_PATH", "the path goes through a link");
      if (i < segments.length - 1 && !at.isDirectory()) throw fail("NOT_FOUND", "no such file");
    }
  } catch (error) {
    throw ["BAD_PATH", "NOT_FOUND"].includes(error.code) ? error : diskError(error);
  }
  if (!at.isFile()) throw fail("NOT_ASSET", "not a regular file");
  if (at.nlink > 1n) throw hardLink();
  await assertReal(file);
  return { file, at, kind };
}

// A second name of a file can lead to one outside the repo, and nothing tells which name came first.
const hardLink = () => fail("BAD_PATH", "the file has a hard link");

// Some Node versions give the volume number of Windows in 64 bits for a path and in 32 for a handle.
const volume = (dev) => (process.platform === "win32" ? BigInt.asUintN(32, dev) : dev);
const sameFile = (a, b) => a.ino === b.ino && volume(a.dev) === volume(b.dev);

// Opens an asset for reading: { handle, size, mtime, type, mime, name }. The caller closes the handle.
// Error codes: BAD_PATH, NOT_FOUND, HIDDEN, NOT_ASSET.
export async function openAsset(root, path) {
  const { file, at, kind } = await check(root, path);
  // O_NONBLOCK: a FIFO put there since the check must not hang the open.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(file, flags).catch((error) => {
    throw diskError(error);
  });
  try {
    const now = await handle.stat({ bigint: true });
    if (!now.isFile() || !sameFile(at, now)) throw fail("NOT_FOUND", "the file changed while it was opened");
    if (now.nlink > 1n) throw hardLink();
    await assertReal(file);
    return { handle, size: Number(now.size), mtime: Number(now.mtimeMs), type: kind.type, mime: kind.mime, name: basename(file) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// The absolute folder of an asset, after the same checks as openAsset, with the same error codes.
export async function resolveFolder(root, path) {
  return dirname((await check(root, path)).file);
}

// ---- List ----

// gitConfigProblem waits for several git runs, so it gets its own thread: a server goes on answering.
function configProblem(root, git, env) {
  const code = `const { parentPort, workerData: d } = require("node:worker_threads");
    import(d.safety).then((m) => parentPort.postMessage(m.gitConfigProblem(d.root, d.git, d.env, { limit: d.limit })));`;
  const workerData = { safety: new URL("./safety.mjs", import.meta.url).href, root, git, env, limit: LIST_TIMEOUT_MS };
  return new Promise((done, reject) => {
    new Worker(code, { eval: true, execArgv: [], workerData })
      .on("message", done)
      .on("error", reject)
      .on("exit", () => reject(new Error("the git config check gave no answer"))); // no effect after a message
  });
}

// The names git lists, and whether a limit cut the list short.
function gitFiles(git, root, env) {
  const args = ["-C", root, "-c", "core.excludesFile=", "-c", "core.attributesFile=", "ls-files", "-z", "--cached", "--others", "--exclude-standard"];
  return new Promise((done, reject) => {
    const child = spawn(git, args, { cwd: dirname(git), env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...groupOptions });
    const chunks = [];
    let size = 0;
    let cut = false;
    let stderr = "";
    const stop = () => {
      cut = true;
      killTree(child); // git.exe on PATH can be a wrapper with a child of its own
    };
    const timer = setTimeout(stop, LIST_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      if (cut) return;
      size += chunk.length;
      if (size > MAX_LIST_BYTES) return stop();
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(0, 500)));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(fail("GIT_FAILED", "git could not start", error));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 && !cut) return reject(fail("GIT_FAILED", `git cannot list the files: ${shown(stderr.trim())}`));
      // What follows the last NUL is empty, or a name that was cut.
      done({ names: new Set(Buffer.concat(chunks).toString("utf8").split("\0").slice(0, -1)), cut });
    });
  });
}

export function assertRepo(root) {
  let link;
  try {
    link = lstatSync(join(root, ".git")).isSymbolicLink();
    if (!link && !present(join(gitDir(root), "HEAD"))) throw new Error("no HEAD");
  } catch (error) {
    throw fail("NO_GIT", "not a git repo", error);
  }
  if (link) throw fail("GIT_REFUSED", "git does not run here: .git is a link");
}

async function scan(root, realRoot) {
  assertRepo(root);
  const env = gitSafeEnv(process.env, process.platform, { root: guardedRoot(root) });
  // Variables that would point git at another repo.
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX)$/i.test(key)) delete env[key];
  }
  const git = findOnPath("git", { PATH: env.PATH, PATHEXT: ".EXE;.COM" }); // what spawn starts without a shell
  if (!git || inside(root, git)) throw fail("GIT_FAILED", "git is not on PATH");
  const problem = await configProblem(root, git, env);
  if (problem) throw fail("GIT_REFUSED", `git does not run here: ${shown(problem)}`);

  const { names, cut } = await gitFiles(git, root, env);
  const wanted = [];
  let hidden = 0;
  for (const path of names) {
    if (path.endsWith("/")) continue; // a nested repo
    if (isSecret(path)) hidden++;
    else if (kindOf(path) && !badPath(path)) wanted.push(path);
  }

  // git can list a file behind a folder that is a link by now.
  const folders = new Map([[".", Promise.resolve(true)]]);
  const isFolder = (path) => {
    if (!folders.has(path)) {
      folders.set(path, isFolder(dirname(path)).then(async (ok) => ok && (await lstat(join(realRoot, path))).isDirectory()).catch(() => false));
    }
    return folders.get(path);
  };
  const item = async (path) => {
    if (!(await isFolder(dirname(path)))) return null;
    const at = await lstat(join(realRoot, path)).catch(() => null);
    if (!at?.isFile()) return null;
    if (at.nlink > 1) {
      hidden++;
      return null;
    }
    return { path, type: kindOf(path).type, size: at.size, mtime: Math.floor(at.mtimeMs) };
  };
  const items = [];
  // One more than the limit shows that there are more.
  for (let i = 0; i < wanted.length && items.length <= MAX_ASSETS; i += STAT_BATCH) {
    items.push(...(await Promise.all(wanted.slice(i, i + STAT_BATCH).map(item))).filter(Boolean));
  }
  const truncated = cut || items.length > MAX_ASSETS;
  return { items: items.slice(0, MAX_ASSETS), hidden, truncated };
}

const scans = new Map(); // real root -> { until, result }: until is Infinity while git runs

async function cachedScan(root) {
  const from = localRoot(root);
  const key = await realpath(from).catch((error) => {
    throw fail("NO_GIT", "not a git repo", error);
  });
  for (const [k, scanned] of scans) if (scanned.until <= Date.now()) scans.delete(k);
  let entry = scans.get(key);
  if (!entry) {
    entry = { until: Infinity, result: scan(from, key) };
    scans.set(key, entry);
    entry.result.then(() => (entry.until = Date.now() + LIST_CACHE_MS), () => scans.delete(key));
  }
  return entry.result;
}

const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const ORDER = { date: (a, b) => b.mtime - a.mtime || byPath(a, b), size: (a, b) => b.size - a.size || byPath(a, b) };

// One page of the assets that git tracks or does not ignore: { items: [{ path, type, size, mtime }], folders,
// total, hidden, truncated }. The folder "." means the files directly in the root, any other one also holds
// those below it. mtime is in whole milliseconds. total counts after the filters; folders and hidden are those of the whole repo.
// Error codes: NO_GIT, BAD_PATH (network path), GIT_REFUSED (the repo's git settings could run a program)
// and GIT_FAILED.
export async function listAssets(root, { type, folder, q, sort = "date", offset = 0, limit = DEFAULT_LIMIT } = {}) {
  const { items, hidden, truncated } = await cachedScan(root);
  const needle = foldText(q ?? "").trim();
  const inFolder = (path) => !folder || (folder === "." ? dirname(path) === "." : path.startsWith(`${folder}/`));
  const found = items.filter((item) =>
    (!type || item.type === type) && inFolder(item.path) && (!needle || foldText(item.path).includes(needle)));
  found.sort(ORDER[sort] ?? ORDER.date);
  const folders = [...new Set(items.map((item) => dirname(item.path)))].sort();
  return { items: found.slice(offset, offset + limit).map((item) => ({ ...item })), folders, total: found.length, hidden, truncated };
}

// ---- Images of a chat ----

const FILE_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
const isImage = (path) => kindOf(path)?.type === "image";
const lastName = (path) => shown(path.split(/[\\/]/).pop()).slice(0, 200);
const asList = (value) => (Array.isArray(value) ? value : []);

// The transcripts of the chat's subagents, newest first: <folder>/<session>/subagents/*.jsonl
async function subagentTranscripts(main) {
  const dir = join(main.slice(0, -extname(main).length), "subagents");
  const names = await readdir(dir).catch(() => []);
  return names.map((name) => validTranscript(join(dir, name), dir)).filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// Lines as buffers, split at "\n" only: a ref counts lines the same way. Reads the bytes [from, to).
async function* fileLines(path, to, from = 0) {
  if (from >= to) return;
  let rest = [];
  for await (const chunk of createReadStream(path, { start: from, end: to - 1, highWaterMark: 1024 * 1024 })) {
    let start = 0;
    for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, start)) {
      yield Buffer.concat([...rest, chunk.subarray(start, nl)]);
      rest = [];
      start = nl + 1;
    }
    rest.push(chunk.subarray(start));
  }
  yield Buffer.concat(rest);
}

// Where the newest `maxBytes` of a file start, at the start of a line, and how many lines come before: a ref
// counts from the start of the file. The older part is only scanned for line ends.
async function newestPart(path, size, maxBytes) {
  const first = size - maxBytes;
  let line = 0;
  let at = 0;
  if (first <= 0) return { from: 0, line };
  for await (const chunk of createReadStream(path, { end: size - 1, highWaterMark: 1024 * 1024 })) {
    for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, nl + 1)) {
      line++;
      if (at + nl + 1 >= first) return { from: at + nl + 1, line };
    }
    at += chunk.length;
  }
  return { from: size, line }; // the last line alone is over the limit
}

// Words and quoted texts with an image extension.
function imagePaths(text) {
  const plain = text.replace(/\x1b\[[0-9;]*m/g, "");
  const quoted = [...plain.matchAll(/"([^"\n]{1,1024})"|'([^'\n]{1,1024})'/g)].map((m) => m[1] ?? m[2]);
  const words = plain.split(/[\s"'`<>|;&()=,[\]{}]+/).map((word) => word.replace(/[:.!?]+$/, ""));
  return [...quoted, ...words].filter((path) => path.length <= MAX_PATH && isImage(path));
}

const resultText = (content) =>
  typeof content === "string" ? content : asList(content).map((block) => (typeof block?.text === "string" ? block.text : "")).join("\n");

// The path in the repo of a path that a tool was given, or null. By name only: openAsset looks at the disk.
function repoPath(root, cwd, path) {
  // Git Bash writes C:\x as /c/x.
  const given = process.platform === "win32" ? path.replace(/^\/([a-z])\//i, "$1:/") : path;
  if (!root || isNetworkPath(given)) return null;
  const rel = relative(root, resolve(cwd, given)).split(sep).join("/");
  // Claude keeps pasted images there, which matters when the home folder is the repo.
  return badPath(rel) || rel.split("/").includes("image-cache") ? null : rel;
}

const workFolder = (cwd) => typeof cwd === "string" && isAbsolute(cwd) && !isNetworkPath(cwd);

// Adds the images of one transcript to `chat`. withRefs: only a line of the main transcript has a ref.
async function readChat(chat, { path, size }, withRefs) {
  const calls = new Map(); // tool_use id -> { shell, file }
  let cwd = null;
  let at = 0;
  const part = await newestPart(path, size, chat.bytes);
  let n = part.line - 1;
  const addPath = (given) => {
    const rel = repoPath(chat.root, cwd, given);
    if (rel) chat.files.set(rel, { rel, name: lastName(rel), at: Math.max(at, chat.files.get(rel)?.at ?? 0), seq: chat.seq++ });
  };
  const addBlock = (line, ref, given) => {
    if (!withRefs || !IMAGE_REF_RE.test(ref)) return;
    let data;
    try {
      ({ data } = extractImage(line, ref.replace(/^\d+/, "0")));
    } catch {
      return; // a type or size that extractImage never gives
    }
    const hash = createHash("sha256").update(data).digest("hex");
    if (!given && !chat.pasted.has(hash)) chat.pasted.set(hash, `Pasted ${chat.pasted.size + 1}`);
    const rel = given ? repoPath(chat.root, cwd, given) : null;
    if (rel) chat.refs.set(rel, ref);
    chat.shots.push({ rel, ref, hash, name: given ? lastName(given) : chat.pasted.get(hash), at, seq: chat.seq++ });
  };

  for await (const line of fileLines(path, size, part.from)) {
    n++;
    let entry;
    try {
      entry = JSON.parse(line.toString("utf8"));
    } catch {
      continue;
    }
    if (workFolder(entry?.cwd)) cwd = entry.cwd;
    at = Date.parse(entry?.timestamp) || at;
    for (const [i, block] of asList(entry?.message?.content).entries()) {
      if (block?.type === "image") addBlock(line, `${n}.${i}`);
      if (block?.type === "tool_use") {
        const { name, input } = block;
        const file = FILE_TOOLS.has(name) && typeof input?.file_path === "string" && isImage(input.file_path) ? input.file_path : null;
        const shell = SHELL_TOOLS.has(name);
        if (file) addPath(file);
        if (shell && typeof input?.command === "string") imagePaths(input.command).forEach(addPath);
        if (file || shell) calls.set(block.id, { shell, file });
      }
      if (block?.type === "tool_result") {
        const call = calls.get(block.tool_use_id);
        asList(block.content).forEach((sub, j) => sub?.type === "image" && addBlock(line, `${n}.${i}.${j}`, call?.file));
        if (call?.shell) imagePaths(resultText(block.content)).forEach(addPath);
      }
    }
  }
  chat.bytes -= Math.min(size, chat.bytes);
}

const accepted = async (root, path) => {
  try {
    await (await openAsset(root, path)).handle.close();
    return true;
  } catch {
    return false;
  }
};

// The git root of the first cwd of these transcripts that has one, or null.
// Each distinct cwd is looked up once: a transcript can switch between two of them on every line.
const MAX_CWDS = 50;
const LINES_PER_TURN = 500;

async function firstRoot(files) {
  const seen = new Set();
  let lines = 0;
  let bytes = MAX_CHAT_BYTES;
  for (const { path, size } of files) {
    if (bytes <= 0) break;
    for await (const line of fileLines(path, Math.min(size, bytes))) {
      if (++lines % LINES_PER_TURN === 0) await nextTurn();
      let entry;
      try {
        entry = JSON.parse(line.toString("utf8"));
      } catch {
        continue;
      }
      const cwd = entry?.cwd;
      if (seen.has(cwd) || !workFolder(cwd)) continue;
      seen.add(cwd);
      const root = gitRoot(cwd);
      // A home folder or drive that is a repo (dotfiles) is never the repo of a chat.
      if (root && !unsafeRoot(root)) return root;
      if (seen.size === MAX_CWDS) return null;
    }
    bytes -= Math.min(size, bytes);
  }
  return null;
}

function mainTranscript(transcriptPath) {
  const main = isNetworkPath(transcriptPath) ? null : validTranscript(transcriptPath);
  if (!main) throw fail("NOT_FOUND", "no such transcript");
  return main;
}

// The folder that the paths of chatImages are relative to, or null. Error code: NOT_FOUND.
export async function chatRoot(transcriptPath) {
  const main = mainTranscript(transcriptPath);
  return firstRoot([main, ...(await subagentTranscripts(main.path))]);
}

// The images of a chat and its subagents, newest first: [{ name, path?, ref? }]. path is relative to the git
// root of the chat's first cwd. ref is for extractImage on the main transcript, so an image block of a
// subagent counts only through its path. Of more than maxBytes of transcripts only the newest are read.
// Error code: NOT_FOUND (no such transcript).
export async function chatImages(transcriptPath, maxBytes = MAX_CHAT_BYTES) {
  const main = mainTranscript(transcriptPath);
  const subagents = await subagentTranscripts(main.path);
  const chat = {
    root: await firstRoot([main, ...subagents]),
    bytes: maxBytes, // left to read
    seq: 0,
    files: new Map(), // path in the repo -> its newest mention
    shots: [], // image blocks of the main transcript
    refs: new Map(), // path in the repo -> ref of its newest block
    pasted: new Map(), // hash -> "Pasted <n>"
  };
  await readChat(chat, main, true);
  for (const file of subagents) {
    if (chat.bytes > 0) await readChat(chat, file, false);
  }

  const out = [];
  const seen = new Set();
  const usable = new Map(); // path -> whether openAsset takes it
  for (const { rel, ref, hash, name } of [...chat.files.values(), ...chat.shots].sort((a, b) => b.at - a.at || b.seq - a.seq)) {
    if (out.length === MAX_CHAT_IMAGES) break;
    if (rel && !usable.has(rel)) usable.set(rel, usable.size < MAX_CHAT_PATHS && (await accepted(chat.root, rel)));
    const path = usable.get(rel) ? rel : null;
    const key = path ?? hash;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const shot = path ? chat.refs.get(path) : ref;
    out.push({ name, ...(path ? { path } : {}), ...(shot ? { ref: shot } : {}) });
  }
  return out;
}
