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
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync,
  statSync, unlinkSync, utimesSync, writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";
import { logDir } from "../hooks/lib.mjs";

export const DEFAULT_KEEP_DAYS = 90;
export const DEFAULT_MAX_MB = 500;
export const MAX_SOURCE_BYTES = 256 * 1024 * 1024; // never read a transcript bigger than this
export const MAX_RAW_VIEW_BYTES = 50 * 1024 * 1024; // dashboard / show refuse to inflate more than this
export const ENTRY_TEXT_MAX = 20 * 1024; // chars per normalised entry
export const LOCK_STALE_MS = 10_000;
const EST_MS_PER_MB = 12; // parse + compress at quality 3, measured; used only to time-box catch-up
export const TITLE_MAX = 48;
export const TITLE_WORDS = 5; // words kept from each of the two user messages
export const TITLE_VERSION = 4; // index entries without title_v 4 get retitled (and images counted) from their .br backup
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

export function readIndex(dir = backupsDir()) {
  const map = new Map();
  try {
    const data = JSON.parse(readFileSync(indexPath(dir), "utf8"));
    if (isObj(data)) for (const [k, v] of Object.entries(data)) if (ID_RE.test(k) && isObj(v)) map.set(k, v);
  } catch {
    // Missing or damaged index: start empty.
  }
  return map;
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

// Session title: first two real user messages, each cut to TITLE_WORDS words (a leading /command is dropped
// unless it is all there is), joined with " · ", at most TITLE_MAX chars. Longer cuts at a word boundary, adds "…".
export function makeTitle(parts) {
  const words = parts.slice(0, 2).map((p) => {
    const w = String(p).split(/\s+/).filter(Boolean);
    if (w.length > 1 && w[0].startsWith("/")) w.shift();
    return w.slice(0, TITLE_WORDS).join(" ");
  });
  const t = oneLine(words.join(" · "));
  if (t.length <= TITLE_MAX) return t;
  let cut = t.slice(0, TITLE_MAX - 1);
  const sp = cut.lastIndexOf(" ");
  if (sp > 0) cut = cut.slice(0, sp + 1);
  return cut + "…";
}

function userText(o) {
  const c = o.message?.content ?? o.payload?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.filter((b) => b && (b.type === "text" || b.type === "input_text") && typeof b.text === "string").map((b) => b.text).join("\n");
  }
  return "";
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
      const raw = oneLine(userText(o).slice(0, 600)); // tool_result blocks are not text blocks: they give ""
      if (!raw) continue;
      if (raw.startsWith("<command-name>")) {
        const m = /^<command-name>\s*([^<]*?)\s*<\/command-name>/.exec(raw);
        if (m?.[1] && cmds.length < 2) cmds.push(m[1]);
      } else if (!NOT_TYPED.some((p) => raw.startsWith(p))) texts.push(raw);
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
// Returns { disabled?, busy?, backed, unchanged, skipped, errors, pruned, retitled, ms }.
export function runBackup(opts = {}) {
  const t0 = Date.now();
  const res = { backed: [], unchanged: 0, skipped: 0, errors: 0, pruned: 0, retitled: 0, ms: 0 };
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
    const index = readIndex(dir);
    const ctx = { quality, maxBytes };
    const attempt = (item) => {
      try {
        const r = backupOne(index, dir, item, ctx);
        if (r === "backed") res.backed.push(item.id);
        else if (r === "unchanged") res.unchanged++;
        else res.skipped++;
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
        return t0 - c.mtimeMs <= keepMs; // older than the retention window would be pruned at once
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
    for (const [id, e] of index) {
      if (e.title_v === TITLE_VERSION) continue;
      if (retitled >= limit || Date.now() - tRe + ((Number(e.bytes_raw) || 0) / 1e6) * EST_MS_PER_MB > budgetMs) break;
      try {
        const file = backupFilePath(id, e);
        if (!file) continue;
        const raw = brotliDecompressSync(readFileSync(file), { maxOutputLength: MAX_RAW_VIEW_BYTES });
        const sc = scanTranscript(raw.toString("utf8"));
        index.set(id, { ...e, title: sc.title, images: sc.images, title_v: TITLE_VERSION });
        retitled++;
      } catch {
        res.errors++;
      }
      touchLock(lock);
    }
    res.retitled = retitled;

    res.pruned = pruneIndex(index, dir, settings).length;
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
    const index = readIndex(dir);
    const removed = pruneIndex(index, dir, { keepDays: settings.keepDays, maxMb: settings.maxMb });
    if (removed.length) writeIndex(index, dir);
    return { removed };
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

const clip = (t) => {
  const s = typeof t === "string" ? t : t == null ? "" : String(t);
  return s.length > ENTRY_TEXT_MAX ? { text: s.slice(0, ENTRY_TEXT_MAX), truncated: true } : { text: s };
};

function stringify(v) {
  if (typeof v === "string") return v;
  if (v === undefined || v === null) return "";
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

function blockText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((b) => (typeof b === "string" ? b : isObj(b) ? (typeof b.text === "string" ? b.text : b.type === "image" ? "[image]" : stringify(b)) : stringify(b))).join("\n");
  }
  return stringify(content);
}

// JSONL text -> [{ i, ts, role: user|assistant|system|tool, kind: text|tool_use|tool_result|thinking|other, name?, text, truncated?, meta? }]
// meta: true marks harness-injected entries (system role, isMeta, compact summary, command output, system-reminder...).
// Image entries are { i, ts, role, kind: "image", media_type, bytes, ref }; ref is "<line>.<block>" or "<line>.<block>.<sub>".
// i is the 0-based line number in the file. Housekeeping lines (snapshots, hook output, api traces) are dropped.
export function normalizeEntries(text) {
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
    const push = (role, kind, body, name) => {
      const e = { i, ts, role, kind };
      if (name) e.name = String(name);
      Object.assign(e, clip(body));
      const t = e.text.trimStart();
      if (role === "system" || metaLine || (role === "user" && kind === "text" && (t.startsWith("<command-name>") || NOT_TYPED.some((p) => t.startsWith(p))))) e.meta = true;
      out.push(e);
    };
    // Image entries never carry the data: the dashboard fetches it by ref (see extractImage).
    const pushImage = (role, b, ref) => {
      const info = imageInfo(b);
      if (!info) return false;
      const e = { i, ts, role, kind: "image", media_type: info.media_type, bytes: info.bytes, ref };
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
            push("tool", "tool_use", stringify(b.input), b.name);
          } else if (b.type === "tool_result") {
            push("tool", "tool_result", blockText(b.content), toolNames.get(b.tool_use_id));
            if (Array.isArray(b.content)) b.content.forEach((x, si) => pushImage("tool", x, `${i}.${bi}.${si}`));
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
        push("tool", "tool_use", stringify(p.arguments), p.name);
      } else if (p.type === "function_call_output") push("tool", "tool_result", stringify(p.output), toolNames.get(p.call_id));
      else if (p.type === "reasoning") push("assistant", "thinking", blockText(p.summary));
    }
  }
  return out;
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
