import "./account-home.mjs"; // first: a temp home folder for this run and its children
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureLauncher, readLauncher } from "../scripts/lib/launcher.mjs";

const win = process.platform === "win32";

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "launcher-"));
}
function mkRoot(base, name) {
  const r = path.join(base, name);
  fs.mkdirSync(r, { recursive: true });
  return r;
}

test("writes launcher content for this OS", () => {
  const base = tmp();
  try {
    const root = mkRoot(base, "plugin");
    const dir = path.join(base, "bin");
    const r = ensureLauncher({ root, version: "0.2.0", dir });
    assert.equal(r.changed, true);
    assert.equal(r.path, path.join(dir, win ? "crew.cmd" : "crew"));
    const sh = fs.readFileSync(path.join(dir, "crew"), "utf8");
    const shRoot = win ? root.replace(/\\/g, "/") : root;
    const real = fs.realpathSync.native(process.execPath);
    const nodeExe = win ? real.replace(/\\/g, "/") : real;
    assert.equal(
      sh,
      `#!/bin/sh\n# agents-crew v=0.2.0 root=${shRoot}\nnode='${nodeExe}'\n[ -x "$node" ] || node=node\nexec "$node" '${shRoot}/scripts/crew.mjs' "$@"\n`,
    );
    if (win) {
      const cmd = fs.readFileSync(path.join(dir, "crew.cmd"), "utf8");
      assert.ok(cmd.startsWith(`@echo off\r\nrem agents-crew v=0.2.0 root=${root}\r\nsetlocal\r\nset "NoDefaultCurrentDirectoryInExePath=1"\r\nset "AC_NODE=node"\r\nif exist "`), cmd);
      assert.ok(cmd.endsWith('\\scripts\\crew.mjs" %*\r\n'), cmd);
      assert.match(cmd, /\r\n"%AC_NODE%" "/);
      assert.ok(!fs.existsSync(path.join(dir, "crew.ps1")));
    } else {
      assert.ok(!fs.existsSync(path.join(dir, "crew.cmd")));
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("escapes single quote in root", () => {
  const base = tmp();
  try {
    const root = mkRoot(base, "it's here");
    const dir = path.join(base, "bin");
    ensureLauncher({ root, version: "1.0.0", dir });
    const sh = fs.readFileSync(path.join(dir, "crew"), "utf8");
    const shRoot = win ? root.replace(/\\/g, "/") : root;
    assert.ok(sh.includes(`exec "$node" '${shRoot.replace(/'/g, "'\\''")}/scripts/crew.mjs' "$@"`));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("no rewrite when identical", () => {
  const base = tmp();
  try {
    const root = mkRoot(base, "plugin");
    const dir = path.join(base, "bin");
    const r1 = ensureLauncher({ root, version: "0.2.0", dir });
    const m1 = fs.statSync(r1.path).mtimeMs;
    const r2 = ensureLauncher({ root, version: "0.2.0", dir });
    assert.equal(r2.changed, false);
    assert.equal(fs.statSync(r2.path).mtimeMs, m1);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("no downgrade when existing root exists with higher version", () => {
  const base = tmp();
  try {
    const newRoot = mkRoot(base, "new");
    const oldRoot = mkRoot(base, "old");
    const dir = path.join(base, "bin");
    ensureLauncher({ root: newRoot, version: "0.10.0", dir });
    const r = ensureLauncher({ root: oldRoot, version: "0.9.0", dir });
    assert.equal(r.changed, false);
    assert.ok(r.skipped);
    assert.equal(readLauncher(dir).version, "0.10.0");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("upgrades when existing version is lower", () => {
  const base = tmp();
  try {
    const a = mkRoot(base, "a");
    const b = mkRoot(base, "b");
    const dir = path.join(base, "bin");
    ensureLauncher({ root: a, version: "0.9.0", dir });
    const r = ensureLauncher({ root: b, version: "0.10.0", dir });
    assert.equal(r.changed, true);
    assert.equal(readLauncher(dir).version, "0.10.0");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("rewrites when old root is gone", () => {
  const base = tmp();
  try {
    const oldRoot = mkRoot(base, "old");
    const newRoot = mkRoot(base, "new");
    const dir = path.join(base, "bin");
    ensureLauncher({ root: oldRoot, version: "9.0.0", dir });
    fs.rmSync(oldRoot, { recursive: true });
    const r = ensureLauncher({ root: newRoot, version: "0.2.0", dir });
    assert.equal(r.changed, true);
    assert.equal(readLauncher(dir).version, "0.2.0");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("unsafe % root skips crew.cmd on win32", { skip: !win }, () => {
  const base = tmp();
  try {
    const root = mkRoot(base, "100%x");
    const dir = path.join(base, "bin");
    const r = ensureLauncher({ root, version: "0.2.0", dir });
    assert.equal(r.skipped, "unsafe path");
    assert.ok(!fs.existsSync(path.join(dir, "crew.cmd")));
    assert.ok(fs.existsSync(path.join(dir, "crew")));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("exec bit set on POSIX", { skip: win }, () => {
  const base = tmp();
  try {
    const root = mkRoot(base, "plugin");
    const dir = path.join(base, "bin");
    const r = ensureLauncher({ root, version: "0.2.0", dir });
    assert.equal(fs.statSync(r.path).mode & 0o111, 0o111);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("readLauncher round trip and null when absent", () => {
  const base = tmp();
  try {
    const root = mkRoot(base, "my plugin");
    const dir = path.join(base, "bin");
    assert.equal(readLauncher(dir), null);
    ensureLauncher({ root, version: "1.2.3", dir });
    const h = readLauncher(dir);
    assert.equal(h.version, "1.2.3");
    assert.equal(h.root.replace(/\\/g, "/"), root.replace(/\\/g, "/"));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("never throws", () => {
  const r = ensureLauncher({ root: undefined, version: "1", dir: undefined });
  assert.equal(r.changed, false);
  assert.ok(r.skipped);
});

test("creates a new bin folder owner-only on POSIX", { skip: process.platform === "win32" }, () => {
  const base = tmp();
  try {
    const root = mkRoot(base, "plugin");
    const dir = path.join(base, "a", "bin");
    ensureLauncher({ root, version: "0.2.0", dir });
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
