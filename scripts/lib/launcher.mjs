// Writes a small `crew` command launcher into a bin folder, pointing at the
// current plugin root. Fast, idempotent, never throws.
import fs from "node:fs";
import path from "node:path";

const SH = "crew";
const CMD = "crew.cmd";

function parseVersion(v) {
  const m = /^v?(\d+(?:\.\d+)*)/.exec(String(v ?? "").trim());
  return m ? m[1].split(".").map(Number) : null;
}

// >0 when a is higher than b. A non-parsable version counts as lower.
function cmpVersion(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

function parseHeader(text) {
  const m = /^(?:#|rem) agents-crew v=(\S*) root=(.*?)\r?$/m.exec(text);
  return m ? { version: m[1], root: m[2] } : null;
}

function readHeader(file) {
  try {
    return parseHeader(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function readLauncher(dir) {
  return readHeader(path.join(dir, SH)) || readHeader(path.join(dir, CMD));
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {}
}

function writeAtomic(file, content, mode) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, mode ? { mode } : undefined);
  if (mode) {
    try { fs.chmodSync(tmp, mode); } catch {}
  }
  let err;
  for (let i = 0; i < 6; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      err = e;
      if (e.code !== "EPERM" && e.code !== "EBUSY") break;
      sleepSync(20 * (i + 1));
    }
  }
  try { fs.unlinkSync(tmp); } catch {}
  throw err;
}

function sameRoot(a, b) {
  const n = (p) => String(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
}

// Write one launcher file unless identical or an existing newer install owns it.
// Returns { changed, skipped }.
function place(file, content, version, root, mode) {
  let existing = null;
  try { existing = fs.readFileSync(file, "utf8"); } catch {}
  if (existing === content) return { changed: false, skipped: null };
  if (existing !== null) {
    const h = parseHeader(existing);
    if (h && !sameRoot(h.root, root) && fs.existsSync(h.root) && cmpVersion(h.version, version) > 0) {
      return { changed: false, skipped: "newer install present" };
    }
  }
  writeAtomic(file, content, mode);
  return { changed: true, skipped: null };
}

export function ensureLauncher({ root, version, dir }) {
  const win = process.platform === "win32";
  const target = path.join(dir || "", win ? CMD : SH);
  try {
    if (!root || !dir) return { path: target, changed: false, skipped: "missing root or dir" };
    const ver = String(version ?? "").replace(/\s+/g, "");
    if (/[\r\n]/.test(root)) return { path: target, changed: false, skipped: "unsafe path" };
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); // owner only; ignored on Windows

    let changed = false;
    let skipped = null;

    const shRoot = win ? root.replace(/\\/g, "/") : root;
    const shScript = `${shRoot.replace(/\/+$/, "")}/scripts/crew.mjs`.replace(/'/g, "'\\''");
    const sh =
      `#!/bin/sh\n# agents-crew v=${ver} root=${shRoot}\nexec node '${shScript}' "$@"\n`;
    const r1 = place(path.join(dir, SH), sh, ver, root, 0o755);
    changed ||= r1.changed;
    skipped ||= r1.skipped;

    if (win) {
      if (/[%"]/.test(root)) {
        skipped ||= "unsafe path";
      } else {
        const winRoot = root.replace(/\//g, "\\").replace(/\\+$/, "");
        const cmd =
          `@echo off\r\nrem agents-crew v=${ver} root=${winRoot}\r\nnode "${winRoot}\\scripts\\crew.mjs" %*\r\n`;
        const r2 = place(path.join(dir, CMD), cmd, ver, root);
        changed ||= r2.changed;
        skipped ||= r2.skipped;
      }
    }
    return { path: target, changed, skipped };
  } catch (e) {
    return { path: target, changed: false, skipped: String(e?.message || e) };
  }
}
