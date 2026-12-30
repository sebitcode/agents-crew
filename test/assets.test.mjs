// Assets of an untrusted repo and images of a chat. Real git and temporary folders only.
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fs from "node:fs";
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { repoUrl, rmTemp, tempDir } from "./helpers.mjs";

// The long name: the temp folder of Windows can come as an 8.3 one.
const base = realpathSync.native(tempDir("crew-assets-"));
after(() => rmTemp(base));
const win = process.platform === "win32";
// No user or system git config: the machine's own settings must not decide these tests.
Object.assign(process.env, { HOME: base, USERPROFILE: base, AGENTS_CREW_LOG_DIR: join(base, "log"), GIT_CONFIG_GLOBAL: join(base, "nogit"), GIT_CONFIG_NOSYSTEM: "1" });
delete process.env.GIT_CONFIG_COUNT;

const A = await import(repoUrl("scripts/lib/assets.mjs"));
const { extractImage } = await import(repoUrl("scripts/lib/backup.mjs"));
const { openAsset, resolveFolder, listAssets, chatImages } = A;

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", "-c", "core.autocrlf=false", ...args], { cwd, stdio: "pipe" });
let count = 0;
// files: { path: text }. Returns the folder of a new git repo.
function repo(files = {}, { init = true } = {}) {
  const root = join(base, `r${++count}`);
  mkdirSync(root, { recursive: true });
  if (init) git(root, "init", "-q");
  for (const [path, text] of Object.entries(files)) put(root, path, text);
  return root;
}
function put(root, path, text = "x") {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
const code = (want) => (error) => error.code === want || assert.fail(`${want} wanted, got ${error.code}: ${error.message}`);
// The same answer from both functions that check a path.
async function refused(root, path, want) {
  await assert.rejects(openAsset(root, path), code(want), JSON.stringify(path));
  await assert.rejects(resolveFolder(root, path), code(want), JSON.stringify(path));
}
const paths = (list) => list.items.map((item) => item.path);
// Replaces functions of a built-in module while `run` works.
async function patched(module, replacements, run) {
  const real = Object.fromEntries(Object.keys(replacements).map((name) => [name, module[name]]));
  Object.assign(module, replacements);
  syncBuiltinESMExports();
  try {
    return await run();
  } finally {
    Object.assign(module, real);
    syncBuiltinESMExports();
  }
}
// A link, or the reason why this system cannot make one.
function link(target, at, type) {
  try {
    symlinkSync(target, at, type);
    return null;
  } catch (error) {
    return `no link here: ${error.code}`;
  }
}

describe("openAsset and resolveFolder", () => {
  const root = repo({ "a.png": "12345", "img/deep/ü b.JPG": "x", "doc.md": "# t", "page.html": "x", "prog.js": "x", "noext": "x" });

  test("opens an asset with its size, type and MIME type", async () => {
    utimesSync(join(root, "a.png"), 1000, 1000.5);
    const { handle, ...info } = await openAsset(root, "a.png");
    assert.equal(await handle.readFile("utf8"), "12345");
    await handle.close();
    assert.deepEqual(info, { size: 5, mtime: 1000500, type: "image", mime: "image/png", name: "a.png" });

    const text = await openAsset(root, "doc.md");
    await text.handle.close();
    assert.deepEqual([text.type, text.mime], ["text", "text/plain; charset=utf-8"]);
    const deep = await openAsset(root, "img/deep/ü b.JPG");
    await deep.handle.close();
    assert.deepEqual([deep.mime, deep.name], ["image/jpeg", "ü b.JPG"]);
    assert.equal(await resolveFolder(root, "img/deep/ü b.JPG"), join(root, "img", "deep"));
    assert.equal(await resolveFolder(root, "a.png"), root);
  });

  test("refuses a path that is not a plain relative one", async () => {
    const bad = [
      "", "/a.png", "C:/a.png", "C:a.png", "img\\a.png", "a.png:stream", "a.png::$DATA", "../a.png", "img/../a.png", "..", ".", "./a.png",
      "img//a.png", "img/", "a\0.png", "a\n.png", "a\x7f.png", "a.png.", "a.png ", "img./a.png", "img /a.png", "LONGNA~1.PNG", "IMG~2/a.png",
      "con", "CON.png", "nul.tar.png", "aux/a.png", "img/com1.png", "LPT9.txt", "com¹.png", "prn .png", "conin$.png", "//host.invalid/a.png",
      null, undefined, 7, ["a.png"], `${"a/".repeat(3000)}a.png`,
    ];
    for (const path of bad) await refused(root, path, "BAD_PATH");
  });

  test("refuses a repo on a network path by its name alone", async () => {
    for (const at of ["\\\\host.invalid\\share", "//host.invalid/share", "\\\\?\\C:\\x", "\\\\.\\C:\\x", "\\??\\C:\\x", "", null]) {
      await refused(at, "a.png", "BAD_PATH");
      await assert.rejects(listAssets(at), code("BAD_PATH"));
    }
  });

  test("refuses what is missing or no asset", async () => {
    mkdirSync(join(root, "folder.png"), { recursive: true });
    for (const path of ["none.png", "none/a.png", "a.png/b.png"]) await refused(root, path, "NOT_FOUND");
    for (const path of ["page.html", "page.htm", "prog.js", "noext", "img", "folder.png", ".png"]) await refused(root, path, "NOT_ASSET");
    await refused(join(base, "nowhere"), "a.png", "NOT_FOUND");
  });

  test("a wrong case is refused", async () => {
    await refused(root, "A.png", "NOT_FOUND");
    await refused(root, "IMG/deep/ü b.JPG", "NOT_FOUND");
  });

  test("refuses names that look like a secret, also when they do not exist", async () => {
    const secret = [
      ".env.txt", ".ENV.local.json", ".envrc/a.png", ".git/a.png", "sub/.GIT/a.txt", ".ssh/a.txt", ".aws/a.json", ".gnupg/a.txt", ".kube/a.json",
      "x.pem", "x.KEY", "x.p12", "x.pfx", "x.jks", "x.keystore", "x.ppk", "x.asc", "x.gpg", "x.kdbx", "x.crt", "x.cer", "x.der", "server.key.txt",
      "id_rsa", "id_rsa.txt", "my-id_ed25519.txt", ".npmrc", ".netrc", ".pypirc", ".htpasswd",
      "secret.json", "client_secrets.json", "clientSecret.json", "my-credential.txt", "credentials.csv", "Password.txt", "PASSWORDS.txt", "PassWord.txt",
      "passwd.txt", "api-token.json", "apiToken.json", "APIToken.json", "token2.txt", "private.png", "private/a.png", "a/myPrivateThings/b.png",
    ];
    for (const path of secret) await refused(root, path, "HIDDEN");
    for (const path of ["design-tokens.json", "tokens.json", "privateer.png", "keyboard.png", "monkey.png", "secretary.txt", "environment.md", "grid_rsa.png", "key.png"]) {
      put(root, path);
      await (await openAsset(root, path)).handle.close();
    }
  });

  test("in data files, names that speak of keys or sign-ins are secrets too", async () => {
    const secret = [
      "key.json", "api-keys.txt", "apikey.csv", "apiKey.json", "jwt.json", "bearer.txt", "mnemonic.txt", "cookie.json", "cookies.txt", "auth.json", "wallet.csv",
      "recovery-codes.txt", "serviceAccountKey.json", "service-account.json", "my_service_account.txt", "a/b/AuthConfig.JSON",
    ];
    for (const path of secret) await refused(root, path, "HIDDEN");
    for (const path of [
      "design-tokens.json", "keyboard.json", "monkey.txt", "author.json", "package.json", "key-visual.png", "auth.md", "wallet.png", "cookie.mp4",
      "auth/package.json", "account-service.json", "service.json",
    ]) {
      put(root, path);
      await (await openAsset(root, path)).handle.close();
    }
  });

  test("a hard link is refused: it can be a file from outside the repo", async () => {
    const box = repo({ "a.png": "x", "img/own.png": "1" });
    put(base, "outside-hard.txt", "private");
    linkSync(join(base, "outside-hard.txt"), join(box, "img", "note.txt"));
    await refused(box, "img/note.txt", "BAD_PATH");
    const list = await listAssets(box);
    assert.deepEqual([paths(list).sort(), list.hidden], [["a.png", "img/own.png"], 1]);
  });

  test("a hard link made between the check and the open is refused", async () => {
    const box = repo({ "a.png": "good" }, { init: false });
    const { open } = fsPromises;
    let handle;
    const linked = async (file, flags) => {
      linkSync(file, join(box, "second.png"));
      return (handle = await open(file, flags));
    };
    await patched(fsPromises, { open: linked }, () => assert.rejects(openAsset(box, "a.png"), code("BAD_PATH")));
    assert.equal(handle.fd, -1);
  });

  test("a link to a folder is refused, a junction on Windows", async (t) => {
    const outside = join(base, "outside");
    put(outside, "a.png");
    const why = link(outside, join(root, "linked"), "junction") ?? link(join(root, "img"), join(root, "inner"), "junction");
    if (why) return t.skip(why);
    await refused(root, "linked/a.png", "BAD_PATH");
    await refused(root, "inner/deep/ü b.JPG", "BAD_PATH");
    rmSync(join(root, "linked"));
    rmSync(join(root, "inner"));
  });

  test("a link to a file is refused", async (t) => {
    const why = link(join(root, "a.png"), join(root, "link.png"), "file");
    if (why) return t.skip(why);
    await refused(root, "link.png", "BAD_PATH");
    rmSync(join(root, "link.png"));
  });

  test("the repo itself may be reached through a link", async (t) => {
    const at = join(base, "way-in");
    const why = link(root, at, "junction");
    if (why) return t.skip(why);
    assert.equal(await resolveFolder(at, "a.png"), root);
  });

  test("a file swapped between the check and the open is refused and its handle closed", async () => {
    const box = repo({ "a.png": "good", "other.png": "evil" }, { init: false });
    const { open } = fsPromises;
    let handle;
    const swap = async (file, flags) => {
      renameSync(join(box, "other.png"), file);
      return (handle = await open(file, flags));
    };
    await patched(fsPromises, { open: swap }, () => assert.rejects(openAsset(box, "a.png"), code("NOT_FOUND")));
    assert.equal(handle.fd, -1);
  });

  test("a folder swapped for a link between the check and the open is refused", async (t) => {
    const box = repo({ "img/a.png": "good" }, { init: false });
    const probe = link(base, join(box, "probe"), "junction");
    if (probe) return t.skip(probe);
    const { open } = fsPromises;
    const swap = async (file, flags) => {
      // The very same file, reached through a link: only the second look at the real path sees it.
      renameSync(join(box, "img"), join(box, "moved"));
      symlinkSync(join(box, "moved"), join(box, "img"), "junction");
      return open(file, flags);
    };
    await patched(fsPromises, { open: swap }, () => assert.rejects(openAsset(box, "img/a.png"), code("NOT_FOUND")));
  });

  test("a FIFO is no asset", { skip: win && "no FIFO on Windows" }, async () => {
    const box = repo({}, { init: false });
    execFileSync("mkfifo", [join(box, "pipe.png")]);
    await refused(box, "pipe.png", "NOT_ASSET");
  });
});

describe("listAssets", () => {
  const root = repo({
    ".gitignore": "ignored/\n*.tmp.png\n",
    "logo.png": "1", "img/a.png": "22", "img/deep/b.svg": "333", "imgs/c.gif": "4", "clip/v.mp4": "55555", "snd/s.mp3": "666", "docs/Año.md": "7",
    "page.html": "x", "main.js": "x", "ignored/no.png": "x", "x.tmp.png": "x", "gone.png": "x", "odd~1.png": "x",
    ".env": "S=1", "certs/server.pem": "x", "secret/a.png": "x", "design-tokens.json": "{}",
  });
  git(root, "add", ".");
  rmSync(join(root, "gone.png")); // tracked, but not there
  put(root, "new.webp", "8"); // untracked
  const dated = ["logo.png", "img/a.png", "img/deep/b.svg", "imgs/c.gif", "clip/v.mp4", "snd/s.mp3", "docs/Año.md", "design-tokens.json", "new.webp"];
  // logo.png is the oldest; the last two share a time.
  dated.forEach((path, i) => utimesSync(join(root, path), 1000 + Math.min(i, 7), 1000 + Math.min(i, 7)));
  const newest = ["design-tokens.json", "new.webp", "docs/Año.md", "snd/s.mp3", "clip/v.mp4", "imgs/c.gif", "img/deep/b.svg", "img/a.png", "logo.png"];

  test("lists tracked and untracked assets, newest first, without the ignored ones", async () => {
    const list = await listAssets(root);
    assert.deepEqual(paths(list), newest);
    assert.deepEqual(list.items.at(-1), { path: "logo.png", type: "image", size: 1, mtime: 1000000 });
    assert.ok(list.items.every((item) => Number.isInteger(item.mtime)));
    assert.deepEqual(list.folders, [".", "clip", "docs", "img", "img/deep", "imgs", "snd"]);
    assert.deepEqual([list.total, list.hidden, list.truncated], [9, 3, false]);
  });

  test("filters by type, folder and text", async () => {
    assert.deepEqual(paths(await listAssets(root, { type: "video" })), ["clip/v.mp4"]);
    assert.deepEqual(paths(await listAssets(root, { type: "audio" })), ["snd/s.mp3"]);
    assert.deepEqual(paths(await listAssets(root, { folder: "img" })), ["img/deep/b.svg", "img/a.png"]);
    assert.deepEqual(paths(await listAssets(root, { folder: "." })), ["design-tokens.json", "new.webp", "logo.png"]);
    assert.deepEqual(paths(await listAssets(root, { q: "ANO" })), ["docs/Año.md"]);
    const none = await listAssets(root, { type: "text", folder: "img" });
    assert.deepEqual([none.items, none.total, none.hidden, none.folders.length], [[], 0, 3, 7]);
  });

  test("sorts by size and pages", async () => {
    const bySize = ["clip/v.mp4", "img/deep/b.svg", "snd/s.mp3", "design-tokens.json", "img/a.png", "docs/Año.md", "imgs/c.gif", "logo.png", "new.webp"];
    assert.deepEqual(paths(await listAssets(root, { sort: "size" })), bySize);
    const page = await listAssets(root, { offset: 2, limit: 3 });
    assert.deepEqual([paths(page), page.total], [newest.slice(2, 5), 9]);
    assert.deepEqual(paths(await listAssets(root, { offset: 50 })), []);
  });

  test("every listed asset opens", async () => {
    for (const path of paths(await listAssets(root))) await (await openAsset(root, path)).handle.close();
  });

  test("one git run per repo at a time, and a cache of 15 seconds", async (t) => {
    const box = repo({ "a.png": "x" });
    let runs = 0;
    const { spawn } = childProcess;
    const now = Date.now;
    t.after(() => (Date.now = now));
    await patched(childProcess, { spawn: (...args) => (runs++, spawn(...args)) }, async () => {
      const [one, two] = await Promise.all([listAssets(box), listAssets(box, { type: "text" })]);
      assert.deepEqual([one.total, two.total, runs], [1, 0, 1]);
      one.items[0].path = "changed by the caller";
      put(box, "b.png");
      assert.deepEqual([paths(await listAssets(box)), runs], [["a.png"], 1]);
      Date.now = () => now() + A.LIST_CACHE_MS + 1;
      assert.deepEqual([(await listAssets(box)).total, runs], [2, 2]);
    });
  });

  test("a folder that is no repo, and a failure is not cached", async () => {
    const box = repo({ "a.png": "x" }, { init: false });
    await assert.rejects(listAssets(box), code("NO_GIT"));
    await assert.rejects(listAssets(join(base, "nowhere")), code("NO_GIT"));
    mkdirSync(join(box, ".git"));
    await assert.rejects(listAssets(box), code("NO_GIT"), "an empty .git");
    rmSync(join(box, ".git"), { recursive: true });
    git(box, "init", "-q");
    assert.equal((await listAssets(box)).total, 1);
    put(box, "sub/b.png");
    await assert.rejects(listAssets(join(box, "sub")), code("NO_GIT"), "a folder in a repo");
  });

  test("a repo whose settings could run a program is refused, and the program does not run", async () => {
    const box = repo({ "a.png": "x" });
    const marker = join(base, "ran");
    git(box, "config", "core.fsmonitor", `node -e "require('fs').writeFileSync('${marker.replaceAll("\\", "/")}', '')"`);
    await assert.rejects(listAssets(box), code("GIT_REFUSED"));
    assert.equal(existsSync(marker), false);
  });

  test("GIT_DIR and the user's excludes file change nothing", async (t) => {
    const box = repo({ "a.png": "x" });
    put(base, "excludes", "*.png\n");
    t.after(() => {
      for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) delete process.env[name];
    });
    Object.assign(process.env, {
      GIT_DIR: join(root, ".git"), GIT_WORK_TREE: root,
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.excludesFile", GIT_CONFIG_VALUE_0: join(base, "excludes"),
    });
    assert.deepEqual(paths(await listAssets(box)), ["a.png"]);
  });

  test("a linked folder is not looked into", async (t) => {
    const box = repo({ "img/a.png": "x", "b.png": "x" });
    git(box, "add", ".");
    renameSync(join(box, "img"), join(base, "img-elsewhere"));
    const why = link(join(base, "img-elsewhere"), join(box, "img"), "junction");
    if (why) return t.skip(why);
    assert.deepEqual(paths(await listAssets(box)), ["b.png"]);
  });

  test("a linked worktree is listed", async () => {
    const main = repo({ "a.png": "x" });
    git(main, "add", ".");
    git(main, "commit", "-qm", "a");
    const tree = join(base, "tree");
    git(main, "worktree", "add", "-q", tree);
    assert.deepEqual(paths(await listAssets(tree)), ["a.png"]);
  });

  test("more than 5,000 assets are cut", async () => {
    const box = repo({ "real.png": "x" });
    const index = Array.from({ length: A.MAX_ASSETS + 1 }, (_, i) => `100644 ${"1".repeat(40)}\tmany/${i}.png\n`).join("");
    execFileSync("git", ["update-index", "--index-info"], { cwd: box, input: index });
    mkdirSync(join(box, "many"));
    // The files are only in the index: lstat answers for them.
    const { lstat } = fsPromises;
    const real = await lstat(join(box, "real.png"));
    const fake = (path, ...rest) => (/many[\\/]\d/.test(path) ? Promise.resolve(real) : lstat(path, ...rest));
    const list = await patched(fsPromises, { lstat: fake }, () => listAssets(box, { limit: 1 }));
    assert.deepEqual([list.items.length, list.total, list.truncated], [1, A.MAX_ASSETS, true]);
  });

  // git replaced by a script, only for the run that lists the files.
  const withGit = (script, run) => {
    const { spawn } = childProcess;
    return patched(childProcess, { spawn: (cmd, args, opts) => spawn(process.execPath, ["-e", script], opts) }, run);
  };

  test("too much output is cut", async () => {
    const box = repo({ "a.png": "x" });
    const script = `const b = Buffer.from("a.png\\0".repeat(170000)); const w = () => process.stdout.write(b, w); w();`;
    const list = await withGit(script, () => listAssets(box));
    assert.deepEqual([paths(list), list.truncated], [["a.png"], true]);
  });

  test("a git that hangs is stopped, and what it listed is kept", async (t) => {
    const box = repo({ "a.png": "x", "b.png": "x" });
    const { setTimeout: later } = globalThis;
    t.after(() => (globalThis.setTimeout = later));
    globalThis.setTimeout = (fn, ms, ...rest) => later(fn, ms === A.LIST_TIMEOUT_MS ? 1500 : ms, ...rest);
    const list = await withGit(`process.stdout.write("a.png\\0b.pn"); setInterval(() => {}, 1000);`, () => listAssets(box));
    assert.deepEqual([paths(list), list.truncated], [["a.png"], true]);
  });

  test("a git that fails says why", async () => {
    await assert.rejects(withGit(`console.error("fatal: odd\\x1b[2J"); process.exit(128);`, () => listAssets(repo())), (error) =>
      error.code === "GIT_FAILED" && /fatal: odd\?/.test(error.message));
  });
});

describe("chatImages", () => {
  const image = (text, media_type = "image/png") => ({ type: "image", source: { type: "base64", media_type, data: Buffer.from(text).toString("base64") } });
  const use = (id, name, input) => ({ type: "tool_use", id, name, input });
  const result = (id, content) => ({ type: "tool_result", tool_use_id: id, content });
  const text = (value) => ({ type: "text", text: value });
  let chats = 0;
  // Each item of `lines` is the content of one message, or a string for a raw line. One second per line.
  function chat(cwd, lines, { file = join(base, "chats", `s${++chats}.jsonl`), start = 0 } = {}) {
    mkdirSync(dirname(file), { recursive: true });
    const line = (content, i) =>
      typeof content === "string" ? content : JSON.stringify({ type: "user", cwd, timestamp: new Date((start + i) * 1000).toISOString(), message: { role: "user", content } });
    writeFileSync(file, `${lines.map(line).join("\n")}\n`);
    return file;
  }
  const root = repo({ "shot.png": "x", "out/new pic.jpg": "x", "edit.svg": "x", "cmd.webp": "x", "made.gif": "x", "secret/s.png": "x", "sub/s.png": "x", "notes.md": "x" });
  const abs = (path) => join(root, path);

  test("pasted images get a number and a ref that extractImage takes", async () => {
    const file = chat(root, [[text("look"), image("one")], [image("two", "image/jpeg")], [image("three", "image/svg+xml")]]);
    const found = await chatImages(file);
    assert.deepEqual(found, [{ name: "Pasted 2", ref: "1.0" }, { name: "Pasted 1", ref: "0.1" }]);
    const raw = await fsPromises.readFile(file);
    assert.deepEqual(found.map(({ ref }) => extractImage(raw, ref).data.toString()), ["two", "one"]);
  });

  test("a Read gives path and ref, or only the ref when the path is not usable", async () => {
    const file = chat(root, [
      [use("1", "Read", { file_path: abs("shot.png") })], [result("1", [text("ok"), image("inside")])],
      [use("2", "Read", { file_path: join(base, "elsewhere.png") })], [result("2", [image("outside")])],
      [use("3", "Read", { file_path: abs("secret/s.png") })], [result("3", [image("hidden")])],
      [use("4", "Read", { file_path: abs("notes.md") })], [result("4", "text")],
      [use("5", "mcp__browser__shot", {})], [result("5", [image("tool")])],
    ]);
    assert.deepEqual(await chatImages(file), [
      { name: "Pasted 1", ref: "9.0.0" }, { name: "s.png", ref: "5.0.0" }, { name: "elsewhere.png", ref: "3.0.0" }, { name: "shot.png", path: "shot.png", ref: "1.0.1" },
    ]);
  });

  test("files of Write, Edit and MultiEdit, and images named by shell commands and their results", async () => {
    const file = chat(root, [
      [use("1", "Write", { file_path: abs("edit.svg"), content: "" })],
      [use("2", "MultiEdit", { file_path: abs("sub/s.png") })],
      [use("3", "Bash", { command: `magick in.png "out/new pic.jpg" --to=${abs("cmd.webp")}; cat secret/s.png ../r0/x.png //host.invalid/a.png` })],
      [result("3", [text("\x1b[32mwrote made.gif:\x1b[0m done")])],
      [use("4", "Grep", { pattern: "shot.png" })], [result("4", "shot.png")],
      [text("shot.png")],
    ]);
    assert.deepEqual(await chatImages(file), [
      { name: "made.gif", path: "made.gif" }, { name: "cmd.webp", path: "cmd.webp" }, { name: "new pic.jpg", path: "out/new pic.jpg" },
      { name: "s.png", path: "sub/s.png" }, { name: "edit.svg", path: "edit.svg" },
    ]);
  });

  test("Git Bash paths of Windows", { skip: !win && "Windows only" }, async () => {
    const posix = abs("shot.png").replace(/^(\w):/, (_, drive) => `/${drive.toLowerCase()}`).replaceAll("\\", "/");
    assert.deepEqual(await chatImages(chat(root, [[use("1", "Bash", { command: `ls ${posix}` })]])), [{ name: "shot.png", path: "shot.png" }]);
  });

  test("each image once, at its newest place", async () => {
    const file = chat(root, [
      [image("same")], [use("1", "Read", { file_path: abs("shot.png") })], [result("1", [image("v1")])], [image("other")], [image("same")],
      [use("2", "Read", { file_path: abs("shot.png") })], [result("2", [image("v2")])], [use("3", "Edit", { file_path: abs("shot.png") })],
    ]);
    assert.deepEqual(await chatImages(file), [
      { name: "shot.png", path: "shot.png", ref: "6.0.0" }, { name: "Pasted 1", ref: "4.0" }, { name: "Pasted 2", ref: "3.0" },
    ]);
  });

  test("broken and unknown lines are skipped and still count for the ref", async () => {
    const odd = ["", "{broken", "null", "7", "[]", `{"message":{"content":[null,7,{"type":"tool_result","content":[null]},{"type":"tool_use","name":"Bash"}]}}`, "\u2028 \r"];
    const file = chat(root, [...odd, [image("one")], `{"cut`]);
    assert.deepEqual(await chatImages(file), [{ name: "Pasted 1", ref: `${odd.length}.0` }]);
    assert.deepEqual(await chatImages(chat(root, [])), []);
  });

  test("subagents add their paths, never a ref", async () => {
    const file = chat(root, [[image("one")]], { start: 100 });
    const at = (name) => join(file.slice(0, -".jsonl".length), "subagents", name);
    chat(root, [[image("lost")], [use("1", "Read", { file_path: abs("shot.png") })], [result("1", [image("x")])]], { file: at("agent-a.jsonl"), start: 200 });
    chat(root, [[use("1", "Write", { file_path: abs("edit.svg") })]], { file: at("agent-b.jsonl"), start: 50 });
    chat(root, [[use("1", "Write", { file_path: abs("made.gif") })]], { file: at("other.txt") });
    assert.deepEqual(await chatImages(file), [{ name: "shot.png", path: "shot.png" }, { name: "Pasted 1", ref: "0.0" }, { name: "edit.svg", path: "edit.svg" }]);
  });

  test("paths are relative to the git root, also from a folder below it", async () => {
    const file = chat(join(root, "sub"), [[use("1", "Bash", { command: "ls s.png ../shot.png" })]]);
    assert.deepEqual((await chatImages(file)).map((i) => i.path), ["shot.png", "sub/s.png"]);
  });

  test("no paths without a repo, on a network cwd, or from Claude's folder of pasted images", async () => {
    const plain = repo({ "a.png": "x" }, { init: false });
    assert.deepEqual(await chatImages(chat(plain, [[use("1", "Bash", { command: "ls a.png" })]])), []);
    assert.deepEqual(await chatImages(chat("//host.invalid/x", [[use("1", "Bash", { command: "ls a.png" })]])), []);
    const home = repo({ ".claude/image-cache/s/1.png": "x" });
    assert.deepEqual(await chatImages(chat(home, [[use("1", "Bash", { command: "ls .claude/image-cache/s/1.png" })]])), []);
  });

  test("a transcript over the limit gives its newest part, with refs counted from the start", async () => {
    const file = chat(root, [[image("old")], "x".repeat(4000), [use("1", "Bash", { command: "ls shot.png" })], [image("new")]]);
    assert.deepEqual(await chatImages(file, 1000), [{ name: "Pasted 1", ref: "3.0" }, { name: "shot.png", path: "shot.png" }]);
    // The limit starts exactly at a line.
    const last = readFileSync(file, "utf8").split("\n").at(-2).length + 1;
    assert.deepEqual(await chatImages(file, last), [{ name: "Pasted 1", ref: "3.0" }]);
    assert.deepEqual(await chatImages(file, last - 1), []);
  });

  test("at most 200", async () => {
    const file = chat(root, Array.from({ length: 230 }, (_, i) => [image(`n${i}`)]));
    const found = await chatImages(file);
    assert.deepEqual([found.length, found[0].name, found.at(-1).name], [A.MAX_CHAT_IMAGES, "Pasted 230", "Pasted 31"]);
  });

  test("a home folder that is a repo is never the chat's repo", async () => {
    const home = repo({ "a.png": "x", "loose/b.png": "x" });
    const saved = [process.env.HOME, process.env.USERPROFILE];
    process.env.HOME = process.env.USERPROFILE = home;
    try {
      const only = chat(join(home, "loose"), [[use("1", "Bash", { command: "ls b.png ../a.png" })]]);
      assert.equal(await A.chatRoot(only), null);
      assert.deepEqual(await chatImages(only), []);
      // The next cwd counts.
      const file = chat(home, [[text("hi")]]);
      writeFileSync(file, `${readFileSync(file, "utf8")}${JSON.stringify({ cwd: root, message: { content: [use("1", "Bash", { command: "ls shot.png" })] } })}\n`);
      assert.equal(await A.chatRoot(file), root);
      assert.deepEqual((await chatImages(file)).map((i) => i.path), ["shot.png"]);
    } finally {
      [process.env.HOME, process.env.USERPROFILE] = saved;
    }
  });

  // Lines that only change the cwd, between folders without a repo.
  const cwdLines = (folders, count) => {
    const file = join(base, "chats", `s${++chats}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Array.from({ length: count }, (_, i) => `${JSON.stringify({ cwd: folders[i % folders.length] })}\n`).join(""));
    return file;
  };
  // How often the folders were looked at for a .git.
  async function lookups(folders, run) {
    const wanted = new Set(folders.map((f) => join(f, ".git")));
    const { lstatSync } = fs;
    let count = 0;
    await patched(fs, { lstatSync: (path, ...rest) => (wanted.has(path) && count++, lstatSync(path, ...rest)) }, run);
    return count;
  }

  test("each cwd is looked up once, and at most 50 of them", async () => {
    const two = [join(base, "none-a"), join(base, "none-b")];
    const file = cwdLines(two, 200);
    assert.equal(await lookups(two, async () => assert.equal(await A.chatRoot(file), null)), 2);
    const many = Array.from({ length: 80 }, (_, i) => join(base, `none${i}`));
    const long = cwdLines(many, 80);
    assert.equal(await lookups(many, async () => assert.equal(await A.chatRoot(long), null)), 50);
  });

  test("the event loop runs while the cwd of a long transcript is looked for", async () => {
    const two = [join(base, "none-a"), join(base, "none-b")];
    const wanted = new Set(two.map((f) => join(f, ".git")));
    const file = join(base, "chats", "short-lines.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    // Short lines between the two cwds, all in one read of the file: only a yield of our own gives turns.
    const cwd = (at) => `${JSON.stringify({ cwd: at })}\n`;
    writeFileSync(file, cwd(two[0]) + "{}\n".repeat(20_000) + cwd(two[1]));
    let turns = 0;
    let running = true;
    const tick = () => running && (turns++, setImmediate(tick));
    setImmediate(tick);
    const at = [];
    const { lstatSync } = fs;
    await patched(fs, { lstatSync: (path, ...rest) => (wanted.has(path) && at.push(turns), lstatSync(path, ...rest)) }, () => A.chatRoot(file));
    running = false;
    assert.ok(at[1] - at[0] >= 30, `${at[1] - at[0]} turns`);
  });

  test("a transcript that is not there", async () => {
    for (const path of [join(base, "none.jsonl"), abs("shot.png"), "//host.invalid/s.jsonl", null]) await assert.rejects(chatImages(path), code("NOT_FOUND"));
  });
});
