// The /api/assets routes of the dashboard server: list, text, file by ticket, open folder. The repo is
// untrusted: every file is opened through lib/assets.mjs, and an answer never holds an absolute path.
// An <img> cannot send the X-Crew-Token header, so a file is asked for by a ticket: random, for one file,
// in memory only. No dependencies.

import { spawn as nodeSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { gitRoot, unsafeRoot } from "../hooks/lib.mjs";
import { ASSET_SORTS, ASSET_TYPES, DEFAULT_LIMIT, MAX_ASSETS, assertRepo, chatRoot, listAssets, openAsset, resolveFolder } from "../lib/assets.mjs";
import { IMAGE_REF_RE, extractImage, validTranscript } from "../lib/backup.mjs";
import { canonRepo } from "../lib/notes.mjs";
import { isNetworkPath } from "../lib/preview.mjs";
import { gitSafeEnv, guardedRoot } from "../lib/safety.mjs";

const PREFIX = "/api/assets";
const FILE_PREFIX = `${PREFIX}/file/`;
const MB = 1024 * 1024;
const TICKET_TTL_MS = 10 * 60_000;
const MAX_TICKETS = MAX_ASSETS; // a page that shows a whole list keeps every src
const MAX_STREAMS = 16;
const IDLE_MS = 60_000;
const CHUNK_BYTES = 256 * 1024;
const MAX_TEXT_BYTES = MB;
const MAX_LINE_BYTES = 64 * MB; // one transcript line: two of the largest images, as base64
const FOLDER_EVERY_MS = 1000;
const MAX_LIST_LIMIT = 200;
const SVG = "image/svg+xml";
const MAX_BYTES = { image: 50 * MB, video: 2048 * MB, audio: 2048 * MB };
// Sec-Fetch-Dest values that may load each type: never a document, a frame or a script.
const DESTS = { image: ["image"], video: ["video", "audio"], audio: ["video", "audio"] };

// Error code -> HTTP status. 403 is for the key alone: the page takes it as "the key was refused".
const STATUS = {
  BAD_INPUT: 400, BAD_PATH: 400, HIDDEN: 400, NOT_ASSET: 400, BAD_FOLDER: 400,
  UNKNOWN_REPO: 404, NOT_FOUND: 404, NO_GIT: 409, GIT_REFUSED: 409, TOO_LARGE: 413, TOO_SOON: 429,
  GIT_FAILED: 500, OPEN_FAILED: 500, STARTING: 503, BUSY: 503,
};
const RETRY = new Set(["TOO_SOON", "STARTING", "BUSY"]);
const IMAGE_ERRORS = { ENOENT: "NOT_FOUND", EINVAL: "BAD_INPUT", EMEDIA: "NOT_ASSET", E2BIG: "TOO_LARGE" };

const error = (code, message) => Object.assign(new Error(message), { code });

// What git and its settings say can name a folder of this computer.
function publicMessage({ code, message }) {
  if (!/[\\/]/.test(message)) return message;
  if (code === "GIT_REFUSED") return "git does not run here: a setting or file of this repo could start a program";
  if (code === "GIT_FAILED") return "git cannot list the files of this repo";
  return message;
}

// The strings of a JSON object with exactly these keys.
function strings(body, keys) {
  if (body === null || typeof body !== "object" || Object.keys(body).length !== keys.length || keys.some((k) => typeof body[k] !== "string")) {
    throw error("BAD_INPUT", `${keys.join(" and ")} are required, as strings, and nothing else`);
  }
  return body;
}

function listOptions(params) {
  const text = (key, max) => {
    const v = params.get(key) || undefined;
    if (v && (v.length > max || /\p{Cc}/u.test(v))) throw error("BAD_INPUT", `${key} must be plain text of at most ${max} characters`);
    return v;
  };
  const oneOf = (key, values) => {
    const v = params.get(key) || undefined;
    if (v && !values.includes(v)) throw error("BAD_INPUT", `${key} must be one of: ${values.join(", ")}`);
    return v;
  };
  const number = (key, def, min, max) => {
    const v = params.get(key) || String(def);
    if (!/^\d{1,9}$/.test(v) || Number(v) < min || Number(v) > max) throw error("BAD_INPUT", `${key} must be an integer from ${min} to ${max}`);
    return Number(v);
  };
  return {
    type: oneOf("type", ASSET_TYPES),
    folder: text("folder", 4096),
    q: text("q", 200),
    sort: oneOf("sort", ASSET_SORTS),
    offset: number("offset", 0, 0, 999_999_999),
    limit: number("limit", DEFAULT_LIMIT, 1, MAX_LIST_LIMIT),
  };
}

// The first bytes of a file as text. A character that the cut splits is left out.
async function readText(handle) {
  const bytes = Buffer.alloc(MAX_TEXT_BYTES + 1);
  let size = 0;
  while (size < bytes.length) {
    const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
    if (!bytesRead) break;
    size += bytesRead;
  }
  const cut = size > MAX_TEXT_BYTES;
  return { text: new TextDecoder().decode(bytes.subarray(0, Math.min(size, MAX_TEXT_BYTES)), { stream: cut }), cut };
}

// A known folder can lie below the top of its repo: the repo is what is shown. A nested repo is its own.
// A home folder or drive that is a repo (dotfiles) does not stand for the folders in it.
const rootOf = (folder) => {
  const root = gitRoot(folder);
  return root && !unsafeRoot(root) ? root : folder;
};

// The checked file of a transcript that a request names.
function localTranscript(transcript) {
  if (isNetworkPath(transcript) || !isAbsolute(transcript) || isNetworkPath(resolve(transcript))) {
    throw error("BAD_PATH", "the transcript must be an absolute path, not a network or device path");
  }
  const file = validTranscript(transcript);
  if (!file) throw error("NOT_FOUND", "no such transcript");
  return file;
}

// The repo of a chat needs no listing: its transcript says that Claude worked there.
async function repoOfChat(repo, transcript) {
  const root = await chatRoot(localTranscript(transcript).path);
  return root && isAbsolute(repo) && canonRepo(root) === canonRepo(repo) ? { root } : null;
}

// Each read holds one line of up to MAX_LINE_BYTES.
const MAX_TRANSCRIPT_READS = 2;
let transcriptReads = 0;

// Line `wanted` of a transcript, counted from 0 and split at "\n" only; empty when there is none.
async function transcriptLine(path, wanted, signal) {
  const parts = [];
  let line = 0;
  let size = 0;
  // No limit on the way there: a ref counts from the start of the file.
  for await (const chunk of createReadStream(path, { highWaterMark: MB, signal })) {
    let start = 0;
    while (line < wanted) {
      const nl = chunk.indexOf(10, start);
      if (nl === -1) break;
      start = nl + 1;
      line++;
    }
    if (line < wanted) continue;
    const nl = chunk.indexOf(10, start);
    const part = chunk.subarray(start, nl === -1 ? chunk.length : nl);
    size += part.length;
    if (size > MAX_LINE_BYTES) throw error("TOO_LARGE", "image too large");
    parts.push(part);
    if (nl !== -1) break;
  }
  return Buffer.concat(parts);
}

// The image block that `ref` names. Nothing else of the transcript leaves this function.
async function transcriptImage({ transcript, ref }, signal) {
  if (!IMAGE_REF_RE.test(ref)) throw error("BAD_INPUT", "ref must look like 12.0 or 12.0.1");
  const file = localTranscript(transcript);
  if (transcriptReads >= MAX_TRANSCRIPT_READS) throw error("BUSY", "too many images of a chat are being read");
  transcriptReads++;
  try {
    const line = await transcriptLine(file.path, Number(ref.split(".")[0]), signal);
    const { media_type: mime, data } = extractImage(line, ref.replace(/^\d+/, "0"));
    return { type: "image", mime, size: data.length, read: async (at, length) => data.subarray(at, at + length), close: async () => {} };
  } catch (e) {
    if (e.code === "TOO_LARGE") throw e;
    throw error(IMAGE_ERRORS[e.code] ?? "NOT_FOUND", IMAGE_ERRORS[e.code] ? e.message : "the transcript cannot be read");
  } finally {
    transcriptReads--;
  }
}

// What a ticket or a link points at, opened: { type, mime, size, read(at, length), close() }.
async function openTarget(target, signal) {
  if (target.transcript !== undefined) return transcriptImage(target, signal);
  assertRepo(target.repo);
  const { handle, ...info } = await openAsset(target.repo, target.path);
  const read = async (at, length) => {
    const { buffer, bytesRead } = await handle.read(Buffer.allocUnsafe(length), 0, length, at);
    return buffer.subarray(0, bytesRead);
  };
  return { ...info, read, close: () => handle.close() };
}

const tooLarge = ({ mime, type, size }) => size > (mime === SVG ? MB : MAX_BYTES[type]);

// The one range that the request asks for: { from, to }, null for the whole file, or "none" when it lies
// outside the file. Several ranges, another unit and a malformed header give the whole file. So does
// If-Range: no answer has a validator that it could match.
function rangeOf(req, size) {
  const m = /^bytes=[ \t]*(\d*)-(\d*)[ \t]*$/i.exec(req.headers.range ?? "");
  if (!m || req.method !== "GET" || req.headers["if-range"] !== undefined) return null;
  const [first, last] = [m[1], m[2]];
  if (first === "" && last === "") return null;
  if (first === "") return Number(last) && size ? { from: Math.max(0, size - Number(last)), to: size - 1 } : "none";
  if (last !== "" && Number(last) < Number(first)) return null;
  if (Number(first) >= size) return "none";
  return { from: Number(first), to: last === "" ? size - 1 : Math.min(Number(last), size - 1) };
}

// Writes the bytes at the client's pace and returns when the answer is out, or the client is gone.
async function pump(req, res, source, { from, to }) {
  let wake = () => {};
  let gone = req.socket.destroyed;
  const turn = () => new Promise((done) => (wake = done));
  const end = () => {
    gone = true;
    wake();
  };
  res.on("drain", () => wake());
  res.on("close", end);
  // A response that waits for an earlier one of its connection does not hear that the connection is lost.
  req.socket.once("close", end);
  for (let at = from; at <= to && !gone; ) {
    const chunk = await source.read(at, Math.min(CHUNK_BYTES, to - at + 1));
    if (gone) return;
    if (!chunk.length) return void res.destroy(); // shorter by now: the announced length cannot be met
    at += chunk.length;
    if (!res.write(chunk)) await turn();
  }
  if (!gone) res.end();
  while (!gone) await turn();
  req.socket.off("close", end);
}

// ---- Open folder ----

// Letters and digits of any script (some need combining marks), space and _ - . ( ) between separators.
const PLAIN_FOLDER = sep === "\\" ? /^[A-Za-z]:\\[\p{L}\p{M}\p{Nd} _.()\\-]*$/u : /^\/[\p{L}\p{M}\p{Nd} _.()/-]*$/u;
const SYSTEM_ROOT = /^[A-Za-z]:\\[\w .-]+(\\[\w .-]+)*$/;

// The program that shows the folder, with its arguments and its working folder. No shell.
function opener(platform, env, folder, name) {
  if (platform === "darwin") return { command: "/usr/bin/open", args: ["-R", join(folder, name)], cwd: "/" };
  if (platform !== "win32") return { command: "/usr/bin/xdg-open", args: [folder], cwd: "/" };
  const root = env[Object.keys(env).find((key) => key.toUpperCase() === "SYSTEMROOT")];
  if (!SYSTEM_ROOT.test(root ?? "") || root.split("\\").includes("..")) throw error("OPEN_FAILED", "the Windows folder is not known: SystemRoot is not usable");
  return { command: `${root}\\explorer.exe`, args: [folder], cwd: root };
}

// knownRepos: the folders the dashboard lists, all local and absolute; throws STARTING. guard and origin: why
// a request is refused, with and without the token. The rest: what the server gives, or a test replaces.
export function createAssetRoutes({
  knownRepos, guard, origin, readBody, coded, sendJson, headers,
  now = () => performance.now(), spawn = nodeSpawn, platform = process.platform, env = process.env, idleMs = IDLE_MS,
}) {
  const tickets = new Map(); // ticket -> { key, target, expires }, the one unused for longest first
  const byKey = new Map(); // key -> ticket
  let streams = 0;
  let lastFolder = -Infinity;

  // What a request names, a known folder or the top of the repo of one: { root, listed }, or null. The path
  // that is used comes from the known folder, never from the request. listed: that folder, as the page has it.
  function matchRepo(given) {
    if (given.length > 1000 || !isAbsolute(given) || isNetworkPath(given)) return null;
    const key = canonRepo(given);
    const known = knownRepos();
    const listed = known.find((r) => canonRepo(r) === key) ?? known.find((r) => canonRepo(rootOf(r)) === key);
    // A listed home folder or drive is refused, whatever it holds.
    return listed === undefined || unsafeRoot(listed) ? null : { root: rootOf(listed), listed };
  }

  const unknownRepo = () => error("UNKNOWN_REPO", "repo must be one of the repos the dashboard lists");

  function findRepo(given) {
    const found = matchRepo(given);
    if (!found) throw unknownRepo();
    return found.root;
  }

  function drop(ticket) {
    byKey.delete(tickets.get(ticket).key);
    tickets.delete(ticket);
  }

  // The live entry of a ticket, which starts its time again; or undefined.
  function use(ticket) {
    const entry = tickets.get(ticket);
    if (!entry) return undefined;
    if (entry.expires <= now()) return void drop(ticket);
    entry.expires = now() + TICKET_TTL_MS;
    tickets.delete(ticket);
    tickets.set(ticket, entry);
    return entry;
  }

  // The URL of a file. The same file gives the same URL while its ticket lives; a changed one gives a new
  // URL, so that the page does not go on showing the old picture.
  function srcOf(target) {
    const { repo, path, size, mtime, transcript, ref } = target;
    const key = JSON.stringify(transcript === undefined ? [canonRepo(repo), path, size, mtime] : [transcript, ref]);
    let ticket = byKey.get(key);
    if (!ticket || !use(ticket)) {
      ticket = randomBytes(32).toString("base64url");
      tickets.set(ticket, { key, target, expires: now() + TICKET_TTL_MS });
      byKey.set(key, ticket);
      if (tickets.size > MAX_TICKETS) drop(tickets.keys().next().value);
    }
    return FILE_PREFIX + ticket;
  }

  async function list(res, params) {
    const options = listOptions(params);
    const repo = findRepo(params.get("repo") ?? "");
    const found = await listAssets(repo, options);
    const items = found.items.map((item) => (item.type === "text" ? item : { ...item, src: srcOf({ repo, path: item.path, size: item.size, mtime: item.mtime }) }));
    return sendJson(res, 200, { ...found, items });
  }

  async function text(res, params) {
    const repo = findRepo(params.get("repo") ?? "");
    assertRepo(repo);
    const { handle, type } = await openAsset(repo, params.get("path") ?? "");
    try {
      if (type !== "text") throw error("NOT_ASSET", "not a text file");
      return sendJson(res, 200, await readText(handle));
    } finally {
      await handle.close();
    }
  }

  async function folder(req, res) {
    const body = await readBody(req, res);
    if (body === null) return;
    const { repo: given, path } = strings(body, ["repo", "path"]);
    const repo = findRepo(given);
    assertRepo(repo);
    const dir = await resolveFolder(repo, path);
    if (!PLAIN_FOLDER.test(dir)) {
      throw error("BAD_FOLDER", "This folder is not opened: a folder name on the way to it has a character other than letters, digits, spaces and _ - . ( )");
    }
    const { command, args, cwd } = opener(platform, env, dir, path.split("/").pop());
    const childEnv = gitSafeEnv(env, platform, { root: guardedRoot(repo) });
    if ((await resolveFolder(repo, path)) !== dir) throw error("NOT_FOUND", "the folder changed while it was opened");
    if (now() - lastFolder < FOLDER_EVERY_MS) throw error("TOO_SOON", "a folder was opened a moment ago: try again in a second");
    lastFolder = now();
    await new Promise((done, reject) => {
      // No windowsHide: it would hide the window of the file manager. Its exit code says nothing.
      const child = spawn(command, args, { cwd, env: childEnv, shell: false, detached: true, stdio: "ignore" });
      child.on("spawn", done);
      child.on("error", () => reject(error("OPEN_FAILED", "the file manager did not start")));
      child.unref();
    });
    return sendJson(res, 200, { ok: true });
  }

  async function file(req, res, ticket) {
    const entry = use(ticket);
    if (!entry) return coded(res, 404, "NOT_FOUND", "unknown or expired link");
    if (streams >= MAX_STREAMS) return coded(res, 503, "BUSY", "too many files are being sent", { "Retry-After": "1" });
    streams++;
    let source;
    // Ends the read of a transcript when the client leaves.
    const left = new AbortController();
    const leave = () => left.abort();
    res.on("close", leave);
    if (req.socket.destroyed) leave();
    try {
      try {
        source = await openTarget(entry.target, left.signal);
      } catch (e) {
        if (left.signal.aborted) return;
        if (e.code === "BUSY") return refuse(res, e);
        return coded(res, 404, "NOT_FOUND", "the file is gone, or it is another one by now");
      }
      const { type, mime, size } = source;
      const dest = req.headers["sec-fetch-dest"];
      // An SVG can hold a script, which an <img> never runs: a browser that does not say what it wants gets none.
      if (dest === undefined ? mime === SVG : !DESTS[type].includes(dest)) return coded(res, 403, "BAD_DEST", "this file is only for the dashboard page");
      if (tooLarge(source)) return coded(res, 413, "TOO_LARGE", "the file is too large to show here");
      const range = rangeOf(req, size);
      if (range === "none") return coded(res, 416, "BAD_RANGE", "the range is outside the file", { "Content-Range": `bytes */${size}`, "Accept-Ranges": "bytes" });
      const { from, to } = range ?? { from: 0, to: size - 1 };
      res.setTimeout(idleMs, () => res.destroy());
      res.writeHead(range ? 206 : 200, {
        ...headers,
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        "Content-Type": mime,
        "Content-Disposition": "inline",
        "Content-Length": to - from + 1,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        ...(range ? { "Content-Range": `bytes ${from}-${to}/${size}` } : {}),
      });
      if (req.method === "HEAD") return void res.end();
      await pump(req, res, source, { from, to });
    } finally {
      streams--;
      await source?.close();
    }
  }

  // Answers for a coded error; any other one is ours. status: one for all codes but UNKNOWN_REPO and BUSY.
  function refuse(res, e, status) {
    if (res.headersSent) return void res.destroy();
    if (!Object.hasOwn(STATUS, e?.code ?? "")) {
      console.error("assets failed: " + (e?.message ?? String(e)));
      return coded(res, 500, "INTERNAL", "assets operation failed");
    }
    const answer = status && e.code !== "UNKNOWN_REPO" && e.code !== "BUSY" ? status : STATUS[e.code];
    return coded(res, answer, e.code, publicMessage(e), RETRY.has(e.code) ? { "Retry-After": "1" } : undefined);
  }

  async function route(req, res, url) {
    const path = url.pathname;
    const isFile = path.startsWith(FILE_PREFIX);
    const refusal = isFile ? origin(req) : guard(req);
    if (refusal) return coded(res, 403, "FORBIDDEN", refusal, req.method === "GET" ? undefined : { Connection: "close" });
    const allow = isFile ? "GET, HEAD" : { [PREFIX]: "GET", [`${PREFIX}/text`]: "GET", [`${PREFIX}/folder`]: "POST" }[path];
    if (!allow) return coded(res, 404, "NOT_FOUND", "not found");
    if (!allow.split(", ").includes(req.method)) return coded(res, 405, "BAD_METHOD", "method not allowed", { Allow: allow });
    if (isFile) return file(req, res, path.slice(FILE_PREFIX.length));
    if (path === PREFIX) return list(res, url.searchParams);
    return allow === "POST" ? folder(req, res) : text(res, url.searchParams);
  }

  return {
    // Whether the path is one of these routes; if so, it is answered.
    handle(req, res, url) {
      if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`)) return false;
      route(req, res, url).catch((e) => refuse(res, e));
      return true;
    },
    // Checks what a one-time link shall show, and returns what to keep with its code. Throws a coded error.
    async checkOpen(open) {
      const withChat = open !== null && typeof open === "object" && "transcript" in open;
      const fromChat = withChat && ("ref" in open || !("repo" in open));
      const given = strings(open, fromChat ? ["transcript", "ref"] : withChat ? ["repo", "path", "transcript"] : ["repo", "path"]);
      let target;
      if (fromChat) target = { transcript: given.transcript, ref: given.ref };
      else {
        const found = matchRepo(given.repo) ?? (withChat ? await repoOfChat(given.repo, given.transcript) : null);
        if (!found) throw unknownRepo();
        target = { repo: found.root, listed: found.listed, path: given.path };
      }
      const source = await openTarget(target);
      await source.close();
      if (source.type !== "image") throw error("NOT_ASSET", "not an image");
      if (tooLarge(source)) throw error("TOO_LARGE", "the image is too large to show");
      return fromChat ? { ...target, name: "Image of the chat" } : { ...target, name: source.name, size: source.size, mtime: source.mtime };
    },
    // What the page gets for it when the code is redeemed.
    openOut: (target) => ({
      ...(target.listed === undefined ? {} : { repo: target.listed }),
      ...(target.path === undefined ? {} : { path: target.path }),
      name: target.name,
      src: srcOf(target),
    }),
    refuse,
  };
}
