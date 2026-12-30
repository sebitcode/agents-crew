// Session transcript backups: brotli copies of chat transcripts (*.jsonl) plus a small index,
// under <logDir>/backups. No dependencies, Node 18+, sync I/O (hooks stay simple and short).
//
//   <logDir>/backups/<YYYY-MM>/<session_id>.jsonl.br   one file per session
//   <logDir>/backups/index.json                        { [session_id]: { file, source, source_mtime, bytes_raw,
//                                                         bytes_br, first_ts, last_ts, cwd, title, title_v, messages, images } }
//   <logDir>/backups/.lock                             O_EXCL lock; a lock older than 10 s is stale
//
// Only *.jsonl files directly inside the directory of a transcript_path the host gave us are ever read.
// Backups hold the full conversation, secrets included: they stay on this machine, files are 0600 on POSIX.

import {
  closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync,
  statSync, unlinkSync, utimesSync, writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";
import { logDir, rebuildPending, saveBackupIssue } from "../hooks/lib.mjs";

export const DEFAULT_KEEP_DAYS = 90;
export const DEFAULT_MAX_MB = 500;
export const MAX_SOURCE_BYTES = 256 * 1024 * 1024; // never read a transcript bigger than this
export const MAX_RAW_VIEW_BYTES = 50 * 1024 * 1024; // dashboard / show refuse to inflate more than this
export const ENTRY_TEXT_MAX = 20 * 1024; // chars per normalised entry
export const LOCK_STALE_MS = 10_000;
const EST_MS_PER_MB = 12; // parse + compress at quality 3, measured; used only to time-box catch-up
export const TITLE_MAX = 200;
export const TITLE_VERSION = 5; // index entries with a lower or no title_v get retitled (and images counted) from their .br backup
export const SUMMARY_MAX = 120; // chars of one outline line and of one find snippet
export const FIND_QUERY_MAX = 200; // chars
const RETITLE_MS = 300; // retitle time for a run that asked for no catch-up (SessionEnd)
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // largest decoded image the dashboard serves
export const IMAGE_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
export const IMAGE_REF_RE = /^\d{1,7}(\.\d{1,4}){1,2}$/;
// Reader categories, fixed list; the dashboard filter (kinds=) is validated against it.
export const CATEGORIES = ["user", "assistant", "thinking", "tool_use", "tool_result", "images", "system"];
const DAY_MS = 86_400_000;
export const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const FILE_RE = /^(\d{4}-\d{2})\/([A-Za-z0-9_-]{1,100})\.jsonl\.br$/;

export function backupEnvOn() {
  return String(process.env.AGENTS_CREW_BACKUP ?? "on").toLowerCase() !== "off";
}

// Effective settings from loadConfig().backup plus the env switch.
export function backupSettings(config) {
  const b = config?.backup ?? {};
  return {
    enabled: backupEnvOn() && b.enabled !== false,
    keepDays: b.keep_days ?? DEFAULT_KEEP_DAYS,
    maxMb: b.max_mb ?? DEFAULT_MAX_MB,
    // Why nothing may be pruned (the user's config cannot be used), else absent.
    ...(config?.noPrune ? { noPrune: config.noPrune } : {}),
  };
}

export const backupsDir = () => join(logDir(), "backups");
const indexPath = (dir = backupsDir()) => join(dir, "index.json");

// Session id usable as a file name: [A-Za-z0-9_-], at most 100 chars. null when nothing is left.
export function safeId(value) {
  const v = String(value ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100);
  return v || null;
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const sameKey = (p) => (process.platform === "win32" ? String(p).toLowerCase() : String(p));

// ---- Paths ----

// A transcript the host gave us: absolute-resolved, `.jsonl`, a regular file, directly inside `dir`
// (default: its own folder). Symlinks that leave the folder are refused. Returns { path, size, mtimeMs } or null.
export function validTranscript(path, dir) {
  try {
    if (typeof path !== "string" || !path || path.includes("\0")) return null;
    const abs = resolve(path);
    if (extname(abs).toLowerCase() !== ".jsonl") return null;
    const st = statSync(abs);
    if (!st.isFile()) return null;
    const realDir = realpathSync.native(dir ? resolve(dir) : dirname(abs));
    const real = realpathSync.native(abs);
    if (sameKey(dirname(real)) !== sameKey(realDir)) return null;
    return { path: abs, size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
  } catch {
    return null;
  }
}

// Absolute path of a backup file from an index entry. Built from validated parts only.
export function backupFilePath(id, entry) {
  const m = FILE_RE.exec(String(entry?.file ?? ""));
  if (!m || m[2] !== id || !ID_RE.test(id)) return null;
  return join(backupsDir(), m[1], `${id}.jsonl.br`);
}

// ---- Index and lock ----

// The index; empty when the file is absent; null when it is damaged. Any other read error throws.
function loadIndex(dir) {
  let text;
  try {
    text = readFileSync(indexPath(dir), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return new Map();
    throw e;
  }
  try {
    const data = JSON.parse(text);
    if (isObj(data)) return new Map(Object.entries(data).filter(([k, v]) => ID_RE.test(k) && isObj(v)));
  } catch {}
  return null;
}

// For readers: a missing or unusable index reads as empty. Never write back what this returned.
export function readIndex(dir = backupsDir()) {
  try {
    return loadIndex(dir) ?? new Map();
  } catch {
    return new Map();
  }
}

// Entries for the .br files on disk. bytes_raw is a guess and the rest is empty: the retitle pass of
// runBackup() reads them from the file (rebuilt: true).
function storedBackups(dir) {
  const index = new Map();
  // What cannot be read is skipped: one odd entry must not stop the rebuild.
  const read = (fn) => {
    try {
      return fn();
    } catch {
      return null;
    }
  };
  for (const month of readdirSync(dir)) {
    if (!/^\d{4}-\d{2}$/.test(month)) continue;
    for (const name of read(() => readdirSync(join(dir, month))) ?? []) {
      const file = `${month}/${name}`;
      const id = FILE_RE.exec(file)?.[2];
      if (!id) continue;
      const st = read(() => statSync(join(dir, month, name)));
      if (!st?.isFile()) continue;
      const mtime = Math.floor(st.mtimeMs);
      if (index.get(id)?.source_mtime > mtime) continue;
      index.set(id, { file, source_mtime: mtime, bytes_raw: st.size * 10, bytes_br: st.size, title: "", title_v: 0, messages: 0, images: 0, rebuilt: true });
    }
  }
  return index;
}

// For writers, under the lock: { index, rebuilt }. rebuilt says why the index was made again from the
// stored files, else null. A damaged index is copied aside before the new one replaces it.
function writableIndex(dir) {
  const loaded = loadIndex(dir);
  const missing = loaded !== null && !existsSync(indexPath(dir));
  if (loaded && !missing) return { index: loaded, rebuilt: null };
  const index = storedBackups(dir);
  if (missing && !index.size) return { index, rebuilt: null }; // a new store
  let rebuilt = "index.json was missing";
  if (!missing) {
    const aside = `index.damaged-${Date.now()}.json`;
    copyFileSync(indexPath(dir), join(dir, aside));
    rebuilt = `index.json was damaged; kept as ${aside}`;
  }
  writeIndex(index, dir);
  saveBackupIssue({ errors: 0, large: [], rebuilt });
  return { index, rebuilt };
}

function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try {
      return renameSync(from, to);
    } catch (e) {
      // Windows: the target may be open in a reader for a moment.
      if (i >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) throw e;
      sleepMs(15 * (i + 1));
    }
  }
}

function writeAtomic(path, data) {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, data, { mode: 0o600 });
    renameRetry(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
}

function writeIndex(index, dir) {
  writeAtomic(indexPath(dir), JSON.stringify(Object.fromEntries(index)));
}

// Takes the lock or returns null (busy). waitMs > 0 polls for that long. A lock older than 10 s is stale and replaced.
function acquireLock(dir, waitMs = 0) {
  const path = join(dir, ".lock");
  const token = `${process.pid}.${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + waitMs;
  for (let spins = 0; spins < 200; spins++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeSync(fd, token);
      } finally {
        closeSync(fd);
      }
      return { path, token };
    } catch (e) {
      if (!["EEXIST", "EPERM", "EBUSY", "EACCES"].includes(e.code)) return null;
    }
    try {
      if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) {
        // rename is atomic: only one process wins the right to clear the stale lock.
        const gone = `${path}.${process.pid}.stale`;
        renameSync(path, gone);
        try {
          unlinkSync(gone);
        } catch {}
        continue;
      }
    } catch {
      continue; // lock vanished meanwhile: try to take it
    }
    if (Date.now() >= deadline) return null;
    sleepMs(25);
  }
  return null;
}

function releaseLock(lock) {
  try {
    if (readFileSync(lock.path, "utf8") === lock.token) unlinkSync(lock.path);
  } catch {}
}

function touchLock(lock) {
  try {
    const now = new Date();
    utimesSync(lock.path, now, now);
  } catch {}
}

// ---- Scanning a transcript (works for Claude Code and, best effort, Codex rollouts) ----

const oneLine = (t) => t.replace(/\s+/g, " ").trim();
// Text the harness injects as a user turn; never typed by the human.
const NOT_TYPED = ["<command-message>", "<local-command-stdout>", "<bash-input>", "<bash-stdout>", "<system-reminder>", "<environment_context>", "Caveat:"];

// Also injected as user text; skipped for titles only (the reader's categories do not use this list).
const NOT_TITLE = [...NOT_TYPED, "# AGENTS.md instructions", "<user_instructions>", "<external_codex_apps_open_page>", "<local-command-caveat>", "<ide_opened_file>", "<ide_selection>", "<task-notification>", "[Request interrupted"];

// At most max chars. Longer cuts at a word boundary (hard when that would lose over half), adds "…".
function shorten(t, max) {
  if (t.length <= max) return t;
  let cut = t.slice(0, max - 1);
  const sp = cut.lastIndexOf(" ");
  if (sp > max / 2) cut = cut.slice(0, sp + 1);
  return cut.replace(/[\uD800-\uDBFF]$/, "") + "…";
}

const BARE_COMMAND = /^\/[\w:-]+$/;
const URL_WORD = /^<?https?:\/\/\S+$/i;

// Session title: the first real user request (a message that is only a /command is passed over when another
// follows), one line, at most TITLE_MAX chars. A leading /command is dropped unless it is all there is;
// leading URLs move to the end when there is other text.
export function makeTitle(parts) {
  const list = parts.map((p) => oneLine(String(p))).filter(Boolean);
  const w = (list.find((p) => !BARE_COMMAND.test(p)) ?? list[0] ?? "").split(" ");
  if (w.length > 1 && BARE_COMMAND.test(w[0])) w.shift();
  const first = w.findIndex((x) => !URL_WORD.test(x) && !/^[-–—:|,.]+$/.test(x));
  if (first > 0) w.push(...w.splice(0, first).filter((x) => URL_WORD.test(x)));
  return shorten(w.join(" "), TITLE_MAX);
}

// Typed text of a user line: injected blocks are left out. tool_result blocks are not text blocks: they give "".
function userText(o) {
  const c = o.message?.content ?? o.payload?.content;
  const blocks = typeof c === "string" ? [c]
    : Array.isArray(c) ? c.filter((b) => b && (b.type === "text" || b.type === "input_text") && typeof b.text === "string").map((b) => b.text)
    : [];
  return blocks.map((t) => t.trimStart()).filter((t) => !NOT_TITLE.some((p) => t.startsWith(p))).join("\n");
}

// Base64 image blocks (user content, or inside a tool_result content array): { media_type, bytes } or null.
// bytes is the decoded size, computed from the base64 length (nothing is decoded here).
function imageInfo(b) {
  if (!isObj(b) || b.type !== "image" || !isObj(b.source) || b.source.type !== "base64" || typeof b.source.data !== "string") return null;
  const d = b.source.data;
  const pad = d.endsWith("==") ? 2 : d.endsWith("=") ? 1 : 0;
  return { media_type: String(b.source.media_type ?? ""), bytes: Math.max(0, Math.floor((d.length * 3) / 4) - pad) };
}

function countImages(content) {
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const b of content) {
    if (!isObj(b)) continue;
    if (imageInfo(b)) n++;
    else if (b.type === "tool_result" && Array.isArray(b.content)) for (const x of b.content) if (imageInfo(x)) n++;
  }
  return n;
}

// Single pass over the lines: first and last timestamp, cwd, title, count of user and assistant entries and images.
export function scanTranscript(text, fallbackCwd) {
  let first = null;
  let last = null;
  let cwd = null;
  const texts = []; // first two real user messages
  const cmds = []; // slash command names, used only when there is no real message
  let messages = 0;
  let images = 0;
  let pos = 0;
  while (pos <= text.length) {
    let end = text.indexOf("\n", pos);
    if (end === -1) end = text.length;
    const line = text.slice(pos, end);
    pos = end + 1;
    if (!line) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObj(o)) continue;
    const ts = typeof o.timestamp === "string" && !Number.isNaN(Date.parse(o.timestamp)) ? o.timestamp : null;
    if (ts) {
      if (first === null || ts < first) first = ts;
      if (last === null || ts > last) last = ts;
    }
    if (cwd === null) {
      const c = typeof o.cwd === "string" ? o.cwd : typeof o.payload?.cwd === "string" ? o.payload.cwd : null;
      if (c) cwd = c;
    }
    let role = null;
    if (o.type === "user" || o.type === "assistant") role = o.type;
    else if (o.type === "response_item" && o.payload?.type === "message" && (o.payload.role === "user" || o.payload.role === "assistant")) role = o.payload.role;
    if (!role) continue;
    messages++;
    images += countImages(o.message?.content);
    if (role === "user" && texts.length < 2 && o.isMeta !== true && o.isCompactSummary !== true && o.isVisibleInTranscriptOnly !== true) {
      const raw = oneLine(userText(o).slice(0, 4000));
      if (!raw) continue;
      if (raw.startsWith("<command-name>")) {
        const m = /^<command-name>\s*([^<]*?)\s*<\/command-name>/.exec(raw);
        if (m?.[1] && cmds.length < 2) cmds.push(m[1]);
      } else texts.push(raw);
    }
  }
  const title = makeTitle(texts.length ? texts : cmds);
  return { first_ts: first, last_ts: last, cwd: cwd ?? (fallbackCwd ? String(fallbackCwd) : null), title, messages, images };
}

// ---- Backing up ----

function brotli(buf, quality) {
  return brotliCompressSync(buf, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: quality,
      [constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
    },
  });
}

// Backs up one validated transcript into `index` (in memory) and the backups dir. Caller holds the lock.
// Returns "backed" | "unchanged" | "too_large".
function backupOne(index, dir, item, { quality, maxBytes }) {
  const prev = index.get(item.id);
  if (prev && prev.source_mtime === item.mtimeMs && backupFilePath(item.id, prev) && existsSync(backupFilePath(item.id, prev))) {
    if (prev.bytes_raw === item.size) return "unchanged";
  }
  if (item.size > maxBytes) return "too_large";
  const buf = readFileSync(item.path);
  const meta = scanTranscript(buf.toString("utf8"), item.cwd);
  const mtimeIso = new Date(item.mtimeMs).toISOString();
  const first = meta.first_ts ?? mtimeIso;
  const last = meta.last_ts ?? mtimeIso;
  const month = /^\d{4}-\d{2}$/.test(first.slice(0, 7)) ? first.slice(0, 7) : mtimeIso.slice(0, 7);
  const rel = `${month}/${item.id}.jsonl.br`;
  const out = brotli(buf, quality);
  mkdirSync(join(dir, month), { recursive: true });
  writeAtomic(join(dir, month, `${item.id}.jsonl.br`), out);
  const oldFile = prev ? backupFilePath(item.id, prev) : null;
  if (oldFile && prev.file !== rel) {
    try {
      unlinkSync(oldFile);
    } catch {}
  }
  index.set(item.id, {
    file: rel,
    source: item.path,
    source_mtime: item.mtimeMs,
    bytes_raw: buf.length,
    bytes_br: out.length,
    first_ts: first,
    last_ts: last,
    cwd: meta.cwd,
    title: meta.title,
    title_v: TITLE_VERSION,
    messages: meta.messages,
    images: meta.images,
  });
  return "backed";
}

const entryTime = (e) => Date.parse(e.last_ts) || e.source_mtime || 0;

// Deletes entries older than keepDays, then the oldest until the total fits maxMb. Mutates `index`; returns the removed ids.
function pruneIndex(index, dir, { keepDays, maxMb }, now = Date.now()) {
  const removed = [];
  const drop = (id) => {
    const e = index.get(id);
    const f = backupFilePath(id, e);
    if (f) {
      try {
        unlinkSync(f);
      } catch {}
      try {
        rmdirSync(dirname(f)); // only succeeds when the month folder is empty
      } catch {}
    }
    index.delete(id);
    removed.push(id);
  };
  if (keepDays > 0) for (const [id, e] of [...index]) if (now - entryTime(e) > keepDays * DAY_MS) drop(id);
  const limit = maxMb * 1024 * 1024;
  let total = 0;
  for (const e of index.values()) total += Number(e.bytes_br) || 0;
  if (maxMb > 0 && total > limit) {
    for (const [id, e] of [...index].sort((a, b) => entryTime(a[1]) - entryTime(b[1]))) {
      if (total <= limit) break;
      total -= Number(e.bytes_br) || 0;
      drop(id);
    }
  }
  return removed;
}

function listJsonl(dir) {
  const out = [];
  try {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (d.isFile() && d.name.toLowerCase().endsWith(".jsonl")) out.push(join(dir, d.name));
    }
  } catch {}
  return out;
}

// Backs up transcripts and applies retention, all under one lock.
//   current:  { path, id?, cwd?, skip? }  this session's transcript (done first, ignores limit and budget);
//             skip: true only keeps it out of the catch-up (a chat that just started has nothing worth saving)
//   dirs:     folders whose *.jsonl files are catch-up candidates (host-given or --dir)
//   useIndex: also catch up on the sources recorded in the index
//   siblings: also scan the folders of the recorded sources (CLI `run`)
//   limit, budgetMs: at most `limit` extra files, stop starting new ones after budgetMs (hooks); Infinity for none
// Returns { disabled?, busy?, backed, unchanged, skipped, tooLarge, errors, pruned, retitled, ms }.
// tooLarge: paths over maxBytes. They are also counted in skipped; the rest of it is out of time budget.
export function runBackup(opts = {}) {
  const t0 = Date.now();
  const res = { backed: [], unchanged: 0, skipped: 0, tooLarge: [], errors: 0, pruned: 0, retitled: 0, ms: 0 };
  const settings = opts.settings ?? backupSettings(null);
  if (!settings.enabled) return { ...res, disabled: true };
  const quality = opts.quality ?? 5;
  const maxBytes = opts.maxBytes ?? MAX_SOURCE_BYTES;
  const limit = opts.limit ?? Infinity;
  const budgetMs = opts.budgetMs ?? Infinity;
  const dir = backupsDir();
  let lock = null;
  try {
    mkdirSync(dir, { recursive: true, ...(process.platform === "win32" ? {} : { mode: 0o700 }) });
    lock = acquireLock(dir, opts.waitMs ?? 0);
    if (!lock) return { ...res, busy: true, ms: Date.now() - t0 };
    const { index, rebuilt } = writableIndex(dir);
    const ctx = { quality, maxBytes };
    const tooLarge = (item) => {
      res.skipped++;
      res.tooLarge.push(item.path);
    };
    const attempt = (item) => {
      try {
        const r = backupOne(index, dir, item, ctx);
        if (r === "backed") res.backed.push(item.id);
        else if (r === "unchanged") res.unchanged++;
        else tooLarge(item);
      } catch {
        res.errors++;
      }
      touchLock(lock);
    };

    const bySource = new Map();
    for (const [id, e] of index) if (typeof e.source === "string") bySource.set(sameKey(resolve(e.source)), id);
    const idFor = (path) => bySource.get(sameKey(path)) ?? safeId(basename(path, extname(path)));

    let currentKey = null;
    if (opts.current) {
      const v = validTranscript(opts.current.path);
      if (v) {
        currentKey = sameKey(v.path);
        const id = safeId(opts.current.id) ?? idFor(v.path);
        if (id && !opts.current.skip) attempt({ ...v, id, cwd: opts.current.cwd });
      }
    }

    const cands = new Map(); // key -> validated item
    const add = (v) => {
      const key = sameKey(v.path);
      if (key === currentKey || cands.has(key)) return;
      const id = idFor(v.path);
      if (id) cands.set(key, { ...v, id });
    };
    const dirs = new Set((opts.dirs ?? []).map((d) => resolve(d)));
    if (opts.useIndex || opts.siblings) {
      for (const e of index.values()) {
        if (typeof e.source !== "string") continue;
        if (opts.useIndex) {
          const v = validTranscript(e.source);
          if (v) add(v);
        }
        if (opts.siblings) dirs.add(dirname(resolve(e.source)));
      }
    }
    for (const d of dirs) {
      for (const f of listJsonl(d)) {
        const v = validTranscript(f, d);
        if (v) add(v);
      }
    }
    const keepMs = settings.keepDays > 0 ? settings.keepDays * DAY_MS : Infinity;
    const stale = [...cands.values()]
      .filter((c) => {
        const prev = index.get(c.id);
        // Same mtime is not enough: a rewrite inside the same millisecond keeps it, so size must match too (as backupOne checks).
        if (prev && prev.source_mtime === c.mtimeMs && prev.bytes_raw === c.size) return false;
        if (t0 - c.mtimeMs > keepMs) return false; // older than the retention window would be pruned at once
        if (c.size <= maxBytes) return true;
        tooLarge(c); // never fits: it takes no place under the limit and is not mistaken for out of time
        return false;
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, limit === Infinity ? undefined : limit);
    // Time-box: the budget counts from here; a file that would not fit (about EST_MS_PER_MB) waits for next time.
    const tCatch = Date.now();
    for (const item of stale) {
      if (Date.now() - tCatch + (item.size / 1e6) * EST_MS_PER_MB > budgetMs) {
        res.skipped++;
        continue;
      }
      attempt(item);
    }

    // Old entries (title_v below current): retitle from the .br backup; same budget and limit as the catch-up.
    let retitled = 0;
    const tRe = Date.now();
    // A run without catch-up (SessionEnd) gets a short budget, so a version bump never retitles everything there.
    const reMs = budgetMs !== Infinity || opts.useIndex || opts.siblings || opts.dirs ? budgetMs : RETITLE_MS;
    for (const [id, e] of [...index].sort((a, b) => entryTime(b[1]) - entryTime(a[1]))) {
      if (e.title_v >= TITLE_VERSION) continue; // newer ones were titled by a newer plugin
      if (retitled >= limit) break;
      if (Date.now() - tRe + ((Number(e.bytes_raw) || 0) / 1e6) * EST_MS_PER_MB > reMs) continue; // too big for what is left
      try {
        const file = backupFilePath(id, e);
        if (!file) continue;
        const raw = brotliDecompressSync(readFileSync(file), { maxOutputLength: MAX_RAW_VIEW_BYTES });
        const sc = scanTranscript(raw.toString("utf8"));
        const { rebuilt, ...old } = e;
        const stored = new Date(e.source_mtime).toISOString();
        const found = rebuilt ? { first_ts: sc.first_ts ?? stored, last_ts: sc.last_ts ?? stored, cwd: sc.cwd, messages: sc.messages, bytes_raw: raw.length } : {};
        index.set(id, { ...old, ...found, title: sc.title, images: sc.images, title_v: TITLE_VERSION });
        retitled++;
      } catch {
        res.errors++;
        // A rebuilt entry whose file cannot be read stays as it is, and is not tried again.
        if (e.rebuilt) {
          index.set(id, { ...e, rebuilt: undefined, title_v: TITLE_VERSION });
          retitled++;
        }
      }
      touchLock(lock);
    }
    res.retitled = retitled;

    // Not after a rebuild the user has not heard of, nor without their limits.
    res.pruned = settings.noPrune || rebuilt || rebuildPending() ? 0 : pruneIndex(index, dir, settings).length;
    if (res.backed.length || res.pruned || retitled) writeIndex(index, dir); // nothing changed: leave the index alone
  } catch {
    res.errors++;
  } finally {
    if (lock) releaseLock(lock);
  }
  res.ms = Date.now() - t0;
  return res;
}

// Retention only (CLI `prune`). Returns { removed: [ids], busy? }.
export function pruneBackups(settings, { waitMs = 0 } = {}) {
  const dir = backupsDir();
  let lock = null;
  try {
    mkdirSync(dir, { recursive: true });
    lock = acquireLock(dir, waitMs);
    if (!lock) return { removed: [], busy: true };
    const { index, rebuilt } = writableIndex(dir);
    const removed = settings.noPrune || rebuilt ? [] : pruneIndex(index, dir, { keepDays: settings.keepDays, maxMb: settings.maxMb });
    if (removed.length) writeIndex(index, dir);
    return { removed, rebuilt };
  } catch {
    return { removed: [], error: true };
  } finally {
    if (lock) releaseLock(lock);
  }
}

// Count and compressed size for the status line. Reads the index only.
export function backupStats() {
  const index = readIndex();
  let bytes = 0;
  for (const e of index.values()) bytes += Number(e.bytes_br) || 0;
  return { count: index.size, bytes };
}

// Entries newest first (by last_ts), filtered by `q` (title and cwd, case-insensitive), then paged.
// Items omit the file and source paths. Returns { total, items }.
export function listBackups({ q, limit = 200, offset = 0 } = {}) {
  const needle = String(q ?? "").trim().toLowerCase();
  let rows = [...readIndex()].map(([id, e]) => ({ id, ...e }));
  if (needle) rows = rows.filter((r) => String(r.title ?? "").toLowerCase().includes(needle) || String(r.cwd ?? "").toLowerCase().includes(needle));
  rows.sort((a, b) => entryTime(b) - entryTime(a));
  const items = rows.slice(offset, offset + limit).map(({ file, source, ...rest }) => rest);
  return { total: rows.length, items };
}

// Decompressed JSONL of a backup. Throws an Error with .code "ENOENT" (unknown id or file) or
// "E2BIG" (more than maxBytes once inflated). The path comes from the index entry only.
export function readBackup(id, { maxBytes = MAX_RAW_VIEW_BYTES } = {}) {
  const fail = (code, msg) => Object.assign(new Error(msg), { code });
  if (!ID_RE.test(String(id))) throw fail("ENOENT", "unknown session");
  const entry = readIndex().get(id);
  if (!entry) throw fail("ENOENT", "unknown session");
  if (Number(entry.bytes_raw) > maxBytes) throw fail("E2BIG", "backup too large");
  const file = backupFilePath(id, entry);
  if (!file) throw fail("ENOENT", "unknown session");
  let packed;
  try {
    packed = readFileSync(file);
  } catch {
    throw fail("ENOENT", "backup file missing");
  }
  try {
    return { entry: { id, ...entry }, raw: brotliDecompressSync(packed, { maxOutputLength: maxBytes }) };
  } catch (e) {
    if (e?.code === "ERR_BUFFER_TOO_LARGE") throw fail("E2BIG", "backup too large");
    throw fail("EBADF", "backup unreadable");
  }
}

// ---- Reading a transcript as a conversation ----

const clip = (t, max) => {
  const s = typeof t === "string" ? t : t == null ? "" : String(t);
  return s.length > max ? { text: s.slice(0, max), truncated: true } : { text: s };
};

const INDENT_DEPTH_MAX = 16; // a value nested deeper is written on one line: indenting grows with the depth
const VALUE_DEPTH_MAX = 1000; // JSON.stringify recurses: a value nested deeper is not written at all

// Levels of nesting of a parsed value, counted without recursion; stops just past `max`.
function nesting(value, max) {
  let deepest = 0;
  const todo = [[value, 1]];
  while (todo.length && deepest <= max) {
    const [v, level] = todo.pop();
    if (v === null || typeof v !== "object") continue;
    if (level > deepest) deepest = level;
    for (const child of Object.values(v)) if (child !== null && typeof child === "object") todo.push([child, level + 1]);
  }
  return deepest;
}

// A transcript value as text: indented, or compact when it is deeply nested or already past ENTRY_TEXT_MAX.
function stringify(v) {
  if (typeof v === "string") return v;
  if (v === undefined || v === null) return "";
  try {
    const depth = nesting(v, VALUE_DEPTH_MAX);
    if (depth > VALUE_DEPTH_MAX) return `[value nested more than ${VALUE_DEPTH_MAX} levels deep]`;
    const compact = JSON.stringify(v);
    return depth > INDENT_DEPTH_MAX || compact.length > ENTRY_TEXT_MAX ? compact : JSON.stringify(v, null, 2);
  } catch {
    return "[value too large to show]";
  }
}

function blockText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((b) => (typeof b === "string" ? b : isObj(b) ? (typeof b.text === "string" ? b.text : b.type === "image" || b.type === "input_image" ? "[image]" : stringify(b)) : stringify(b))).join("\n");
  }
  return stringify(content);
}

// A Codex output made of content blocks reads as their texts; anything else stays as it is.
const outputText = (output) => (Array.isArray(output) && output.every((b) => typeof b?.type === "string") ? blockText(output) : stringify(output));

// A Codex output is failed only when its harness says so: success flag, exit code in the header or metadata,
// or "Script failed". A text header counts only with its "Output:" line; what follows belongs to the tool, as
// does JSON text without the harness's metadata.
function codexFailed(output) {
  if (isObj(output)) return output.success === false || Number(output.metadata?.exit_code) > 0;
  const s = typeof output === "string" ? output : Array.isArray(output) ? String(output[0]?.text ?? "") : "";
  if (s.startsWith("{")) {
    try {
      const j = JSON.parse(s);
      return isObj(j?.metadata) && codexFailed(j);
    } catch {
      return false;
    }
  }
  if (/^Script failed\r?\nWall time/.test(s)) return true;
  if (!/^(Exit code:|Chunk ID:|Wall time:)/.test(s)) return false;
  const end = s.search(/^Output:/m);
  if (end < 0) return false;
  const head = s.slice(0, end);
  const m = /^(?:Exit code:|Process exited with code) (-?\d+)\s*$/m.exec(head);
  return !!m && Number(m[1]) !== 0;
}

// JSONL text -> [{ i, ts, role: user|assistant|system|tool, kind: text|tool_use|tool_result|thinking|other, name?, text, truncated?, meta? }]
// meta: true marks harness-injected entries (system role, isMeta, compact summary, command output, system-reminder...).
// call: the tool call id, on tool_use, its tool_result and the images inside that result.
// failed: true on a tool_result the transcript states as failed.
// Image entries are { i, ts, role, kind: "image", media_type, bytes, ref }; ref is "<line>.<block>" or "<line>.<block>.<sub>".
// i is the 0-based line number in the file. Housekeeping lines (snapshots, hook output, api traces) are dropped.
// max: chars kept per entry (find passes Infinity to see the whole text).
export function normalizeEntries(text, { max = ENTRY_TEXT_MAX } = {}) {
  const out = [];
  const toolNames = new Map();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]) continue;
    let o;
    try {
      o = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!isObj(o)) continue;
    const ts = typeof o.timestamp === "string" ? o.timestamp : null;
    let metaLine = false; // isMeta, compact summary or transcript-only line: shown under "system"
    const push = (role, kind, body, name, call, failed) => {
      const e = { i, ts, role, kind };
      if (name) e.name = String(name);
      if (call) e.call = String(call);
      if (failed) e.failed = true;
      Object.assign(e, clip(body, max));
      const t = e.text.trimStart();
      if (role === "system" || metaLine || (role === "user" && kind === "text" && (t.startsWith("<command-name>") || NOT_TYPED.some((p) => t.startsWith(p))))) e.meta = true;
      out.push(e);
    };
    // Image entries never carry the data: the dashboard fetches it by ref (see extractImage).
    const pushImage = (role, b, ref, call) => {
      const info = imageInfo(b);
      if (!info) return false;
      const e = { i, ts, role, kind: "image", media_type: info.media_type, bytes: info.bytes, ref };
      if (call) e.call = String(call);
      if (metaLine) e.meta = true;
      out.push(e);
      return true;
    };
    if (o.type === "system") {
      if (typeof o.content === "string" && o.content) push("system", "text", o.content);
      continue;
    }
    if (o.type === "user" || o.type === "assistant") {
      const role = o.isMeta === true ? "system" : o.type;
      metaLine = o.isMeta === true || o.isCompactSummary === true || o.isVisibleInTranscriptOnly === true;
      const c = o.message?.content;
      if (typeof c === "string") push(role, "text", c);
      else if (Array.isArray(c)) {
        for (let bi = 0; bi < c.length; bi++) {
          const b = c[bi];
          if (!isObj(b)) continue;
          if (b.type === "text") push(role, "text", b.text);
          else if (b.type === "thinking") push("assistant", "thinking", b.thinking ?? b.text ?? "");
          else if (b.type === "redacted_thinking") push("assistant", "thinking", "[redacted]");
          else if (b.type === "tool_use") {
            if (b.id) toolNames.set(b.id, b.name);
            push("tool", "tool_use", stringify(b.input), b.name, b.id);
          } else if (b.type === "tool_result") {
            push("tool", "tool_result", blockText(b.content), toolNames.get(b.tool_use_id), b.tool_use_id, b.is_error === true);
            if (Array.isArray(b.content)) b.content.forEach((x, si) => pushImage("tool", x, `${i}.${bi}.${si}`, b.tool_use_id));
          } else if (b.type === "image") {
            if (!pushImage(role, b, `${i}.${bi}`)) push(role, "other", "[image]");
          }
          else push(role, "other", `[${b.type ?? "unknown"}]`);
        }
      }
      continue;
    }
    // Codex rollout lines: { timestamp, type: "response_item", payload: { type, ... } }
    if (o.type === "response_item" && isObj(o.payload)) {
      const p = o.payload;
      if (p.type === "message" && (p.role === "user" || p.role === "assistant")) push(p.role, "text", blockText(p.content));
      else if (p.type === "function_call") {
        if (p.call_id) toolNames.set(p.call_id, p.name);
        push("tool", "tool_use", stringify(p.arguments), p.name, p.call_id);
      } else if (p.type === "function_call_output") push("tool", "tool_result", outputText(p.output), toolNames.get(p.call_id), p.call_id, codexFailed(p.output));
      else if (p.type === "reasoning") push("assistant", "thinking", blockText(p.summary));
    }
  }
  return out;
}

// ---- Injected context ----

export const CONTEXT_TOTAL_MAX = 2 * 1024 * 1024; // chars of all items of one chat together
// Hook events whose plain output the host adds to the context.
const PLAIN_STDOUT_EVENTS = new Set(["SessionStart", "UserPromptSubmit", "SubagentStart"]);
const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest"]);

// The first lines that only the Agents Crew hooks write.
const CREW_TEXT = /^(?:Agents Crew(?: active\.|: triage\.| data:)|User rules (?:\(mandatory; the user set them\)\.|could not be loaded from crew\.db\.)|Toolkit:\n(?:CodeGraph (?:index at |is indexing |may be indexing |installed, repo not indexed|auto-index skipped: )|Caveman (?:on PATH\. Noisy command|Blocks (?:in |installed, repo not initialised))|crew CLI not on PATH: run it as )|Memory check: unfinished work -> todo|Report: end with `Blocked:`|Context large \(~\d+k tokens\), compaction may come soon|Relevant notes:\n- N\d+ \[|Memories[^\n]*:\n- M\d+ \[(?:preference|complaint|convention|gotcha) ★)/;

const COMMAND_SCAN = 4096; // chars of a hook command that are looked at
const SCRIPT_END = /\.(?:mjs|cjs|js|sh|ps1|py)$/;

const tildePath = (p) => {
  const home = homedir();
  return sameKey(p).startsWith(sameKey(home)) && /^[\\/]/.test(p.slice(home.length)) ? `~${p.slice(home.length).replace(/\\/g, "/")}` : p;
};

// Where a hook's text came from: the plugin in its command's path, a text that names itself, the script
// it runs, or the kind of hook the transcript states. "unknown" otherwise; nothing is guessed. Only a
// name leaves the command, never the command itself.
function hookSource(command, text, hookKind) {
  const cmd = typeof command === "string" ? command.slice(0, COMMAND_SCAN) : "";
  const plugin = /[\\/]plugins[\\/]cache[\\/][^\\/"']+[\\/]([^\\/"']+)[\\/]/.exec(cmd)?.[1];
  if (plugin) return plugin;
  if (CREW_TEXT.test(text)) return "agents-crew";
  // Whole words first, then their ending: one regex over the command would backtrack quadratically.
  const script = cmd.match(/[\w.-]+/g)?.find((w) => SCRIPT_END.test(w) && w.lastIndexOf(".") > 0);
  if (script) return `hook script ${script}`;
  return /^SettingsHook/.test(String(hookKind ?? "")) ? "settings hook" : "unknown";
}

// Codex: harness text in a developer message, or in a user message it wrote itself. null: typed or other.
function codexInjected(role, text) {
  const t = text.trimStart();
  const tag = /^<([A-Za-z_][A-Za-z_ ]{2,60})>/.exec(t)?.[1];
  if (role === "developer") {
    if (CREW_TEXT.test(t)) return { kind: "developer", source: "agents-crew" };
    return { kind: "developer", source: tag ? `codex: ${tag}` : "unknown" };
  }
  if (t.startsWith("# AGENTS.md instructions")) return { kind: "instructions", source: "AGENTS.md" };
  if (tag === "user_instructions") return { kind: "instructions", source: "codex: user_instructions" };
  return tag === "environment_context" ? { kind: "environment", source: "codex: environment_context" } : null;
}

const typedByUser = (e) => e.role === "user" && !e.meta && (e.kind === "image" || (e.kind === "text" && !NOT_TITLE.some((p) => e.text.trimStart().startsWith(p))));
// Prompts that the prompt hooks answer but that are not typed text.
const OTHER_PROMPTS = ["<command-message>", "<command-name>", "<task-notification>"];
const isPrompt = (e) => typedByUser(e) || (e.role === "user" && e.kind === "text" && OTHER_PROMPTS.some((p) => e.text.trimStart().startsWith(p)));

// What the transcript records as added to the context, in file order:
// { items: [{ n, event, source, kind, text, cut? }], note? }. `entries` is normalizeEntries(text): n is the
// position there (the outline's n) of the entry that the item belongs to or precedes. The entries
// themselves do not change. event is null for text that no hook added.
export function injectedContext(text, entries, { itemMax = ENTRY_TEXT_MAX, totalMax = CONTEXT_TOTAL_MAX } = {}) {
  const lines = text.split("\n");
  const found = []; // { line, event, call, source, kind, text }
  const commands = new Map(); // "event\0text" -> hook command, from the hook's own output line
  let codex = false;
  for (let line = 0; line < lines.length; line++) {
    const raw = lines[line];
    if (!raw.includes('"attachment"') && !raw.includes('"response_item"') && !raw.includes('"session_meta"')) continue;
    let o;
    try {
      o = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isObj(o)) continue;
    if (o.type === "session_meta") codex = true;
    if (o.type === "response_item" && o.payload?.type === "message" && (o.payload.role === "developer" || o.payload.role === "user")) {
      codex = true;
      for (const b of Array.isArray(o.payload.content) ? o.payload.content : []) {
        if (typeof b?.text !== "string" || !b.text) continue;
        const what = codexInjected(o.payload.role, b.text);
        if (what) found.push({ line, event: null, ...what, text: b.text });
      }
      continue;
    }
    const a = o.type === "attachment" ? o.attachment : null;
    if (!isObj(a)) continue;
    const event = typeof a.hookEvent === "string" ? a.hookEvent : null;
    const call = typeof a.toolUseID === "string" ? a.toolUseID : null;
    if (a.type === "hook_additional_context") {
      const parts = (Array.isArray(a.content) ? a.content : [a.content]).filter((c) => typeof c === "string");
      parts.forEach((c, i) => {
        if (c) found.push({ line, event, call, kind: "hook_context", text: c, hookKind: Array.isArray(a.hookKinds) ? a.hookKinds[i] : null });
      });
    } else if (a.type === "hook_success") {
      let added;
      try {
        added = JSON.parse(a.stdout)?.hookSpecificOutput?.additionalContext;
      } catch {
        // Plain output.
      }
      if (typeof added === "string") commands.set(`${event}\0${added}`, a.command);
      else if (typeof a.content === "string" && a.content && (PLAIN_STDOUT_EVENTS.has(event) || o.rendered !== undefined)) {
        found.push({ line, event, call, kind: "hook_output", text: a.content, source: hookSource(a.command, a.content, Array.isArray(a.hookKinds) ? a.hookKinds[0] : null) });
      }
    } else if (a.type === "instructions") {
      for (const f of Array.isArray(a.files) ? a.files : []) {
        if (typeof f?.content !== "string" || !f.content) continue;
        found.push({ line, event: null, kind: "instructions", text: f.content, source: typeof f.path === "string" && f.path ? tildePath(f.path) : "unknown" });
      }
    } else if (a.type === "session_context" && isObj(a.context)) {
      for (const [key, value] of Object.entries(a.context)) {
        const body = stringify(value);
        if (body) found.push({ line, event: null, kind: "session_context", text: body, source: `session context: ${key}` });
      }
    }
  }

  const calls = new Map();
  entries.forEach((e, n) => {
    if (e.kind === "tool_use" && e.call) calls.set(e.call, n);
  });
  // promptAt[n]: the prompt that a hook running just before entry n answers: since the last reply, the
  // last typed, command or notification message, else the last message the host wrote for the user (an
  // isMeta user line, a system entry here). The first position of its line, so not an image after the text.
  // null: the prompt has no entry of its own.
  const hostPrompt = (e) => {
    if (e.role !== "system" || e.kind !== "text") return false;
    try {
      const o = JSON.parse(lines[e.i]);
      return o.type === "user" && o.isMeta === true;
    } catch {
      return false;
    }
  };
  const promptAt = [null];
  let asked = null;
  let other = null;
  let userStart = null; // first position of the last user line with text or an image
  entries.forEach((e, n) => {
    if (e.role === "assistant" || e.role === "tool") asked = other = null;
    else if (e.role === "user") {
      if (userStart === null || entries[userStart].i !== e.i) userStart = n;
      if (isPrompt(e)) asked = userStart;
      else if (e.kind === "text") other = userStart;
    } else if (hostPrompt(e)) other = n;
    promptAt.push(asked ?? other);
  });
  // First position whose line is at or after `line`.
  const from = (line) => {
    let lo = 0;
    let hi = entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (entries[mid].i < line) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const position = (x) => {
    if (TOOL_EVENTS.has(x.event) && calls.has(x.call)) return calls.get(x.call);
    const next = from(x.line);
    const last = Math.max(0, entries.length - 1);
    if (entries[next]?.i === x.line) return next;
    // Session and subagent start precede what follows. Codex hook text follows the prompt it answers.
    if (x.event === "SessionStart" || x.event === "SubagentStart") return Math.min(next, last);
    if (codex) return next > 0 && typedByUser(entries[next - 1]) ? next - 1 : Math.min(next, last);
    if (x.event === null || x.event === "UserPromptSubmit") {
      // No prompt since the last reply (a queued one has no entry): it precedes what follows.
      return promptAt[next] ?? Math.min(next, last);
    }
    return Math.max(0, next - 1); // tool and stop hooks come after what they belong to
  };

  let total = 0;
  const items = found.map((x) => {
    const source = x.source ?? hookSource(commands.get(`${x.event}\0${x.text}`), x.text, x.hookKind);
    const c = clip(x.text, Math.max(0, Math.min(itemMax, totalMax - total)));
    total += c.text.length;
    return { n: position(x), event: x.event, source: source.slice(0, 300), kind: x.kind, text: c.text, ...(c.truncated ? { cut: true } : {}) };
  });
  if (items.length) return { items };
  return { items, note: codex ? "this Codex rollout records no injected context" : "this transcript records no injected context" };
}

// Plain-text rendering for the CLI: one block per entry.
export function renderText(entries) {
  return entries
    .map((e) => {
      const head = `[${e.ts ?? "-"}] ${e.role}${e.kind === "text" ? "" : ` ${e.kind}`}${e.name ? ` ${e.name}` : ""}`;
      return `${head}\n${e.text}${e.truncated ? "\n[truncated]" : ""}`;
    })
    .join("\n\n");
}

// Reader category of a normalised entry: one of CATEGORIES.
export function entryCategory(e) {
  if (e.kind === "image") return "images";
  if (e.role === "system" || e.meta || e.kind === "other") return "system";
  if (e.kind === "thinking" || e.kind === "tool_use" || e.kind === "tool_result") return e.kind;
  return e.role === "assistant" ? "assistant" : "user";
}

const SUMMARY_KEYS = ["command", "cmd", "file_path", "notebook_path", "pattern", "query", "url", "path", "description", "skill", "prompt"];
const CODEX_HEADER = /^(Chunk ID:|Wall time|Process exited|Original token count:|Total output lines:|Output:|Script (completed|failed|running))/;

const firstLine = (t, skip) => oneLine(String(t).split("\n").find((l) => l.trim() && !skip?.test(l)) ?? "");

// The argument that says what a tool call does.
function callSummary(text) {
  let input;
  try {
    input = JSON.parse(text);
  } catch {
    // Clipped at ENTRY_TEXT_MAX: take the first known key that is still whole.
    for (const k of SUMMARY_KEYS) {
      const m = new RegExp(`"${k}": ?("(?:[^"\\\\]|\\\\.)*")`).exec(text);
      if (m) {
        try {
          return firstLine(JSON.parse(m[1]));
        } catch {}
      }
    }
    return firstLine(text);
  }
  if (!isObj(input)) return firstLine(typeof input === "string" ? input : text);
  const str = (v) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? v.join(" ") : typeof v === "string" ? v : "");
  const value = SUMMARY_KEYS.map((k) => str(input[k])).find(Boolean) ?? Object.values(input).map(str).find(Boolean);
  return value ? firstLine(value) : oneLine(text);
}

// A Codex result starts with harness header lines: they are passed over.
const resultSummary = (text) => firstLine(text, /^(Wall time:|Chunk ID:|Script )/.test(text) ? CODEX_HEADER : undefined);

// One light item per normalised entry, in the same order: { n, cat, ts, name?, call?, failed?, text }.
// n is the position in `entries`; text is one line of at most SUMMARY_MAX chars.
export function outlineEntries(entries) {
  return entries.map((e, n) => {
    const o = { n, cat: entryCategory(e), ts: e.ts };
    if (e.name) o.name = e.name;
    if (e.call) o.call = e.call;
    if (e.failed) o.failed = true;
    const line = e.kind === "image" ? e.media_type : e.kind === "tool_use" ? callSummary(e.text) : e.kind === "tool_result" ? resultSummary(e.text) : firstLine(e.text);
    o.text = shorten(line, SUMMARY_MAX);
    return o;
  });
}

// ---- Find in one chat ----

// Case and accent insensitive form. Folding char by char gives the same result, which originalSpan relies on.
export const foldText = (s) => String(s).normalize("NFD").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/ς/g, "σ");

const foldedLengths = new Map(); // non-ASCII code point -> length of its folded form

// Positions in `text` of the positions `first` and `last` (first <= last) of foldText(text), in one pass.
// ASCII folds one to one, so only the other code points are looked at.
function originalSpan(text, first, last) {
  const re = /[^\x00-\x7F]/gu;
  let shift = 0; // folded position minus original position, so far
  let start = -1;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const from = m.index + shift;
    let len = foldedLengths.get(m[0]);
    if (len === undefined) foldedLengths.set(m[0], (len = foldText(m[0]).length));
    if (start < 0 && first < from + len) start = first < from ? first - shift : m.index;
    if (last < from + len) return [start, last < from ? last - shift : m.index];
    shift += len - m[0].length;
  }
  return [start < 0 ? Math.min(first - shift, text.length) : start, Math.min(last - shift, text.length)];
}

// Base64 payloads that ended up in an entry's text (data URLs, "data" fields) are blanked, keeping positions.
const blankData = (t) => t.replace(/(data:[^;,"\s]{0,100};base64,|"data":\s?")([A-Za-z0-9+/=]{64,})/g, (m, head, data) => head + " ".repeat(data.length));

// The string values of a tool input, unescaped: what a reader that renders the arguments shows.
function inputValues(text) {
  const out = [];
  const walk = (v) => {
    if (typeof v === "string") out.push(v);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  try {
    walk(JSON.parse(text));
  } catch {}
  return out.join("\n");
}

const haystack = (text) => ({ text, folded: foldText(text) });

// Prepared search list of normalizeEntries(raw, { max: Infinity }). Positions match the clipped list and the outline.
export function findIndex(entries) {
  return entries.flatMap((e, n) => {
    if (e.kind === "image") return [];
    const text = blankData(e.text);
    const values = e.kind === "tool_use" ? blankData(inputValues(e.text)) : "";
    return [{ n, cat: entryCategory(e), hay: values ? [haystack(text), haystack(values)] : [haystack(text)] }];
  });
}

function snippet(text, at, length) {
  const [start, last] = originalSpan(text, at, at + length - 1);
  const end = last + 1;
  const from = Math.max(0, start - 40);
  const to = Math.min(text.length, from + SUMMARY_MAX - 2);
  const cut = text.slice(from, to).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
  return { end, snippet: (from > 0 ? "…" : "") + oneLine(cut) + (to < text.length ? "…" : "") };
}

// Whether the displayed text (the first ENTRY_TEXT_MAX chars) shows the match. A tool input also shows it in
// its JSON escaped form.
function shown(item, needle) {
  const [main] = item.hay;
  const forms = item.hay.length > 1 ? [needle, JSON.stringify(needle).slice(1, -1)] : [needle];
  return forms.some((f) => {
    const at = main.folded.indexOf(f);
    return at >= 0 && originalSpan(main.text, at, at + f.length - 1)[1] < ENTRY_TEXT_MAX;
  });
}

// Plain substring find, one hit per matching entry: { total, hits: [{ n, cat, snippet, beyond? }] }.
// beyond: the match is not in the ENTRY_TEXT_MAX chars the reader shows. total counts every matching entry.
export function findEntries(index, query, { offset = 0, limit = 200, kinds } = {}) {
  const needle = foldText(query);
  const hits = [];
  let total = 0;
  if (!needle.trim()) return { total, hits };
  for (const item of index) {
    if (kinds && !kinds.includes(item.cat)) continue;
    const hay = item.hay.find((h) => h.folded.includes(needle));
    if (!hay) continue;
    if (total++ < offset || hits.length >= limit) continue;
    const s = snippet(hay.text, hay.folded.indexOf(needle), needle.length);
    const hit = { n: item.n, cat: item.cat, snippet: s.snippet };
    if (!shown(item, needle)) hit.beyond = true;
    hits.push(hit);
  }
  return { total, hits };
}

// Decoded image of a backup. raw: inflated JSONL (Buffer), ref: "<line>.<block>[.<sub>]" as in normalizeEntries.
// Returns { media_type, ext, data: Buffer }. Throws an Error with .code "EINVAL" (bad ref), "ENOENT" (no such image),
// "EMEDIA" (type is not png, jpeg, gif or webp: svg and the rest are never served) or "E2BIG" (over MAX_IMAGE_BYTES).
export function extractImage(raw, ref) {
  const fail = (code, msg) => Object.assign(new Error(msg), { code });
  if (!IMAGE_REF_RE.test(String(ref))) throw fail("EINVAL", "bad ref");
  const [line, block, sub] = String(ref).split(".").map(Number);
  let start = 0;
  for (let n = 0; n < line; n++) {
    const nl = raw.indexOf(10, start);
    if (nl === -1) throw fail("ENOENT", "image not found");
    start = nl + 1;
  }
  let end = raw.indexOf(10, start);
  if (end === -1) end = raw.length;
  let o;
  try {
    o = JSON.parse(raw.toString("utf8", start, end));
  } catch {
    throw fail("ENOENT", "image not found");
  }
  const c = o?.message?.content;
  let b = Array.isArray(c) ? c[block] : null;
  if (sub !== undefined) b = b?.type === "tool_result" && Array.isArray(b.content) ? b.content[sub] : null;
  const info = imageInfo(b);
  if (!info) throw fail("ENOENT", "image not found");
  const ext = Object.hasOwn(IMAGE_TYPES, info.media_type) ? IMAGE_TYPES[info.media_type] : null;
  if (!ext) throw fail("EMEDIA", "unsupported image type");
  if (info.bytes > MAX_IMAGE_BYTES) throw fail("E2BIG", "image too large");
  return { media_type: info.media_type, ext, data: Buffer.from(b.source.data, "base64") };
}
