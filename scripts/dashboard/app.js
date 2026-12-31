"use strict";
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var state = { tab: "project", timer: null, ingestError: false };

  // All data is untrusted: build nodes with createElement/textContent only.
  function el(tag, attrs) {
    var n = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      if (k === "text") n.textContent = attrs[k];
      else if (k === "class") n.className = attrs[k];
      else n.setAttribute(k, attrs[k]);
    }
    for (var i = 2; i < arguments.length; i++) if (arguments[i]) n.appendChild(arguments[i]);
    return n;
  }
  function svg(tag, attrs) {
    var n = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (var k in attrs) n.setAttribute(k, attrs[k]);
    return n;
  }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function cell(text, cls) { return el("td", { text: text, class: cls || "" }); }

  function fmtNum(n) { return Number(n || 0).toLocaleString("en-US"); }
  function fmtTokens(n) {
    n = Number(n || 0);
    if (n >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
    return String(n);
  }
  // USD like the CLI: $0.0042 under one cent, $1.23, $1,234 from 1000. null -> en dash.
  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return "–";
    var a = Math.abs(n), sign = n < 0 ? "-" : "";
    if (a === 0) return "$0.00";
    if (a < 0.01) return sign + "$" + a.toFixed(4);
    if (a < 1000) return sign + "$" + a.toFixed(2);
    return sign + "$" + Math.round(a).toLocaleString("en-US");
  }
  function shortId(id) { id = String(id || ""); return id.length > 6 ? id.slice(-6) : id; }
  function fmtDur(ms) {
    if (ms === null || ms === undefined) return "–";
    var s = Math.round(Number(ms) / 1000);
    if (s < 60) return s + "s";
    var m = Math.floor(s / 60);
    if (m < 60) return m + "m" + String(s % 60).padStart(2, "0") + "s";
    return Math.floor(m / 60) + "h" + String(m % 60).padStart(2, "0") + "m";
  }
  function fmtTime(iso) {
    if (!iso) return "–";
    var d = new Date(iso);
    return isNaN(d) ? String(iso) : d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }
  function repoName(r, names) {
    if (!r) return "(unknown)";
    var parts = String(r).split(/[\\/]/).filter(Boolean);
    if (!parts.length) return String(r);
    var base = parts[parts.length - 1];
    // Two different repos with the same basename: show parent/base.
    if (names && names[base] > 1 && parts.length > 1) return parts[parts.length - 2] + "/" + base;
    return base;
  }
  // Count distinct full paths per basename.
  function baseCounts(paths) {
    var seen = {}, counts = {};
    paths.forEach(function (r) {
      if (!r || seen[r]) return;
      seen[r] = true;
      var parts = String(r).split(/[\\/]/).filter(Boolean);
      var b = parts.length ? parts[parts.length - 1] : String(r);
      counts[b] = (counts[b] || 0) + 1;
    });
    return counts;
  }
  // Daily chart: "all" is capped at 366 days (server-side cap); other ranges send their own since.
  function dailySince(sn) {
    return sn.since || new Date(Date.now() - 366 * 864e5).toISOString();
  }

  function sinceValue() {
    var v = $("since").value;
    var hours = { "24h": 24, "7d": 168, "30d": 720 }[v];
    return hours ? new Date(Date.now() - hours * 3600e3).toISOString() : "";
  }
  // Filter values are read once per refresh and reused for every request in it.
  function snap() { return { since: sinceValue(), project: page.repo }; }
  function query(extra, sn) {
    sn = sn || snap();
    var p = new URLSearchParams();
    if (sn.since) p.set("since", sn.since);
    if (sn.project) p.set("project", sn.project);
    if (extra) for (var k in extra) p.set(k, extra[k]);
    var q = p.toString();
    return q ? "?" + q : "";
  }
  function get(path, extra, sn) {
    return fetch(path + query(extra, sn), { headers: { Accept: "application/json" } }).then(function (res) {
      if (res.headers.get("X-Ingest-Error")) state.ingestError = true;
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) throw new Error(path + ": " + (body && body.error ? body.error : "HTTP " + res.status));
        return body;
      });
    });
  }

  // ---- The repo of the page: one selector for all places. Its value is a project key of /api/projects ----
  // stored: the choice of the last visit, null when none. picked: the repo is known; ready: the list was asked for.
  // down: that failed, and is tried again before anything else is read.
  // q: the text of "Search this project". say: Refresh was pressed, so the time of the update is said once.
  // keys: the projects, then repos that only findings name. byPath: a stored folder -> its key. trees: the stored folders that are linked worktrees.
  var page = { repo: "", stored: null, picked: false, chosen: false, ready: false, down: false, projects: [], keys: [], colors: [], names: {}, byPath: Object.create(null), trees: Object.create(null), batch: 0, fresh: false, q: "", say: false };
  try { page.stored = localStorage.getItem("crew-repo"); } catch (err) { /* private mode */ }

  // One spelling per folder: the crew log and the stores can write a repo differently.
  function repoId(r) {
    var p = String(r).replace(/\\/g, "/").replace(/\/+$/, "");
    return /^[A-Za-z]:/.test(p) ? p.toLowerCase() : p;
  }
  function repoKey(path) { return (path && page.byPath[repoId(path)]) || null; }
  function repoLabel(path) { return repoName(repoKey(path) || path, page.names); }
  function repoIndex() {
    page.byPath = Object.create(null); page.trees = Object.create(null);
    page.keys = page.projects.map(function (p) { return p.key; });
    page.projects.forEach(function (p) {
      [p.key].concat(p.members || []).forEach(function (m) { page.byPath[repoId(m)] = p.key; });
      (p.worktrees || []).forEach(function (m) { page.trees[repoId(m)] = true; });
    });
    find.repos.forEach(function (r) { if (r && !repoKey(r)) { page.byPath[repoId(r)] = r; page.keys.push(r); } });
    page.colors = page.keys.slice().sort();
  }
  function repoProject(key) { return page.projects.filter(function (x) { return x.key === key; })[0] || null; }
  // What is stored for a repo that has nothing else: "notes" or "findings". The server refuses its context, files and rules. "" for the others.
  function repoOnly(key) {
    var p = repoProject(key);
    return p ? (p.notesOnly ? "notes" : "") : key && page.keys.indexOf(key) >= 0 ? "findings" : "";
  }
  function repoOnlyText(only) { return "Only " + only + " are stored for this repo."; }
  // The folder of a project for a route that knows no keys: the key when it is listed itself, else a listed one in it.
  // One that only notes name is not.
  function repoFolder(key) {
    var p = repoProject(key), id = repoId(key), list = ((p && p.members) || []).filter(function (m) { return (p.noted || []).indexOf(m) < 0; });
    if (!list.length || list.some(function (m) { return repoId(m) === id; })) return key;
    return list.filter(function (m) { return repoId(m).indexOf(id + "/") === 0; })[0] || list[0];
  }
  function repoOptions() {
    var sel = $("repo"), list = page.keys.slice();
    if (page.repo && list.indexOf(page.repo) < 0) list.push(page.repo);
    page.names = baseCounts(list);
    list = list.map(function (r) { return [r, repoName(r, page.names)]; }).sort(function (a, b) { return a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]); });
    var sig = JSON.stringify(list);
    // Rebuilt only when it changes, so that an open list is not closed under the user.
    if (sel.getAttribute("data-sig") !== sig) {
      sel.setAttribute("data-sig", sig);
      clear(sel);
      sel.appendChild(el("option", { value: "", text: "All repos" }));
      list.forEach(function (r) { sel.appendChild(el("option", { value: r[0], text: r[1], title: r[0] })); });
    }
    sel.value = page.repo;
    sel.title = page.repo;
  }
  // The choice of the last visit while it is listed, else the project of the newest chat, else all repos.
  function repoPick() {
    if (page.picked) return Promise.resolve();
    var want = page.stored, newest = page.projects[0];
    function pick() {
      if (page.picked) return;
      page.picked = true;
      repoTo(want === "" ? "" : repoKey(want) || (newest && newest.last ? newest.key : ""));
    }
    if (!want || repoKey(want) || !agToken() || find.rejected) return Promise.resolve(pick());
    // Maybe only findings name it, and they need the key.
    return agApi("GET", "/api/findings?project=" + encodeURIComponent(want)).then(function (d) {
      find.repos = (d && d.repos) || [];
      repoIndex();
    }).catch(function () { /* not listed, then */ }).then(pick);
  }
  // Resolves to whether the sections can be read now.
  function loadProjects() {
    return agApi("GET", "/api/projects").then(function (rows) {
      page.projects = (Array.isArray(rows) ? rows : []).filter(function (p) { return p && typeof p.key === "string"; });
      repoIndex();
      return repoPick();
    }).then(function () {
      page.ready = true; page.down = false;
      repoOptions();
      pageError(null);
      return true;
    }, function (e) {
      page.ready = page.down = true;
      // Not known yet: the stored choice stays, and is looked up when the server answers.
      if (!page.picked) repoTo(page.stored || "");
      repoOptions();
      pageError(e);
      // Said once, on top. Saved chats are files: they can be read before the database is open.
      return e.status === 503 ? state.tab === "chats" : !!e.status && e.status !== 404;
    });
  }
  // The only place where the repo changes. What the sections have of the old one goes now, before anything is asked:
  // the new one may take long to answer, or not answer.
  function repoTo(key) {
    if (key === page.repo) return;
    page.repo = key;
    Object.keys(secs).forEach(function (k) {
      var s = secs[k];
      if (s.everyRepo) return;
      s.counted = s.hits = null;
      secCount(k, "");
      if (s.drop) s.drop();
    });
  }
  function setRepo(key) {
    if (page.picked && key === page.repo) return Promise.resolve();
    page.picked = page.chosen = true;
    try { localStorage.setItem("crew-repo", key); } catch (err) { /* private mode */ }
    repoTo(key);
    repoOptions();
    return reload();
  }
  // For what needs one repo. after: moves the focus, as the buttons go away.
  function repoChoice(box, lead, after) {
    var list = page.projects.filter(function (p) { return !p.notesOnly; }).slice(0, 12), sig = JSON.stringify([lead, list.map(function (p) { return p.key; }), page.keys.length]);
    if (box.getAttribute("data-sig") === sig && box.firstChild) return;
    box.setAttribute("data-sig", sig);
    clear(box);
    if (!list.length) { box.appendChild(el("p", { text: "No repo yet. A repo is listed after its first chat, todo or memory." })); return; }
    var wrap = el("div", { class: "ln-repos" }, el("p", { text: lead }));
    list.forEach(function (p) {
      var b = el("button", { type: "button", title: p.key }, el("span", { class: "p-dot p-c" + sxColor(p.key), "aria-hidden": "true" }), el("span", { text: repoLabel(p.key) }));
      b.addEventListener("click", function () { setRepo(p.key); after(); });
      wrap.appendChild(b);
    });
    if (page.keys.length > list.length) wrap.appendChild(el("p", { class: "muted", text: "The others are in Repo at the top." }));
    box.appendChild(wrap);
  }

  // What a failed request means, in words. title: said when the server answered with a plain error.
  function serverText(e, title) {
    if (e.status === 503) return { title: "The crew database is not available.",
      text: "The server has not opened it yet. Retry in a few seconds; if it keeps failing, use Open in the crew panel (SYSTEM section), or run `crew server restart`." };
    if (e.status === 404) return { title: title, text: "This dashboard server is older than this page. Use Open in the crew panel (SYSTEM section), or run `crew server restart`." };
    if (!e.status) return { title: title, text: "The dashboard server did not answer. Use Open in the crew panel (SYSTEM section), or check it with `crew server status`." };
    return { title: title, text: e.message };
  }
  // Redrawn only when it changes, so that a failing auto-refresh does not repeat itself.
  // again: what its Try again does; without it there is no button.
  function errorBox(box, title, text, again) {
    var raw = text ? title + " " + text : "";
    if ((box.getAttribute("data-raw") || "") === raw) return;
    box.setAttribute("data-raw", raw);
    clear(box);
    if (raw) box.appendChild(el("div", { class: "banner" }, el("strong", { text: title + " " }), pjRich(el("span"), text), again ? document.createTextNode(" ") : null, again ? sxButton("Try again", "", again) : null));
    pj.acted = Date.now(); // it moves the rows below it: see pjOnce
  }
  // The error that concerns the whole page. One of a section goes to that section.
  function pageError(e) {
    var said = e ? serverText(e, "Could not load data.") : { title: "", text: "" };
    errorBox($("error"), said.title, said.text);
  }
  // Said once for the whole page; what needs the key only says that it is not shown.
  function roNote() {
    var box = $("ro-note"), rejected = find.rejected || assets.rejected;
    var how = "use Open in the crew panel (SYSTEM section), or run `crew server open`.";
    var said = agPending || $("link-note").firstChild || (agToken() && !rejected) ? ["", ""]
      : rejected ? ["The editing key was rejected.", "Copy any text you typed, then " + how]
      : ["Read-only.", "To approve, edit, or see findings and files, " + how];
    if ((box.getAttribute("data-raw") || "") === said[1]) return;
    box.setAttribute("data-raw", said[1]);
    clear(box);
    if (said[1]) box.appendChild(el("div", { class: "banner note" }, el("strong", { text: said[0] + " " }), pjRich(el("span"), said[1])));
    pj.acted = Date.now();
  }

  // ---- Places and their sections ----
  // A section is one line, ln-<name>, with its count, lc-<name>, and its content, lb-<name>, closed at first.
  // Closed is hidden, never cleared: what was typed stays. section({ ... }) makes one work:
  //   name, place   the ids above, and the place it is in
  //   load(auto)    reads and draws it, for page.repo. Left out when another one brings its data. Called when it opens, and with its place while it is open.
  //                 auto: by the timer. It handles its own errors (secError, or secBad and a box of its own).
  //   peek()        reads the count of a closed one: with its place, after a repo change and on Refresh
  //   every: true   peek also on the timer (cheap only)
  //   late: true    reading it is slow: peek after the others, once per repo and on Refresh; not by the timer while a search hides it
  //   busy()        true: the timer leaves it alone
  //   shut()        called when it leaves the screen
  //   always: true  it has no line and is always open
  //   everyRepo: true  the same for every repo: it stays when the repo changes
  //   drop()        without everyRepo: forgets what it read of the old repo, also a request on its way, and shows none of it.
  //                 What the user typed stays. page.repo is the new one already.
  //   everywhere: true  loaded with every place, for a number that is always on screen
  //   find: true    "Search this project" looks in it: its renderer says how many match with secHits(name, n).
  //                 While there is a search, a line with matches is open and one without is hidden; s.open waits.
  // The count is set with secCount(name, text) by load and peek.
  var secs = {};
  function section(s) {
    secs[s.name] = s;
    s.open = !!s.always;
    if (s.always) return;
    $("ln-" + s.name).addEventListener("click", function () { secSet(s, !secShown(s)); if (secShown(s)) secShow(s); });
    secSet(s, false);
  }
  function secFinding(s) { return !!page.q && !!s.find; }
  function secShown(s) { return secFinding(s) ? s.hits > 0 && s.shutFor !== page.q : s.open; }
  function secSet(s, open) {
    if (secFinding(s)) s.shutFor = open ? "" : page.q; else s.open = open;
    secDraw(s);
  }
  function secDraw(s) {
    if (s.always) return;
    var line = $("ln-" + s.name), body = $("lb-" + s.name), n = $("lc-" + s.name), open = secShown(s), act = document.activeElement;
    var gone = secFinding(s) && !s.bad && !(s.hits > 0), text = secFinding(s) && s.hits > 0 ? fmtNum(s.hits) + " found" : s.count || "";
    if (s.find) $("lw-" + s.name).hidden = gone;
    line.setAttribute("aria-expanded", open ? "true" : "false");
    body.hidden = !open;
    if (n.textContent !== text) n.textContent = text;
    n.className = s.bad ? "ln-c ln-bad" : "ln-c";
    // The focus is not left on something that is hidden now.
    if (!open && act && (body.contains(act) || (gone && line === act))) $(gone ? "p-q" : "ln-" + s.name).focus();
    if (s.was && !open && s.shut) s.shut();
    s.was = open;
  }
  function secHits(name, n) {
    if (!page.q) return;
    secs[name].hits = n; secs[name].bad = false;
    secDraw(secs[name]);
    searchNone();
  }
  function secCount(name, text, bad) {
    var s = secs[name];
    s.count = text; s.bad = !!bad;
    secDraw(s);
  }
  // Said on the line too, as the section can be closed.
  function secBad(name) { secs[name].counted = null; secCount(name, "could not load", true); }
  // It was read again, with an answer that says nothing about the count.
  function secOk(name) { if (secs[name].bad) secCount(name, ""); }
  // The error of one section, in its own box le-<name>. "" takes it away; no other section can do that.
  function secError(name, text) {
    if (text) secBad(name);
    errorBox($("le-" + name), "Could not load data.", text, secAgain(name));
  }
  // The focus waits on the line of the section, or on the tab of one without a line.
  function secAgain(name) {
    return function () {
      var s = secs[name];
      $(s.always ? "tab-" + s.place : "ln-" + name).focus({ preventScroll: true });
      errorBox($("le-" + name), "", "");
      secShow(s);
    };
  }
  // all: Refresh, which also asks again for the counts that are read once per repo.
  function secLoad(s, auto, all) {
    if (agPending || !page.ready) return Promise.resolve();
    // A search needs what is in a closed one too.
    if (auto && s.late && secFinding(s) && s.hits !== null && !secShown(s)) return Promise.resolve();
    if (s.open || secFinding(s)) return !s.load ? Promise.resolve() : auto && s.busy && s.busy() ? Promise.resolve() : s.load(auto);
    if (!s.peek || (auto && !s.every) || (s.late && !all && s.counted === page.repo)) return Promise.resolve();
    s.counted = page.repo;
    return s.peek();
  }
  function loadPlace(auto, all) {
    var here = state.tab, repo = page.repo, first = [], late = [];
    Object.keys(secs).forEach(function (k) {
      if (secs[k].place === here || (secs[k].everywhere && !page.down)) (secs[k].late && !secs[k].open ? late : first).push(secs[k]);
    });
    // One that cannot draw its answer does not stop the others.
    function run(list) { return Promise.all(list.map(function (s) { return secLoad(s, auto, all).catch(function (e) { console.error(e); if (!s.always) secBad(s.name); }); })); }
    page.batch++;
    return run(first).then(function () {
      page.batch--;
      if (page.fresh) { page.fresh = false; stampNow(); }
      if (here === state.tab && repo === page.repo) return run(late);
    });
  }
  // After a change by the user. While the server had no list of projects, that is asked for first.
  function reload() { return page.down ? refresh() : loadPlace(false, false); }
  function secShow(s) { return page.down ? refresh() : secLoad(s); }
  // Opens a section wherever it is, and loads it. The caller moves the focus.
  function secGo(name) {
    var s = secs[name];
    if (!s.always) secSet(s, true);
    if (state.tab !== s.place) selectTab(s.place); else secShow(s);
  }
  function stampNow() {
    var text = $("updated").textContent = "Updated " + new Date().toLocaleTimeString();
    if (page.say) { page.say = false; $("updated-said").textContent = text; }
  }
  // Fresh data is on screen. Written once per load of a place, after all its sections.
  function stamp() { if (page.batch) page.fresh = true; else stampNow(); }

  function badge(status) {
    var s = status || "unknown";
    var cls = s === "done" || s === "blocked" || s === "running" || s === "stale" || s === "not_started" ? s : "other";
    var icon = { done: "✓", blocked: "✕", running: "●", stale: "◌", not_started: "⊘" }[cls] || "?";
    return el("span", { class: "badge " + cls }, el("span", { "aria-hidden": "true", text: icon }), el("span", { text: s === "not_started" ? "not started" : s }));
  }

  function head(table, cols) {
    var tr = el("tr");
    cols.forEach(function (c) {
      var th = el("th", { scope: "col", text: c[0], class: c[1] || "" });
      tr.appendChild(th);
    });
    table.appendChild(el("thead", null, tr));
  }
  // For a table in .t-fit. In a narrow place each row is a block there: the roles keep it a table for a screen reader,
  // and each cell carries the name of its column.
  function tableFit(table) {
    function role(list, name) { Array.prototype.forEach.call(list, function (n) { n.setAttribute("role", name); }); }
    var heads = table.querySelectorAll("thead th"), names = Array.prototype.map.call(heads, function (th) { return th.textContent; });
    table.setAttribute("role", "table");
    role(table.querySelectorAll("thead, tbody"), "rowgroup");
    role(table.querySelectorAll("tr"), "row");
    role(heads, "columnheader");
    Array.prototype.forEach.call(table.querySelectorAll("tbody tr"), function (tr) {
      Array.prototype.forEach.call(tr.children, function (c, i) {
        c.setAttribute("role", c.getAttribute("scope") ? "rowheader" : "cell");
        c.setAttribute("data-l", names[i]);
      });
    });
  }
  function share(pct) {
    var fill = el("span", { class: "fill" });
    fill.style.width = Math.max(0, Math.min(100, pct)) + "%";
    return el("td", null, el("div", { class: "share" },
      el("span", { class: "track", "aria-hidden": "true" }, fill),
      el("span", { class: "pct", text: Math.round(pct) + "%" })));
  }

  // Budget bar: text always states spent, limit and percent; the glyph repeats the state.
  function budgetBar(label, spent, limit, warnAt) {
    var ratio = limit > 0 ? spent / limit : 0, pct = Math.round(ratio * 100);
    var state = ratio > 1 ? "over" : ratio >= warnAt ? "warn" : "ok";
    var glyph = { over: "▲ over budget", warn: "⚠ near limit", ok: "✓ within budget" }[state];
    var fill = el("span", { class: "fill " + state });
    fill.style.width = Math.min(100, pct) + "%";
    return el("dd", { class: "kpi-note budget" },
      el("span", { text: label + ": " + fmtUsd(spent) + " of " + fmtUsd(limit) + " (" + pct + "%) " + glyph }),
      el("span", { class: "track", "aria-hidden": "true" }, fill));
  }

  // The four figures. s: null while there is no answer; `blank` stands for each then.
  function renderKpis(s, blank) {
    var dl = $("kpis"), x = s || {}, known = x.cost_known_runs || 0, unknown = x.cost_unknown_runs || 0, b = x.budget;
    // Only those above 0.
    function said(list) { return list.filter(function (p) { return p[0]; }).map(function (p) { return p[2] ? plural(p[0], p[1]) : fmtNum(p[0]) + " " + p[1]; }).join(", "); }
    function tile(name, value, notes) {
      var box = el("div", { class: "kpi" }, el("dt", { text: name }), el("dd", { text: s ? value : blank }));
      notes.forEach(function (n) { if (n) box.appendChild(typeof n === "string" ? el("dd", { class: "kpi-note", text: n }) : n); });
      dl.appendChild(box);
    }
    clear(dl);
    tile("Cost", known ? fmtUsd(x.cost_usd) : "–", [
      unknown ? "cost known for " + fmtNum(known) + " of " + fmtNum(known + unknown) + " runs" : "",
      b && b.daily_usd ? budgetBar("Today", b.today_usd || 0, b.daily_usd, b.warn_at || 0.8) : null,
      b && b.session_usd ? budgetBar("Latest chat", b.session_spent_usd || 0, b.session_usd, b.warn_at || 0.8) : null,
    ]);
    tile("Saved vs all-opus", known ? fmtUsd(x.savings_usd) : "–", []);
    tile("Runs", fmtNum(x.dispatches), [
      said([[x.done, "done"], [x.blocked, "blocked"], [x.running, "running"], [x.retries, x.retries === 1 ? "retry" : "retries"]]),
      said([[x.stale, "stale"], [x.not_started, "not started"], [x.escalations, "escalation", true]]),
    ]);
    tile("Tokens", fmtTokens(x.tokens), [x.duration_ms ? fmtDur(x.duration_ms) + " of work in " + plural(x.sessions || 0, "chat") : ""]);
  }

  function barChart(rows, key, cls, label, fmt) {
    // On a small screen one unit is about one pixel, so that the text of the axes can be read.
    var small = window.innerWidth < 700, W = small ? Math.max(300, window.innerWidth - 60) : 720, H = 140, padL = 40, padB = 20, padT = 8;
    var max = Math.max.apply(null, rows.map(function (r) { return Number(r[key]) || 0; }).concat([1]));
    var s = svg("svg", { "class": small ? "chart chart-s" : "chart", viewBox: "0 0 " + W + " " + H, role: "img",
      "aria-label": label + " per day, " + rows.length + " days; values in the table below the chart." });
    var plotW = W - padL - 8, plotH = H - padB - padT;
    s.appendChild(svg("line", { x1: padL, y1: padT + plotH, x2: W - 8, y2: padT + plotH }));
    var top = svg("text", { x: padL - 4, y: padT + 8, "text-anchor": "end" }); top.textContent = fmt(max); s.appendChild(top);
    var zero = svg("text", { x: padL - 4, y: padT + plotH, "text-anchor": "end" }); zero.textContent = "0"; s.appendChild(zero);
    var slot = plotW / Math.max(rows.length, 1), bw = Math.max(2, Math.min(28, slot * 0.7));
    var every = Math.ceil(rows.length / (small ? 4 : 8));
    rows.forEach(function (r, i) {
      var v = Number(r[key]) || 0, h = Math.round((v / max) * plotH);
      var x = padL + i * slot + (slot - bw) / 2;
      var rect = svg("rect", { "class": cls, x: x, y: padT + plotH - h, width: bw, height: Math.max(h, v > 0 ? 1 : 0), rx: 2 });
      var t = svg("title", {}); t.textContent = r.day + ": " + fmt(v) + " " + label.toLowerCase(); rect.appendChild(t);
      s.appendChild(rect);
      if (i % every === 0) {
        var tx = svg("text", { x: x + bw / 2, y: H - 6, "text-anchor": "middle" });
        tx.textContent = String(r.day).slice(5); s.appendChild(tx);
      }
    });
    return s;
  }
  // The line of a part that has no rows on screen. "" takes it away.
  function crewNone(id, text) { $(id).textContent = text; $(id).hidden = !text; }
  var dayRows = [];
  // The width of the window sets the scale of the charts: a new width draws them again.
  function drawCharts() {
    var box = $("charts"); clear(box);
    if (!dayRows.length) return;
    box.appendChild(el("h4", { class: "chart-h", text: "Runs per day" }));
    box.appendChild(barChart(dayRows, "dispatches", "bar-d", "Runs", fmtNum));
    box.appendChild(el("h4", { class: "chart-h", text: "Tokens per day" }));
    box.appendChild(barChart(dayRows, "tokens", "bar-t", "Tokens", fmtTokens));
  }
  function renderDaily(rows) {
    var t = $("daily-table"); clear(t);
    dayRows = rows;
    drawCharts();
    crewNone("day-none", rows.length ? "" : "No runs in this time.");
    $("day-values").hidden = !rows.length;
    if (!rows.length) return;
    head(t, [["Day"], ["Runs", "num"], ["Tokens", "num"]]);
    var tb = el("tbody");
    rows.forEach(function (r) {
      tb.appendChild(el("tr", null, cell(r.day), cell(fmtNum(r.dispatches), "num"), cell(fmtNum(r.tokens), "num")));
    });
    t.appendChild(tb);
  }

  function renderModels(rows) {
    var t = $("model-table"); clear(t);
    crewNone("models-none", rows.length ? "" : "No runs in this time.");
    if (!rows.length) return;
    head(t, [["Model"], ["Runs", "num"], ["Tokens", "num"], ["Cost", "num"], ["Avg", "num"], ["Share"]]);
    var total = rows.reduce(function (a, r) { return a + (r.runs || 0); }, 0) || 1;
    var tb = el("tbody");
    rows.forEach(function (r) {
      var names = Array.isArray(r.resolved) ? r.resolved.filter(Boolean).join(", ") : "";
      var mc = el("td", { class: "t-main t-all" }, el("span", { text: r.model }));
      if (names) mc.appendChild(el("span", { class: "sub", text: names }));
      tb.appendChild(el("tr", null, mc, cell(fmtNum(r.runs), "num"), cell(fmtTokens(r.tokens), "num"), cell(fmtUsd(r.cost_usd), "num"),
        cell(fmtDur(r.avg_ms), "num"), share(100 * r.runs / total)));
    });
    t.appendChild(tb);
    tableFit(t);
  }

  // One step of a chain: a button that opens the chat of that run.
  function stepLabel(st, session) {
    var text = (st.model || "inherit") + "/" + (st.effort || "–"), n = el(session ? "button" : "span", { class: "step" }, el("span", { class: "step-n", text: text }), badge(st.status));
    if (st.cost_usd !== null && st.cost_usd !== undefined) n.appendChild(el("span", { class: "muted", text: fmtUsd(st.cost_usd) }));
    if (session) {
      n.setAttribute("type", "button");
      n.setAttribute("data-k", "run-" + st.id);
      n.setAttribute("title", "Open this run in its chat");
      n.addEventListener("click", function () { sxGoRun(session, st.id); });
    }
    return n;
  }
  function renderChains(rows) {
    var box = $("chains"), act = document.activeElement, had = act && box.contains(act) ? act.getAttribute("data-k") : null;
    clear(box);
    if (!rows.length) { box.appendChild(el("p", { class: "muted n-state", text: "No run was tried again in this time." })); return; }
    var ol = el("ol", { class: "chains", "aria-label": "Latest retries" });
    rows.forEach(function (c) {
      var li = el("li", null, el("strong", { text: (c.role || "(none)") + ": " }));
      c.steps.forEach(function (st, i) {
        if (i) li.appendChild(el("span", { class: "arrow", text: " → ", "aria-label": "then" }));
        li.appendChild(stepLabel(st, c.session_id));
      });
      ol.appendChild(li);
    });
    box.appendChild(ol);
    if (had) Array.prototype.forEach.call(box.querySelectorAll("[data-k]"), function (b) { if (b.getAttribute("data-k") === had) b.focus({ preventScroll: true }); });
  }

  function showStale() {
    var box = $("stale-note"); clear(box);
    if (state.ingestError) box.appendChild(el("div", { class: "banner note" }, el("strong", { text: "Data may be stale. " }),
      el("span", { text: "The latest log import failed; showing what was already indexed." })));
  }

  // ---- Crew: what it did in the time that Since says. The figures are always on screen, the rest are lines ----
  // One request each: the newest one counts, and the timer does not ask again while one is on its way.
  // o: name, path, extra(sn) for the request, draw(data), count(data) for its line, drop() that takes it off the screen,
  //    failed() when nothing could be read.
  function crewPart(o) {
    var part = { seq: 0, sig: "", asked: null };
    function load(auto) {
      if (auto && part.asked) return part.asked;
      var seq = ++part.seq, sn = snap();
      if (o.name === "runs") state.ingestError = false;
      var mine = part.asked = get(o.path, o.extra && o.extra(sn), sn).then(function (data) {
        if (seq !== part.seq) return;
        secError(o.name, "");
        // The same answer is not drawn again: a redraw would take the focus and the place in a table.
        var sig = JSON.stringify(data);
        if (sig !== part.sig) { o.draw(data); part.sig = sig; }
        o.count(data);
        stamp();
      }).catch(function (e) {
        if (seq !== part.seq) return;
        secError(o.name, e && e.message ? e.message : "Unknown error");
        if (!part.sig && o.failed) o.failed();
      }).then(function () { if (part.asked === mine) part.asked = null; });
      return mine;
    }
    function drop() {
      part.seq++; part.sig = ""; part.asked = null;
      errorBox($("le-" + o.name), "", "");
      o.drop();
    }
    return { load: load, drop: drop };
  }
  function runsDraw(s) {
    var none = !s.dispatches, range = $("since").value;
    renderKpis(s);
    $("kpis").hidden = none;
    $("empty").hidden = !none;
    if (none) pjRich($("empty"), (range !== "all" ? "No crew runs in this range. Try a longer range" + (page.repo ? " or all repos." : ".")
      : page.repo ? "The crew did not run in this repo." : "The crew has not run yet. To start it, write `/agents-crew:crew` and a task in a chat.")
      + " Only Claude Code runs are recorded, not Codex or OpenCode ones.");
  }
  function runsWait(blank) { $("empty").hidden = true; $("kpis").hidden = false; renderKpis(null, blank); }
  var CHAINS = 10, CREW_WAIT = "Loading\u2026";
  var runsPart = crewPart({ name: "runs", path: "/api/summary", draw: runsDraw, count: showStale, drop: function () { runsWait("…"); }, failed: function () { runsWait("–"); } });
  var dayPart = crewPart({ name: "day", path: "/api/daily", extra: function (sn) { return { since: dailySince(sn) }; }, draw: renderDaily, drop: function () { renderDaily([]); crewNone("day-none", CREW_WAIT); }, failed: function () { crewNone("day-none", ""); },
    count: function (rows) { secCount("day", rows.length ? plural(rows.length, "day") + " with runs" + ($("since").value === "all" ? " in the last year" : "") : "0"); } });
  var modelsPart = crewPart({ name: "models", path: "/api/models", draw: renderModels, drop: function () { renderModels([]); crewNone("models-none", CREW_WAIT); }, failed: function () { crewNone("models-none", ""); },
    count: function (rows) { secCount("models", fmtNum(rows.length)); } });
  var retriesPart = crewPart({ name: "retries", path: "/api/chains", extra: function () { return { limit: CHAINS }; }, draw: renderChains, drop: function () { clear($("chains")); $("chains").appendChild(el("p", { class: "muted n-state", text: CREW_WAIT })); }, failed: function () { clear($("chains")); },
    count: function (rows) { secCount("retries", rows.length < CHAINS ? fmtNum(rows.length) : "latest " + CHAINS); } });
  runsWait("…");
  // First: it also says whether the log was read well.
  section({ name: "runs", place: "crew", always: true, load: runsPart.load, drop: runsPart.drop });
  section({ name: "day", place: "crew", load: dayPart.load, peek: dayPart.load, drop: dayPart.drop });
  section({ name: "models", place: "crew", load: modelsPart.load, peek: modelsPart.load, drop: modelsPart.drop });
  section({ name: "retries", place: "crew", load: retriesPart.load, peek: retriesPart.load, drop: retriesPart.drop });

  // A page left open while the server was updated runs old code: say so.
  var pageVersion = null;
  function checkVersion() {
    fetchJson("/api/health").then(function (h) {
      var v = h && h.version, box = $("outdated");
      if (!v) return;
      if (!pageVersion) pageVersion = v;
      if (v === pageVersion || box.firstChild) return;
      var b = el("button", { type: "button", text: "Reload" });
      b.addEventListener("click", function () { location.reload(); });
      box.appendChild(el("div", { class: "banner note" }, el("span", { text: "The dashboard was updated. Reload the page. " }), b));
      pj.acted = Date.now(); // it moves the rows below it: see pjOnce
    }).catch(function () { /* a server that does not answer is reported by the sections */ });
  }

  // Reads what is on screen: the open sections of the place, and the counts of the others.
  // auto: called by the timer or on return to the page, not by the user.
  function refresh(auto) {
    // Loading now would show the read-only notes before the editing key has arrived.
    if (agPending) return Promise.resolve();
    roNote();
    return loadProjects().then(function (ok) { if (ok) return loadPlace(auto, !auto); });
  }

  function setAuto(on) {
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
    if (on) state.timer = setInterval(function () { if (!document.hidden) { checkVersion(); refresh(true); } }, 15000);
  }

  // ---- Raw tables: read-only browser over the raw SQLite tables ----
  var data = { tables: [], name: null, sort: "", dir: "asc", offset: 0, limit: 100, q: "", total: 0, seq: 0, timer: null };
  var CELL_MAX = 120;

  function dataParams(extra) {
    var p = new URLSearchParams();
    p.set("name", data.name);
    if (data.sort) { p.set("sort", data.sort); p.set("dir", data.dir); }
    if (data.q) p.set("q", data.q);
    if (extra) for (var k in extra) p.set(k, extra[k]);
    return p;
  }

  function fetchJson(path) {
    return fetch(path, { headers: { Accept: "application/json" } }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) throw new Error(body && body.error ? body.error : "HTTP " + res.status);
        return body;
      });
    });
  }

  function loadTables() {
    return fetchJson("/api/tables").then(function (list) {
      data.tables = list;
      var sel = $("d-table"), names = JSON.stringify(list.map(function (t) { return t.name; }));
      var label = function (t) { return t.name + " (" + fmtNum(t.rows) + ")"; };
      // Only the counts changed: the options stay, so an open list is not closed under the user.
      if (sel.getAttribute("data-names") === names && sel.childNodes.length === list.length) {
        list.forEach(function (t, i) { sel.childNodes[i].textContent = label(t); });
      } else {
        clear(sel);
        list.forEach(function (t) { sel.appendChild(el("option", { value: t.name, text: label(t) })); });
        sel.setAttribute("data-names", names);
      }
      if (!data.name || !list.some(function (t) { return t.name === data.name; })) {
        data.name = list.length ? list[0].name : null; data.sort = ""; data.dir = "asc"; data.offset = 0; data.q = ""; $("d-q").value = "";
      }
      if (data.name) sel.value = data.name;
      secCount("data", fmtNum(list.length));
    });
  }

  function renderData(page) {
    var t = $("data-table"); clear(t);
    var head = el("tr");
    page.columns.forEach(function (c) {
      var th = el("th", { scope: "col", "aria-sort": data.sort === c.name ? (data.dir === "asc" ? "ascending" : "descending") : "none" });
      var mark = data.sort === c.name ? (data.dir === "asc" ? "\u25B2" : "\u25BC") : "";
      var b = el("button", { type: "button", title: "Sort by " + c.name + (c.type ? " (" + c.type + ")" : "") },
        el("span", { text: c.name }), el("span", { "aria-hidden": "true", text: mark }));
      b.addEventListener("click", function () {
        if (data.sort === c.name) data.dir = data.dir === "asc" ? "desc" : "asc"; else { data.sort = c.name; data.dir = "asc"; }
        data.offset = 0; loadData(c.name);
      });
      th.appendChild(b); head.appendChild(th);
    });
    t.appendChild(el("thead", null, head));
    var body = el("tbody");
    page.rows.forEach(function (r) {
      var tr = el("tr");
      r.forEach(function (v) {
        if (v === null) { tr.appendChild(el("td", { class: "null", text: "NULL" })); return; }
        var str = String(v);
        var td = el("td", { text: str.length > CELL_MAX ? str.slice(0, CELL_MAX) + "\u2026" : str });
        if (str.length > CELL_MAX || str.length > 32) td.setAttribute("title", str);
        tr.appendChild(td);
      });
      body.appendChild(tr);
    });
    t.appendChild(body);
    var from = page.total ? page.offset + 1 : 0, to = Math.min(page.total, page.offset + page.rows.length);
    $("d-range").textContent = from + "\u2013" + to + " of " + fmtNum(page.total);
    $("d-prev").disabled = page.offset <= 0;
    $("d-next").disabled = page.offset + page.limit >= page.total;
    // The file always starts at the first row, whatever page is shown.
    $("d-csv").setAttribute("href", "/api/table.csv?" + dataParams({ limit: 5000, offset: 0 }).toString());
    $("d-csv-note").textContent = page.total > 5000 ? "first 5,000 rows of " + fmtNum(page.total) : "";
    $("d-status").textContent = page.total ? "" : "No rows" + (data.q ? " match this search." : ".");
  }

  // Reloads the current page, keeping table, sort, search and offset. focusCol re-focuses a sort button.
  function loadData(focusCol, reload) {
    var sn = ++data.seq;
    var chain = !reload && data.tables.length && data.name ? Promise.resolve() : loadTables();
    return chain.then(function () {
      if (!data.name) { $("d-status").textContent = "No tables yet."; clear($("data-table")); return; }
      var p = dataParams({ limit: data.limit, offset: data.offset });
      return fetchJson("/api/table?" + p.toString()).then(function (page) {
        if (sn !== data.seq) return;
        secError("data", "");
        // A sort button that has the focus now, not one that had it when the request started.
        var act = document.activeElement, col = focusCol || (act && act.tagName && $("data-table").contains(act) && act.firstChild ? act.firstChild.textContent : "");
        renderData(page);
        if (col) {
          var bs = $("data-table").querySelectorAll("th button");
          for (var i = 0; i < bs.length; i++) if (bs[i].firstChild.textContent === col) { bs[i].focus(); break; }
        }
        stamp();
      });
    }).catch(function (e) {
      if (sn === data.seq) secError("data", e && e.message ? e.message : "Unknown error");
    });
  }

  // Reads the table list and the page again.
  function reloadData() { return loadData("", true); }
  section({ name: "data", place: "crew", everyRepo: true, load: reloadData });
  $("d-table").addEventListener("change", function (e) {
    data.name = e.target.value; data.sort = ""; data.dir = "asc"; data.offset = 0; data.q = ""; $("d-q").value = ""; loadData();
  });
  $("d-q").addEventListener("input", function (e) {
    clearTimeout(data.timer);
    var v = e.target.value;
    data.timer = setTimeout(function () { data.q = v; data.offset = 0; loadData(); }, 300);
  });
  $("d-size").addEventListener("change", function (e) { data.limit = Number(e.target.value); data.offset = 0; loadData(); });
  $("d-prev").addEventListener("click", function () { data.offset = Math.max(0, data.offset - data.limit); loadData(); });
  $("d-next").addEventListener("click", function () { data.offset += data.limit; loadData(); });

  // ---- Chats: brotli transcript backups, read-only. Text only (textContent), never HTML. ----
  // One chat list and two views of the open chat: Conversation and Log. Both share one position, the entry number sx.n.
  // pane: "read" (those two), "work" (its crew runs) or "got" (its injected context). The reader measures the page:
  // while it is hidden nothing is drawn in it. place: where it was; grown: the chat as the list has it, when it changed since.
  // chat: the row whose text is on screen; row: the latest one. want: how many chats the list asks for.
  var PAGE = 200, OUTLINE_PAGE = 10000, FIND_LIMIT = 1000, BLOCK_STEP = 30;
  var sx = {
    items: [], total: 0, want: PAGE, asked: "", off: false, starting: false, q: "", listSeq: 0, listKey: "", timer: null, extra: [],
    chat: null, row: null, pane: "read", place: null, grown: null, loading: null, work: null, seq: 0, m: null, n: 0, data: {}, wait: {}, open: {},
    view: "talk", mode: "msg", kept: "msg", filt: { a: true, think: true, call: true, sys: true, only: "" },
    lo: 0, hi: 0, talkSeq: 0, growing: false, hold: 0,
    rowEl: [], shown: [], selRow: -1, inline: false, detailKey: "", logSel: null, away: null, back: 0, pending: null, seek: false,
    find: { q: "", hits: [], list: [], i: -1, total: 0, more: false, seq: 0, timer: null }
  };
  (function () {
    try {
      var v = JSON.parse(localStorage.getItem("crew-sess-view") || "null");
      if (!v) return;
      if (v.view === "log") sx.view = "log";
      if (v.mode === "steps" || v.mode === "mine") sx.mode = sx.kept = v.mode;
      var f = v.filt || {};
      ["a", "think", "call", "sys"].forEach(function (k) { if (f[k] === false) sx.filt[k] = false; });
      if (f.only === "failed" || f.only === "images" || f.only === "context") sx.filt.only = f.only;
    } catch (err) { /* private mode or a broken value: keep the defaults */ }
  })();
  function sxSave() {
    try { localStorage.setItem("crew-sess-view", JSON.stringify({ view: sx.view, mode: sx.kept, filt: sx.filt })); } catch (err) { /* private mode */ }
  }
  var sxNarrow = window.matchMedia("(max-width:900px)");

  // ---- Formatting and small nodes ----
  function fmtBytes(n) {
    n = Number(n || 0);
    if (n >= 1048576) return (n / 1048576).toFixed(1) + " MB";
    if (n >= 1024) return (n / 1024).toFixed(1) + " KB";
    return n + " B";
  }
  function plural(n, word) { return fmtNum(n) + " " + word + (n === 1 ? "" : "s"); }
  function sxDate(ts) { var d = new Date(ts); return ts && !isNaN(d) ? d : null; }
  // One formatter: a long log asks for thousands of times.
  var SX_CLOCK = new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" });
  function sxClock(ts) { var d = sxDate(ts); return d ? SX_CLOCK.format(d) : ""; }
  function sxDayKey(ts) { var d = sxDate(ts); return d ? d.getFullYear() + "-" + d.getMonth() + "-" + d.getDate() : ""; }
  function sxDay(ts) {
    var d = sxDate(ts);
    if (!d) return "No date";
    var now = new Date();
    if (sxDayKey(ts) === sxDayKey(now.toISOString())) return "Today";
    now.setDate(now.getDate() - 1);
    if (sxDayKey(ts) === sxDayKey(now.toISOString())) return "Yesterday";
    var o = { weekday: "short", month: "short", day: "numeric" };
    if (d.getFullYear() !== new Date().getFullYear()) o.year = "numeric";
    return d.toLocaleDateString([], o);
  }
  var SX_ICONS = { chev: "M5 2.5 9.5 7 5 11.5", fail: "M3.5 3.5l7 7M10.5 3.5l-7 7", up: "M2.5 9 7 4.5 11.5 9", down: "M2.5 5 7 9.5 11.5 5" };
  function sxIcon(name) {
    var s = svg("svg", { viewBox: "0 0 14 14", class: "sx-ic sx-ic-" + name, "aria-hidden": "true", focusable: "false" });
    s.appendChild(svg("path", { d: SX_ICONS[name] }));
    return s;
  }
  function sxFail(text) { return el("span", { class: "sx-fail" }, sxIcon("fail"), el("span", { text: text || "Failed" })); }
  function sxButton(text, cls, fn) {
    var b = el("button", { type: "button", text: text, class: cls || "" });
    b.addEventListener("click", fn);
    return b;
  }

  // Lower case, no accents; map[i] is the position in `text` of folded char i.
  function sxFold(text) {
    if (/^[\x00-\x7f]*$/.test(text)) return { s: text.toLowerCase(), map: null };
    var s = "", map = [], at = 0;
    Array.from(text).forEach(function (ch) {
      var f = ch.normalize("NFD").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/ς/g, "σ");
      for (var i = 0; i < f.length; i++) map.push(at);
      s += f; at += ch.length;
    });
    map.push(at);
    return { s: s, map: map };
  }
  // Writes text into node, with <mark> around the current find text. Text nodes only.
  function sxMark(node, text) {
    node.sxRaw = text;
    var q = sx.find.q ? sxFold(sx.find.q).s : "";
    if (!q) { node.textContent = text; return; }
    var f = sxFold(text), from = 0, done = 0, count = 0;
    clear(node);
    while (count < 200) {
      var at = f.s.indexOf(q, from);
      if (at < 0) break;
      var a = f.map ? f.map[at] : at, b = f.map ? f.map[at + q.length] : at + q.length;
      if (a >= done) {
        node.appendChild(document.createTextNode(text.slice(done, a)));
        node.appendChild(el("mark", { text: text.slice(a, b) }));
        done = b; count++;
      }
      from = at + q.length;
    }
    node.appendChild(document.createTextNode(text.slice(done)));
  }
  function sxText(tag, cls, text) {
    var n = el(tag, { class: cls + " sx-mk" });
    sxMark(n, text);
    return n;
  }
  function sxRemark(root) {
    var list = root.querySelectorAll(".sx-mk"), q = sx.find.q ? sxFold(sx.find.q).s : "";
    for (var i = 0; i < list.length; i++) {
      if (q && list[i].sxFull && sxFold(list[i].sxFull).s.indexOf(q) >= 0) list[i].sxOpen();
      else sxMark(list[i], list[i].sxRaw);
    }
  }
  // Text that may be very long: the start and a button for the rest. A find match further down opens it.
  function sxLong(text, limit, tag, cls) {
    var long = text.length > limit * 1.5;
    if (long && sx.find.q && sxFold(text).s.indexOf(sxFold(sx.find.q).s) >= 0) long = false;
    var body = sxText(tag, cls, long ? text.slice(0, limit) + "…" : text);
    if (tag === "pre" && (long || text.length > 1500 || text.split("\n", 22).length > 20)) body.setAttribute("tabindex", "0");
    if (!long) return body;
    var more = sxButton("Show all " + fmtNum(text.length) + " characters", "sx-plain", function () {
      body.sxOpen(); body.focus({ preventScroll: true });
    });
    body.sxFull = text;
    body.sxOpen = function () { body.sxFull = null; sxMark(body, text); body.setAttribute("tabindex", "-1"); more.remove(); };
    return el("div", null, body, more);
  }

  // ---- Repo colors: one per project, then folders that no project has ----
  function sxNorm(p) { return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase(); }
  function sxColor(cwd) {
    var p = sxNorm(repoKey(cwd) || cwd);
    if (!p) return -1;
    var repos = page.colors, best = -1, len = 0;
    for (var i = 0; i < repos.length; i++) {
      var r = sxNorm(repos[i]);
      if ((p === r || p.indexOf(r + "/") === 0) && r.length > len) { best = i; len = r.length; }
    }
    if (best >= 0) return best % 6;
    var at = sx.extra.indexOf(p);
    if (at < 0) at = sx.extra.push(p) - 1;
    return (repos.length + at) % 6;
  }
  // The project of a chat, and the folder in it when the chat started further down.
  function sxRepo(r) {
    var key = r.project || repoKey(r.cwd) || r.cwd, i = sxColor(key), name = repoLabel(key);
    if (key && repoId(r.cwd || "").indexOf(repoId(key) + "/") === 0) name += " / " + r.cwd.replace(/\\/g, "/").slice(repoId(key).length + 1).replace(/\/+$/, "");
    return el("span", { class: "p-repo sx-repo", title: r.cwd || "" },
      el("span", { class: "p-dot" + (i < 0 ? "" : " p-c" + i), "aria-hidden": "true" }),
      el("span", { class: "p-repo-name", text: name }));
  }

  // ---- Chat list ----
  // The latest of its saved copy and its crew work.
  function sxLast(r) { return r.last || r.last_ts; }
  function sxTitle(r) { return r.title || r.first_task || "(no title)"; }
  // A chat closed before anything was written in it.
  function sxEmpty(r) { return r.saved && !r.messages && !r.runs; }
  // A copy is made when a chat ends: one that worked in the last day may still be open.
  function sxLater(r) { var d = sxDate(sxLast(r)); return !sx.off && !!d && Date.now() - d < 86400000; }
  function sxParts(r) {
    return [sxClock(sxLast(r)), r.runs ? plural(r.runs, "run") + (typeof r.cost_usd === "number" ? ", " + fmtUsd(r.cost_usd) : "") : "",
      r.images ? plural(r.images, "image") : "", r.saved ? "" : sxLater(r) ? "no saved copy yet" : "no saved copy"].filter(Boolean);
  }
  function sxItem(r) {
    var facts = el("span", { class: "sx-facts" }, page.repo ? null : sxRepo(r));
    sxParts(r).forEach(function (text) { facts.appendChild(el("span", { text: text })); });
    var b = el("button", { type: "button", class: "sx-item", "data-id": r.id, "aria-current": sx.chat && r.id === sx.chat.id ? "true" : "false" },
      el("span", { class: "sx-item-t", text: sxTitle(r) }), facts);
    b.addEventListener("click", function () {
      if (sx.chat && r.id === sx.chat.id && (sx.m || sx.pane !== "read")) sxCloseList();
      else sxOpen(r);
    });
    return el("li", null, b);
  }
  function renderSessList() {
    var box = $("s-list");
    var key = JSON.stringify([sx.q, sxDayKey(new Date().toISOString()), page.colors, page.repo, sx.items.map(function (r) { return [r.id, sxTitle(r), sxEmpty(r), sxDayKey(sxLast(r)), sxParts(r), r.cwd, r.project]; })]);
    var shown = sx.items.length;
    var count = !sx.total ? (sx.q ? "No chat matches this search." : sx.starting ? "The crew data is not open yet." : sx.off ? "" : "No chats yet. A copy is saved when a chat ends.")
      : shown < sx.total ? "Showing the latest " + fmtNum(shown) + " of " + fmtNum(sx.total) + "."
      : plural(sx.total, "chat");
    var more = $("s-more"), left = Math.min(PAGE, sx.total - shown);
    if (left <= 0 && document.activeElement === more) $("s-q").focus();
    more.hidden = left <= 0;
    more.textContent = "Show " + fmtNum(left) + " more";
    if (sx.off) count = (count ? count.replace(/\.?$/, ". ") : "") + "Backups are off: new chats are not saved. To turn them on, ask in the chat: \"turn on the chat backups\". By hand: remove `AGENTS_CREW_BACKUP=off` from your environment, or set `backup.enabled` to true in the crew config.";
    // Rewritten only when it changes: it is a live region.
    if ($("s-count").getAttribute("data-raw") !== count) pjRich($("s-count"), count).setAttribute("data-raw", count);
    if (key === sx.listKey) return;
    sx.listKey = key;
    var focused = box.contains(document.activeElement) ? document.activeElement.getAttribute("data-id") : null, top = box.scrollTop;
    clear(box);
    var day = null, ul = null, empty = [];
    sx.items.forEach(function (r) {
      if (sxEmpty(r)) { empty.push(r); return; }
      var d = sxDay(sxLast(r));
      if (d !== day) { day = d; ul = el("ul"); box.appendChild(el("h3", { class: "sx-day", text: d })); box.appendChild(ul); }
      ul.appendChild(sxItem(r));
    });
    if (empty.length) {
      var list = el("ul");
      empty.forEach(function (r) { list.appendChild(sxItem(r)); });
      var det = el("details", { class: "sx-empties" }, el("summary", null, sxIcon("chev"), el("span", { text: plural(empty.length, "empty chat") })), list);
      det.open = !!sx.q || empty.some(function (r) { return sx.chat && r.id === sx.chat.id; });
      box.appendChild(det);
    }
    box.scrollTop = top;
    if (focused) { var again = box.querySelector('[data-id="' + focused + '"]'); if (again) again.focus({ preventScroll: true }); }
    sxNear();
  }
  function sxMarkList() {
    var old = $("s-list").querySelector('[aria-current="true"]');
    if (old) old.setAttribute("aria-current", "false");
    var now = sx.chat && $("s-list").querySelector('[data-id="' + sx.chat.id + '"]');
    if (now) now.setAttribute("aria-current", "true");
  }
  function sxSetList(open) {
    $("sx").classList.toggle("sx-open", open);
    $("sx-choose").setAttribute("aria-expanded", open ? "true" : "false");
  }
  function sxOff(b, off) { b.setAttribute("aria-disabled", off ? "true" : "false"); }
  function sxPosNode() {
    if (!sx.m || sx.pane !== "read" || $("sx-body").hidden) return null;
    if (sx.view === "log") return sx.rowEl[sx.selRow] || null;
    return sx.mode === "mine" ? $("sx-talk").querySelector('[aria-current="true"]') : sxCurNode();
  }
  // Closing the list without picking another chat goes back to where the reader was.
  function sxCloseList() {
    if (!$("sx").classList.contains("sx-open")) return;
    var inside = $("sx-list").contains(document.activeElement);
    sxSetList(false);
    if ($("sx-list").offsetHeight) return;
    window.scrollTo(0, sx.back);
    if (!inside) return;
    var node = sxPosNode() || $("s-title");
    node.focus({ preventScroll: true });
  }
  function sxSibling(step) {
    var list = sx.items.filter(function (r) { return !sxEmpty(r); });
    for (var i = 0; i < list.length; i++) if (sx.chat && list[i].id === sx.chat.id) return list[i + step] || null;
    return null;
  }
  function sxNear() { sxOff($("sx-newer"), !sxSibling(-1)); sxOff($("sx-older"), !sxSibling(1)); }

  function sxAsk(q, offset, limit, everyRepo) {
    var p = new URLSearchParams(); p.set("limit", limit); if (offset) p.set("offset", offset); if (q) p.set("q", q); if (page.repo && !everyRepo) p.set("project", page.repo);
    return fetchJson("/api/chats?" + p.toString());
  }
  function loadSessions() {
    var seq = ++sx.listSeq, items = [], seen = {};
    if (sx.asked !== sx.q) { sx.asked = sx.q; sx.want = PAGE; }
    // The server gives 1,000 at most in one answer. A chat that moved up between two of them comes twice.
    function next(offset) {
      return sxAsk(sx.q, offset, Math.min(1000, sx.want - offset)).then(function (d) {
        if (seq !== sx.listSeq) return null;
        d.items.forEach(function (r) { if (!seen["/" + r.id]) { seen["/" + r.id] = true; items.push(r); } });
        offset += d.items.length;
        return d.items.length && offset < sx.want && offset < d.total ? next(offset) : d;
      });
    }
    return next(0).then(function (d) {
      if (!d) return;
      sx.items = items; sx.total = d.total; sx.off = d.disabled === true; sx.starting = d.starting === true;
      renderSessList();
      sxNear();
      stamp();
      var now = sx.chat && pjById(sx.items, sx.chat.id), redraw = now && sxNews(now);
      if (redraw) return redraw;
      secError("chats", "");
      if (sx.chat && sx.pane === "work") return sxWork();
    }).catch(function (e) {
      if (seq === sx.listSeq) secError("chats", e && e.message ? e.message : "Unknown error");
    });
  }
  // The open chat as the list has it now.
  function sxNews(now) {
    var was = sx.grown || sx.chat, changed = ["saved", "bytes_raw", "bytes_br", "last_ts", "messages"].some(function (k) { return now[k] !== was[k]; });
    sx.row = now;
    // Its copy is gone: only the crew work is left to show.
    if (was.saved && !now.saved) {
      var act = document.activeElement;
      sxSwap(now); // not sxOpen: the timer does not move the page or the list
      if (act && !act.getClientRects().length) $("s-title").focus({ preventScroll: true }); // it was in what is gone
      return sxWork();
    }
    // Without a copy the header is all there is, and what it says also depends on the time.
    if (!now.saved) { sx.chat = now; sxHead(); return null; }
    if (!changed) return null;
    if (sx.pane === "read") return sxReload(now);
    if (sx.m) sx.grown = now; else { sx.chat = now; sxHead(); }
    if (sx.pane === "got") sxInjLoad();
    return null;
  }
  function sxDrop() {
    sx.listSeq++; sx.items = []; sx.total = 0; sx.listKey = ""; sx.want = PAGE;
    clear($("s-list")); $("s-count").textContent = ""; $("s-count").removeAttribute("data-raw"); $("s-more").hidden = true;
    // An open chat of another repo closes; its place in the text is not worth a chat that the list does not show.
    if (sx.chat && page.repo && sx.chat.project !== page.repo) sxClose();
    sxNear();
  }
  section({ name: "chats", place: "chats", always: true, load: loadSessions, drop: sxDrop });

  // ---- Model: built once per chat, from the outline of the whole chat ----
  function sxModel(items) {
    var rows = [], turns = [{ u: -1, rows: [] }], calls = new Map(), nRow = new Array(items.length), last = null;
    function add(kind, o) {
      var r = { i: rows.length, n: o.n, kind: kind, name: o.name || "", ts: o.ts, text: o.text || "", res: null, imgs: [], members: [o.n], failed: !!o.failed };
      rows.push(r); nRow[o.n] = r.i; last = r;
      if (kind === "u") turns.push({ u: r.i, rows: [] }); else turns[turns.length - 1].rows.push(r.i);
      r.turn = turns.length - 1;
      return r;
    }
    function join(r, o, list) { list.push(o.n); nRow[o.n] = r.i; }
    items.forEach(function (o) {
      var call = o.call ? calls.get(o.call) : null;
      if (o.cat === "user") {
        if (last && last.kind === "u" && last.ts === o.ts) { if (!last.text) last.text = o.text; join(last, o, last.members); }
        else add("u", o);
      } else if (o.cat === "images") {
        if (call) join(call, o, call.imgs);
        else if (o.call) add("img", o).imgs.push(o.n);
        else {
          // A pasted image belongs to the request typed with it.
          var r = last && last.kind === "u" && last.ts === o.ts ? last : null;
          if (r) join(r, o, r.imgs);
          else { r = add("u", o); r.text = ""; r.members = []; r.imgs.push(o.n); }
        }
      } else if (o.cat === "tool_use") {
        var c = add("call", o);
        if (o.call) calls.set(o.call, c);
      } else if (o.cat === "tool_result") {
        if (call && !call.res) { call.res = o; call.failed = !!o.failed; nRow[o.n] = call.i; }
        else add("res", o).res = o;
      } else add(o.cat === "assistant" ? "a" : o.cat === "thinking" ? "think" : "sys", o);
    });
    turns = turns.filter(function (t) { return t.u >= 0 || t.rows.length; });
    var m = { rows: rows, turns: turns, nRow: nRow, blocks: [], nBlock: new Array(items.length), total: items.length, failed: 0, images: 0, counts: { a: 0, think: 0, call: 0, sys: 0 } };
    var num = 0;
    turns.forEach(function (t, ti) {
      t.num = t.u >= 0 ? ++num : 0;
      t.failed = 0;
      var run = null;
      if (t.u >= 0) m.blocks.push({ type: "u", turn: ti, rows: [rows[t.u]] });
      t.rows.forEach(function (i) {
        var r = rows[i];
        if (r.failed) t.failed++;
        if (r.kind === "a") { run = null; m.blocks.push({ type: "a", turn: ti, rows: [r] }); }
        else { if (!run) m.blocks.push(run = { type: "run", turn: ti, rows: [] }); run.rows.push(r); }
        m.counts[r.kind === "a" ? "a" : r.kind === "think" ? "think" : r.kind === "sys" ? "sys" : "call"]++;
      });
      if (t.u >= 0) rows[t.u].turn = ti;
      t.rows.forEach(function (i) { rows[i].turn = ti; });
      m.failed += t.failed;
    });
    m.requests = num;
    rows.forEach(function (r) { if (r.imgs.length) m.images++; });
    m.blocks.forEach(function (b, bi) {
      b.i = bi;
      b.n = b.rows[0].n;
      b.rows.forEach(function (r) { [r.members, r.imgs, r.res ? [r.res.n] : []].forEach(function (list) { list.forEach(function (n) { m.nBlock[n] = bi; }); }); });
    });
    return m;
  }
  function sxRowOf(n) { return sx.m.rows[sx.m.nRow[n]] || sx.m.rows[0]; }
  function sxTurnText(t) {
    var r = t.u >= 0 ? sx.m.rows[t.u] : null;
    return r ? r.text || "Image" : "Start of the chat";
  }

  // ---- Full text: reader pages of 200 entries, fetched when something needs them ----
  function sxPage(p) {
    var wait = sx.wait, data = sx.data, id = sx.chat.id;
    if (data[p]) return Promise.resolve();
    if (wait[p]) return wait[p];
    var mine = wait[p] = fetchJson("/api/backup?id=" + encodeURIComponent(id) + "&offset=" + p * PAGE + "&limit=" + PAGE)
      .then(function (j) { if (wait[p] === mine) data[p] = j.entries; }, function (e) { if (wait[p] === mine) delete wait[p]; throw e; });
    return mine;
  }
  function sxPagesOf(rows) {
    var set = {};
    rows.forEach(function (r) {
      r.members.concat(r.imgs, r.res ? [r.res.n] : []).forEach(function (n) { set[Math.floor(n / PAGE)] = true; });
    });
    return Object.keys(set).map(Number);
  }
  function sxHas(rows) { return sxPagesOf(rows).every(function (p) { return sx.data[p]; }); }
  function sxNeed(rows) { return Promise.all(sxPagesOf(rows).map(sxPage)); }
  function sxEntry(n) { var p = sx.data[Math.floor(n / PAGE)]; return (p && p[n % PAGE]) || { text: "" }; }

  function sxDownload(text) {
    return el("a", { href: "/api/backup.jsonl?id=" + encodeURIComponent(sx.chat.id), download: "", class: "sx-dl", text: text });
  }
  function sxWide(text) { return el("span", { class: "sx-wide", text: text }); }
  function sxCut(e) {
    return e.truncated ? el("p", { class: "sx-cut" }, el("span", { text: "Shown truncated at 20 KB. " }), sxDownload("Download the JSONL for the full text.")) : null;
  }
  function sxBeyond(row) {
    var h = sx.find.list[sx.find.i];
    return h && h.beyond && h.row === row.i ? el("p", { class: "sx-cut" }, el("span", { text: "The match is past the 20 KB shown here. " }), sxDownload("Download the JSONL to read it.")) : null;
  }
  function sxImage(n) {
    var e = sxEntry(n);
    var type = String(e.media_type || "").replace(/^image\//, "") || "image";
    var label = "Image (" + type + ", " + fmtBytes(e.bytes) + ")";
    var url = "/api/backup/image?id=" + encodeURIComponent(sx.chat.id) + "&ref=" + encodeURIComponent(e.ref);
    var img = el("img", { src: url, alt: label, loading: "lazy", decoding: "async" });
    var a = el("a", { href: url, target: "_blank", rel: "noopener", title: "Open the full image in a new tab" }, img);
    return el("figure", { class: "sx-pic" }, a, el("figcaption", { text: label }));
  }
  function sxPics(row) {
    if (!row.imgs.length) return null;
    var box = el("div", { class: "sx-pics" });
    row.imgs.forEach(function (n) { box.appendChild(sxImage(n)); });
    return box;
  }
  function sxTexts(row, box, limit) {
    row.members.forEach(function (n) {
      var e = sxEntry(n);
      if (e.text) box.appendChild(sxLong(e.text, limit, "div", "sx-text"));
      var cut = sxCut(e);
      if (cut) box.appendChild(cut);
    });
  }

  function sxName(r) {
    return r.kind === "u" ? "You" : r.kind === "a" ? "Assistant" : r.kind === "think" ? "Thinking" : r.kind === "sys" ? "System"
      : r.kind === "img" ? "Image" : r.name || (r.kind === "res" ? "Tool result" : "Tool");
  }
  function sxSummary(r) { return r.kind === "u" ? r.text || "Image" : r.kind === "res" ? r.text || "(empty result)" : r.text || "(no text recorded)"; }
  function sxStatus(r) {
    return r.failed ? sxFail() : r.kind === "call" && !r.res ? el("span", { class: "sx-noresult", text: "No result" }) : null;
  }
  function sxTook(r) {
    var a = r.res && sxDate(r.ts), b = r.res && sxDate(r.res.ts);
    return r.kind === "call" && a && b && b - a >= 1000 ? fmtDur(b - a) : "";
  }

  function sxPre(label, text) {
    return el("div", null, el("div", { class: "sx-lbl", text: label }), sxLong(text, 4000, "pre", "sx-out"));
  }
  // Arguments of a call, then what it returned. Needs the reader pages of the row.
  function sxCallBody(r, box) {
    if (r.kind === "call") {
      var e = sxEntry(r.n), input = null;
      try { input = JSON.parse(e.text); } catch (err) { /* cut at 20 KB or not JSON */ }
      if (input && typeof input === "object" && !Array.isArray(input)) {
        var used = {};
        [["description", "Description"], ["command", "Command"], ["cmd", "Command"], ["file_path", "File"], ["old_string", "Removed"], ["new_string", "Added"], ["content", "Content"]].forEach(function (k) {
          var v = input[k[0]];
          if (typeof v !== "string") return;
          used[k[0]] = true; box.appendChild(sxPre(k[1], v));
        });
        var rest = {}, any = false;
        Object.keys(input).forEach(function (k) { if (!used[k]) { rest[k] = input[k]; any = true; } });
        if (any) box.appendChild(sxPre(box.firstChild ? "Other arguments" : "Arguments", JSON.stringify(rest, null, 2)));
      } else box.appendChild(sxPre("Arguments", e.text || "(none)"));
      if (e.truncated) box.appendChild(sxCut(e));
    }
    if (r.res) {
      var out = sxEntry(r.res.n);
      box.appendChild(sxPre(r.failed ? "Error" : "Output", out.text || "(empty)"));
      if (out.truncated) box.appendChild(sxCut(out));
    } else box.appendChild(el("p", { class: "sx-muted", text: "No result. The chat ended or was stopped before this call returned." }));
    var pics = sxPics(r);
    if (pics) box.appendChild(pics);
  }
  function sxBody(r, box) {
    if (r.kind === "call" || r.kind === "res") sxCallBody(r, box);
    else {
      sxTexts(r, box, r.kind === "sys" ? 600 : 6000);
      var pics = sxPics(r);
      if (pics) box.appendChild(pics);
    }
    var far = sxBeyond(r);
    if (far) box.appendChild(far);
  }
  // Fills box with the detail of a row, at once when the pages are here.
  function sxDetail(r, box) {
    var id = sx.chat.id, ticket = (box.sxTicket || 0) + 1;
    box.sxTicket = ticket;
    if (sxHas([r])) { clear(box); sxBody(r, box); return Promise.resolve(); }
    clear(box);
    box.appendChild(el("p", { class: "sx-muted", text: "Loading…" }));
    function mine() { return !!sx.chat && sx.chat.id === id && box.sxTicket === ticket; }
    return sxNeed([r]).then(function () {
      if (!mine()) return;
      if (!sxHas([r])) return sxDetail(r, box); // the chat was read again meanwhile
      clear(box); sxBody(r, box);
    }, function (e) {
      if (!mine()) return;
      clear(box);
      box.appendChild(el("p", { class: "sx-muted", text: "Could not load the full text. " + (e && e.message ? e.message : "") }));
      box.appendChild(sxButton("Try again", "", function () { sxDetail(r, box); }));
    });
  }

  // ---- Position ----
  function sxSetN(n) {
    sx.n = n;
    var t = sxRowOf(n);
    if (!t) return;
    sxNowTurn(t.turn);
    if (sx.view === "talk") sxTalkCurrent();
  }
  function sxNowTurn(ti) {
    var map = $("sx-map"), old = map.querySelector('[aria-current="true"]'), now = map.children[ti];
    if (old !== now) {
      if (old) { old.setAttribute("aria-current", "false"); old.tabIndex = -1; }
      if (now) {
        now.setAttribute("aria-current", "true"); now.tabIndex = 0;
        var off = now.offsetTop - map.offsetTop;
        if (off < map.scrollTop || off + now.offsetHeight > map.scrollTop + map.clientHeight) map.scrollTop = off - 2;
      }
    }
    var sel = $("sx-jump");
    if (sel.selectedIndex !== ti) sel.selectedIndex = ti;
    sxOff($("sx-turn-prev"), ti <= 0);
    sxOff($("sx-turn-next"), ti >= sx.m.turns.length - 1);
  }
  function sxBarHeight() {
    var top = $("sx-top"), find = $("sx-find");
    if (getComputedStyle(top).position === "sticky" && getComputedStyle(top).display !== "contents") return top.offsetHeight;
    return getComputedStyle(find).position === "sticky" ? find.offsetHeight : 0;
  }
  function sxBarSet() { $("sx").style.setProperty("--sx-bar", sxBarHeight() + "px"); }

  // ---- The reader's place: what is first on screen, kept across redraws ----
  function sxBelow(nodes, y) {
    var a = 0, b = nodes.length;
    while (a < b) { var mid = (a + b) >> 1; if (nodes[mid].getBoundingClientRect().bottom > y) b = mid; else a = mid + 1; }
    return nodes[a] || null;
  }
  // Descends turn, chunk, row, so that rows the browser skips off screen are not laid out.
  function sxLogFirst(y) {
    var ol = $("sx-log").querySelector(".sx-turns");
    if (!ol) return null;
    for (var li = sxBelow(ol.children, y); li; li = li.nextElementSibling) {
      var head = li.firstElementChild, btn = head.classList.contains("sx-row");
      if (btn && li.getBoundingClientRect().top >= y - 8) return head;
      var under = y + (btn ? head.offsetHeight : 0);
      var chunk = sxBelow(Array.prototype.slice.call(li.children, 1).filter(function (c) { return c.classList.contains("sx-chunk"); }), under);
      var item = chunk && sxBelow(chunk.children, under);
      if (item) return item.firstElementChild;
    }
    return null;
  }
  function sxAnchor() {
    if (!sx.m || $("sx-body").hidden) return null;
    var y = sxBarHeight() + 4, node;
    if (sx.view === "log") {
      node = sxLogFirst(y);
      return node && { n: sx.m.rows[Number(node.getAttribute("data-r"))].n, top: node.getBoundingClientRect().top };
    }
    if (sx.mode === "mine") {
      node = sxBelow($("sx-talk").querySelectorAll(".sx-mine button"), y);
      return node && { t: node.getAttribute("data-t"), top: node.getBoundingClientRect().top };
    }
    node = $("sx-blocks") && sxBelow($("sx-blocks").children, y);
    if (!node) return null;
    var block = sx.m.blocks[Number(node.getAttribute("data-b"))], n = block.n, step = false;
    if (block.type === "run" && node.querySelector("details.sx-act").open) {
      var li = sxBelow(node.querySelectorAll(".sx-steps>li"), y);
      if (li) { node = li; n = sx.m.rows[Number(li.getAttribute("data-r"))].n; step = true; }
    }
    return { n: n, step: step, top: node.getBoundingClientRect().top };
  }
  function sxAnchorNode(a) {
    if (sx.view === "log") {
      var i = sx.m.nRow[a.n];
      return sx.rowEl[i] || sx.rowEl[sxNearRow(i || 0)];
    }
    if (sx.mode === "mine") return $("sx-talk").querySelector('.sx-mine [data-t="' + a.t + '"]');
    var node = sxBlockEl(sx.m.nBlock[a.n]);
    return node && ((a.step && node.querySelector('[data-r="' + sx.m.nRow[a.n] + '"]')) || node);
  }
  function sxRestore(a) {
    if (!a || !window.scrollY || sx.pane !== "read") return;
    function fix() {
      var node = sxAnchorNode(a);
      if (!node) return;
      var d = node.getBoundingClientRect().top - a.top;
      if (Math.abs(d) >= 1) { sxHold(); window.scrollBy(0, d); }
    }
    fix();
    // Log rows off screen have an estimated height until they are drawn: correct again after that.
    if (sx.view === "log") requestAnimationFrame(function () { fix(); requestAnimationFrame(fix); });
  }
  function sxOnScreen(node) {
    var r = node.getBoundingClientRect();
    return r.bottom > sxBarHeight() + 4 && r.top < window.innerHeight;
  }
  // Brings the match itself on screen, also inside a box that scrolls.
  function sxShowMark(box) {
    var mark = box && (box.querySelector(".sx-in mark") || box.querySelector("mark"));
    if (!mark) return;
    var boxes = [mark.closest(".sx-out"), mark.closest(".sx-insp")];
    boxes.forEach(function (c) {
      if (!c) return;
      var r = mark.getBoundingClientRect(), o = c.getBoundingClientRect();
      if (r.top < o.top || r.bottom > o.bottom) c.scrollTop += r.top - o.top - o.height / 2;
    });
    var at = mark.getBoundingClientRect(), bar = sxBarHeight();
    if (at.top < bar || at.bottom > window.innerHeight) { sxHold(); window.scrollBy(0, at.top - bar - (window.innerHeight - bar) / 2); }
  }
  function sxScrollTo(node) { if (sx.pane === "read") window.scrollBy(0, node.getBoundingClientRect().top - sxBarHeight() - 12); }
  // The spy must not move the position while the code scrolls.
  function sxHold() {
    sx.hold++;
    requestAnimationFrame(function () { requestAnimationFrame(function () { sx.hold--; }); });
  }

  // ---- Conversation view ----
  function sxStep(r) {
    var det = el("details", { class: "sx-step" }), inner = el("div", { class: "sx-in" });
    var what = sxText("span", "sx-what" + (r.kind === "call" ? " sx-mono" : ""), sxSummary(r));
    det.appendChild(el("summary", null, sxIcon("chev"), el("span", { class: "sx-name" + (r.kind === "call" || r.kind === "res" ? " sx-mono" : " sx-muted"), text: sxName(r) }),
      what, sxStatus(r), el("span", { class: "sx-took", text: sxTook(r) })));
    det.appendChild(inner);
    var filled = false;
    det.sxFill = function () { if (!filled) { filled = true; det.sxDone = sxDetail(r, inner); } };
    det.addEventListener("toggle", function () {
      if (det.open) { sx.open["s" + r.n] = true; det.sxFill(); } else delete sx.open["s" + r.n];
    });
    if (sx.open["s" + r.n]) { det.open = true; det.sxFill(); }
    return el("li", { "data-r": r.i }, det);
  }
  function sxRunHead(rows) {
    var names = [], count = {}, think = rows.every(function (r) { return r.kind === "think"; });
    var failed = rows.filter(function (r) { return r.failed; }).length;
    rows.forEach(function (r) { var k = sxName(r); if (!count[k]) names.push(k); count[k] = (count[k] || 0) + 1; });
    var end = rows[rows.length - 1], ms = sxDate(rows[0].ts) && sxDate((end.res || end).ts) ? sxDate((end.res || end).ts) - sxDate(rows[0].ts) : 0;
    var shownNames = names.slice(0, 8).map(function (k) { return count[k] > 1 ? k + " ×" + count[k] : k; }).join(", ") + (names.length > 8 ? ", …" : "");
    return el("summary", null, sxIcon("chev"), el("span", { text: think ? "Thinking" : plural(rows.length, "step") }),
      think ? null : el("span", { class: "sx-muted", text: shownNames }),
      ms >= 1000 ? el("span", { class: "sx-muted", text: fmtDur(ms) }) : null,
      failed ? sxFail(failed + " failed") : null);
  }
  // Failures show without opening anything.
  function sxPeeks(box, rows) {
    var failed = rows.filter(function (r) { return r.failed; });
    failed.slice(0, 5).forEach(function (r) {
      box.appendChild(el("p", { class: "sx-peek" }, sxFail(sxName(r) + " failed"), sxText("code", "", r.text || "(no text recorded)"),
        r.res && r.res.text ? sxText("span", "sx-muted", r.res.text) : null));
    });
    if (failed.length > 5) box.appendChild(el("p", { class: "sx-peek" }, el("span", { class: "sx-muted", text: "And " + plural(failed.length - 5, "more failure") + ". Open the steps to see them." })));
  }
  function sxRun(b) {
    var list = el("ul", { class: "sx-steps" }), det = el("details", { class: "sx-act" });
    det.appendChild(sxRunHead(b.rows));
    det.appendChild(list);
    det.sxRows = b.rows;
    det.sxFill = function () {
      if (det.sxFilled) return;
      det.sxFilled = true;
      det.sxRows.forEach(function (r) { list.appendChild(sxStep(r)); });
    };
    det.addEventListener("toggle", function () {
      var key = "r" + b.n;
      sx.open[key] = det.open;
      if (det.open) det.sxFill();
    });
    var open = sx.open["r" + b.n] === undefined ? sx.mode === "steps" : sx.open["r" + b.n];
    if (open) { det.open = true; det.sxFill(); }
    var box = el("div", null, det);
    sxPeeks(box, b.rows);
    return box;
  }
  function sxRowSig(r) { return [r.n, r.kind, r.failed ? 1 : 0, r.res ? r.res.n : "", r.members.length, r.imgs.length, r.text].join("|"); }
  function sxBlockSig(b) { return b.type + "/" + b.rows.map(sxRowSig).join("/"); }
  // The chat grew inside a run: only the changed steps are replaced, so open ones stay as they are.
  function sxPatchRun(node, was, now) {
    var det = node.querySelector("details.sx-act"), box = det.parentNode;
    det.sxRows = now.rows;
    det.firstChild.replaceWith(sxRunHead(now.rows));
    while (det.nextSibling) det.nextSibling.remove();
    sxPeeks(box, now.rows);
    if (!det.sxFilled) return;
    var list = det.lastChild;
    now.rows.forEach(function (r, k) {
      var li = list.children[k];
      if (!li) list.appendChild(sxStep(r));
      else if (!was.rows[k] || sxRowSig(was.rows[k]) !== sxRowSig(r)) li.replaceWith(sxStep(r));
    });
    while (list.children.length > now.rows.length) list.lastChild.remove();
  }
  // Updates the rendered blocks after a reload; blocks that did not change are not touched.
  function sxPatchTalk(was) {
    sx.talkSeq++;
    sx.growing = false;
    for (var i = sx.lo; i < sx.hi; i++) {
      var node = sxBlockEl(i), a = was.blocks[i], b = sx.m.blocks[i];
      if (!node) continue;
      if (!b) node.remove();
      else if (sxBlockSig(a) === sxBlockSig(b)) continue;
      else if (a.type === "run" && b.type === "run" && a.n === b.n) sxPatchRun(node, a, b);
      else node.replaceWith(sxBlock(b));
    }
    sx.hi = Math.min(sx.hi, sx.m.blocks.length);
    sxEdges();
    if (sx.io) ["sx-earlier", "sx-later"].forEach(function (id) { sx.io.unobserve($(id)); sx.io.observe($(id)); });
    sxTalkCurrent();
  }
  function sxBlock(b) {
    var turn = sx.m.turns[b.turn], r = b.rows[0], node;
    var prev = sx.m.blocks[b.i - 1];
    if (b.type === "u") node = el("article", { class: "sx-block sx-you", tabindex: "-1", "aria-label": "Request " + turn.num });
    else node = el("div", { class: "sx-block " + (b.type === "a" ? "sx-bot" : "sx-run"), tabindex: "-1" });
    node.setAttribute("data-b", b.i);
    if (sxDayKey(r.ts) && (!prev || sxDayKey(prev.rows[0].ts) !== sxDayKey(r.ts))) node.appendChild(el("p", { class: "sx-daysep", text: sxDay(r.ts) }));
    if (b.type === "run") { node.appendChild(sxRun(b)); sxInjBlock(node, b.i); return node; }
    var card = el("div", { class: "sx-msg" }, el("div", { class: "sx-who" }, el("b", { text: b.type === "u" ? "You" : "Assistant" }), el("span", { class: "sx-muted", text: sxClock(r.ts) })));
    sxTexts(r, card, b.type === "u" ? 1500 : 6000);
    var pics = sxPics(r);
    if (pics) card.appendChild(pics);
    var far = sxBeyond(r);
    if (far) card.appendChild(far);
    node.appendChild(card);
    sxInjBlock(node, b.i);
    return node;
  }
  function sxBlockRows(lo, hi) {
    var rows = [];
    for (var i = lo; i < hi; i++) if (sx.m.blocks[i].type !== "run") rows.push(sx.m.blocks[i].rows[0]);
    return rows;
  }
  function sxBlockEl(bi) { return $("sx-talk").querySelector('[data-b="' + bi + '"]'); }
  function sxCurNode() {
    var bi = sx.m.nBlock[sx.n], node = bi === undefined ? null : sxBlockEl(bi);
    if (!node) return null;
    if (sx.m.blocks[bi].type === "run") {
      var step = node.querySelector('[data-r="' + sx.m.nRow[sx.n] + '"]');
      if (step && node.querySelector("details.sx-act").open) return step;
    }
    return node;
  }
  function sxTalkCurrent() {
    var talk = $("sx-talk");
    if (sx.mode === "mine") return;
    var old = talk.querySelectorAll('[aria-current="true"]');
    var now = sxCurNode();
    for (var i = 0; i < old.length; i++) if (old[i] !== now) old[i].removeAttribute("aria-current");
    if (now) now.setAttribute("aria-current", "true");
  }
  function sxEdges() {
    $("sx-earlier").hidden = sx.lo <= 0;
    $("sx-later").hidden = sx.hi >= sx.m.blocks.length;
    $("sx-end").hidden = sx.hi < sx.m.blocks.length;
  }
  function sxTalkFail(e, again) {
    var box = $("sx-talk");
    box.appendChild(el("div", { class: "state", role: "alert" }, el("p", { text: "Could not load this part of the chat. " + (e && e.message ? e.message : "") }), sxButton("Try again", "", again)));
  }
  // Renders the blocks around the position. opt.open opens its step, opt.keep restores a screen offset.
  function sxTalk(opt) {
    opt = opt || {};
    var talk = $("sx-talk"), ticket = ++sx.talkSeq, seq = sx.seq;
    sx.growing = true;
    sx.pending = null;
    if (sx.mode === "mine") { clear(talk); sxMine(talk, opt); sx.growing = false; return Promise.resolve(); }
    var m = sx.m, bi = m.nBlock[sx.n] || 0;
    var lo = Math.max(0, bi - 8), hi = Math.min(m.blocks.length, bi + BLOCK_STEP);
    sx.pending = opt;
    return sxNeed(sxBlockRows(lo, hi)).then(function () {
      if (seq !== sx.seq || ticket !== sx.talkSeq) return;
      sx.pending = null;
      sxHold();
      clear(talk);
      sx.lo = lo; sx.hi = hi;
      var list = el("div", { id: "sx-blocks" });
      for (var i = lo; i < hi; i++) list.appendChild(sxBlock(m.blocks[i]));
      var earlier = sxButton("Show earlier messages", "sx-edge", function () { sxGrow(-1, true); });
      var later = sxButton("Show later messages", "sx-edge", function () { sxGrow(1, true); });
      earlier.id = "sx-earlier"; later.id = "sx-later";
      talk.appendChild(earlier); talk.appendChild(list); talk.appendChild(later);
      talk.appendChild(el("p", { id: "sx-end", class: "sx-daysep", text: "End of chat" }));
      sxEdges();
      sx.growing = false;
      sxShow(opt);
      if (sx.io) { sx.io.disconnect(); sx.io.observe(earlier); sx.io.observe(later); }
    }).catch(function (e) {
      if (seq !== sx.seq || ticket !== sx.talkSeq) return;
      sx.growing = false;
      clear(talk);
      sxTalkFail(e, function () { sxTalk(opt); });
    });
  }
  // Scrolls the rendered conversation to the position and marks it.
  function sxShow(opt) {
    var bi = sx.m.nBlock[sx.n], node = sxBlockEl(bi);
    sxNowTurn(sxRowOf(sx.n).turn);
    if (!node) return;
    var b = sx.m.blocks[bi], target = node;
    if (b.type === "run" && (opt.open || opt.reveal)) {
      var run = node.querySelector("details.sx-act");
      run.open = true; sx.open["r" + b.n] = true; run.sxFill();
      var step = node.querySelector('[data-r="' + sx.m.nRow[sx.n] + '"]');
      if (step) {
        target = step;
        if (opt.open) { var d = step.firstChild; d.open = true; sx.open["s" + sxRowOf(sx.n).n] = true; d.sxFill(); }
      }
    }
    sxHold();
    if (opt.keep !== undefined) window.scrollBy(0, target.getBoundingClientRect().top - opt.keep);
    else if (opt.scroll !== false && (bi > 0 || target !== node || opt.focus)) sxScrollTo(target);
    if (opt.focus) (target === node ? node : target.querySelector("summary")).focus({ preventScroll: true });
    sxTalkCurrent();
  }
  // Adds blocks before (-1) or after (1) the rendered ones; the text on screen does not move.
  function sxGrow(dir, byUser) {
    if (sx.growing || !sx.chat || !sx.m || sx.mode === "mine" || !$("sx-blocks")) return;
    var lo = dir < 0 ? Math.max(0, sx.lo - BLOCK_STEP) : sx.hi, hi = dir < 0 ? sx.lo : Math.min(sx.m.blocks.length, sx.hi + BLOCK_STEP);
    if (hi <= lo) return;
    sx.growing = true;
    var seq = sx.seq, ticket = sx.talkSeq;
    sxNeed(sxBlockRows(lo, hi)).then(function () {
      if (seq !== sx.seq || ticket !== sx.talkSeq) return;
      var list = $("sx-blocks"), frag = document.createDocumentFragment(), first = list.firstChild;
      for (var i = lo; i < hi; i++) frag.appendChild(sxBlock(sx.m.blocks[i]));
      sxHold();
      if (dir < 0) {
        var before = first.getBoundingClientRect().top;
        list.insertBefore(frag, first);
        sx.lo = lo; sxEdges();
        window.scrollBy(0, first.getBoundingClientRect().top - before);
      } else { list.appendChild(frag); sx.hi = hi; sxEdges(); }
      sx.growing = false;
      if (byUser) { var at = sxBlockEl(dir < 0 ? hi - 1 : lo); if (at) at.focus({ preventScroll: true }); }
      // Observe again: the edge may still be near the screen.
      if (sx.io) { var edge = $(dir < 0 ? "sx-earlier" : "sx-later"); sx.io.unobserve(edge); sx.io.observe(edge); }
    }).catch(function (e) {
      if (seq !== sx.seq || ticket !== sx.talkSeq) return;
      sx.growing = false;
      $("sx-found").textContent = "Could not load more of this chat. " + (e && e.message ? e.message : "");
    });
  }
  sx.io = window.IntersectionObserver ? new IntersectionObserver(function (list) {
    list.forEach(function (x) { if (x.isIntersecting) sxGrow(x.target.id === "sx-earlier" ? -1 : 1, false); });
  }, { rootMargin: "400px 0px" }) : null;

  function sxMine(talk, opt) {
    var ol = el("ol", { class: "sx-mine" });
    var now = sxRowOf(sx.n).turn;
    sx.m.turns.forEach(function (t, ti) {
      var r = sx.m.rows[t.u >= 0 ? t.u : t.rows[0]];
      var b = el("button", { type: "button", "data-t": ti }, el("span", { class: "sx-muted", text: sxClock(r.ts) }), sxText("span", "sx-mine-t", sxTurnText(t)),
        t.failed ? sxFail(t.failed + " failed") : null);
      if (ti === now) b.setAttribute("aria-current", "true");
      b.addEventListener("click", function () { sx.n = r.n; sxNowTurn(ti); sxMode("msg", { focus: true }, true); });
      ol.appendChild(el("li", null, b));
    });
    talk.appendChild(ol);
    var cur = ol.querySelector('[aria-current="true"]');
    sxHold();
    if (cur && opt.scroll !== false && now > 0) sxScrollTo(cur);
    if (cur && opt.focus) cur.focus({ preventScroll: true });
  }
  // keep: the reader chose the mode, so it is remembered. A find changes it without that.
  function sxMode(mode, opt, keep) {
    sx.mode = mode;
    if (keep) sx.kept = mode;
    Object.keys(sx.open).forEach(function (k) { if (k.charAt(0) === "r") delete sx.open[k]; });
    sxSave();
    sxPressed();
    return sxTalk(opt || {});
  }
  // While reading, the position follows the first block on screen.
  function sxSpy() {
    if (sx.hold || sx.growing || state.tab !== "chats" || sx.pane !== "read" || sx.view !== "talk" || sx.mode === "mine" || !sx.m || !$("sx-blocks")) return;
    var bar = sxBarHeight(), cur = sxCurNode();
    if (cur) { var c = cur.getBoundingClientRect(); if (c.bottom > bar + 4 && c.top < window.innerHeight) return; }
    var nodes = $("sx-blocks").children, a = 0, b = nodes.length - 1;
    while (a < b) {
      var mid = (a + b) >> 1;
      if (nodes[mid].getBoundingClientRect().bottom > bar + 16) b = mid; else a = mid + 1;
    }
    if (nodes[a]) sxSetN(sx.m.blocks[Number(nodes[a].getAttribute("data-b"))].n);
  }

  // ---- Log view ----
  function sxVisible(r) {
    var f = sx.filt, only = f.only === "failed" ? sx.m.failed && f.only : f.only === "images" ? sx.m.images && f.only : "";
    if (only === "failed" && !r.failed) return false;
    if (only === "images" && !r.imgs.length) return false;
    if (sx.filt.only === "context" && sx.inj.items.length && !sx.inj.rows.has(r.i)) return false;
    if (r.kind === "u") return true;
    return f[r.kind === "a" ? "a" : r.kind === "think" ? "think" : r.kind === "sys" ? "sys" : "call"];
  }
  // The row that shows the position: its own, or the next one that the filters leave.
  function sxNearRow(i) {
    var list = sx.shown;
    for (var a = 0, b = list.length; a < b;) { var mid = (a + b) >> 1; if (list[mid] < i) a = mid + 1; else b = mid; }
    return list.length ? list[Math.min(a, list.length - 1)] : -1;
  }
  function sxRowButton(r, time) {
    var b = el("button", { type: "button", class: "sx-row sx-k-" + r.kind, "data-r": r.i, tabindex: "-1" },
      el("span", { class: "sx-time", text: time }),
      el("span", { class: "sx-name" + (r.kind === "call" || r.kind === "res" ? " sx-mono" : ""), text: sxName(r) }),
      el("span", { class: "sx-what" + (r.kind === "call" ? " sx-mono" : ""), text: sxSummary(r) }),
      el("span", { class: "sx-state" }, sxStatus(r), r.imgs.length ? el("span", { class: "sx-muted", text: plural(r.imgs.length, "image") }) : null),
      el("span", { class: "sx-took", text: sxTook(r) }));
    sx.rowEl[r.i] = b;
    sxInjTag(r);
    return b;
  }
  var SX_CHUNK = 40;
  function sxLog(sel) {
    var box = $("sx-log"), m = sx.m, seen = "", count = 0;
    sxParkDetail();
    clear(box);
    sx.rowEl = []; sx.shown = []; sx.selRow = -1;
    var ol = el("ol", { class: "sx-turns", "aria-label": "Log of this chat" });
    function time(r) { var t = sxClock(r.ts); if (t === seen) return ""; seen = t; return t; }
    m.turns.forEach(function (t) {
      var kids = t.rows.map(function (i) { return m.rows[i]; }).filter(sxVisible);
      var head = t.u >= 0 ? m.rows[t.u] : null;
      var keep = head && (sx.filt.only ? kids.length || sxVisible(head) : true);
      if (!keep && !kids.length) return;
      var li = el("li");
      if (keep) { li.appendChild(sxRowButton(head, time(head))); sx.shown.push(head.i); count++; }
      else li.appendChild(el("p", { class: "sx-start", text: t.u >= 0 ? "Request " + t.num : "Start of the chat" }));
      // Rows off screen are skipped in chunks: skipping them one by one costs more on every frame than it saves.
      for (var at = 0; at < kids.length; at += SX_CHUNK) {
        var part = kids.slice(at, at + SX_CHUNK), sub = el("ol", { class: "sx-chunk" });
        sub.style.containIntrinsicSize = "auto " + part.length * 30 + "px";
        part.forEach(function (r) { sub.appendChild(el("li", null, sxRowButton(r, time(r)))); sx.shown.push(r.i); count++; });
        li.appendChild(sub);
      }
      ol.appendChild(li);
    });
    if (sx.shown.length) box.appendChild(ol);
    else box.appendChild(el("div", { class: "state" }, el("p", { text: "Nothing matches these filters." }), sxButton("Clear filters", "", sxClearFilters)));
    $("sx-rows").textContent = count === m.rows.length ? plural(m.rows.length, "row") : fmtNum(count) + " of " + plural(m.rows.length, "row");
    sxLogHits();
    sxSelect(sxNearRow(m.nRow[sel === undefined ? sx.n : sel] || 0), { keepN: true });
  }
  function sxClearFilters() {
    sx.filt = { a: true, think: true, call: true, sys: true, only: "" };
    sxSave(); sxSyncFilters(); sxRefilter(); $("sx-f-a").focus();
  }
  function sxRefilter() {
    var row = sx.rowEl[sx.selRow], seen = row && sxOnScreen(row);
    sxLog(); sxMatches(false);
    if (seen) sxReveal("nearest");
  }
  // Only two rows and the detail panel change.
  function sxSelect(i, opt) {
    opt = opt || {};
    var old = sx.rowEl[sx.selRow], now = sx.rowEl[i];
    if (old && old !== now) { old.removeAttribute("aria-current"); old.removeAttribute("aria-expanded"); old.tabIndex = -1; }
    sx.selRow = now ? i : -1;
    if (!now) { sxParkDetail(); $("sx-insp").hidden = true; return; }
    var r = sx.m.rows[i];
    if (!opt.keepN) { sx.n = r.n; sx.logSel = null; sx.away = null; }
    now.setAttribute("aria-current", "true");
    now.tabIndex = 0;
    if (opt.focus) now.focus({ preventScroll: true });
    if (opt.scroll) now.scrollIntoView({ block: opt.scroll });
    sxNowTurn(r.turn);
    sxPlaceDetail();
    cancelAnimationFrame(sx.raf);
    sx.raf = requestAnimationFrame(sxInspect);
  }
  function sxParkDetail() {
    var insp = $("sx-insp");
    if (insp.parentNode !== $("sx-side")) $("sx-side").appendChild(insp);
  }
  // Wide: a panel at the side. Narrow: under the selected row, when it is open.
  function sxPlaceDetail() {
    var insp = $("sx-insp"), row = sx.rowEl[sx.selRow], narrow = sxNarrow.matches;
    if (!row) return;
    if (narrow) {
      row.setAttribute("aria-expanded", sx.inline ? "true" : "false");
      if (sx.inline) { if (insp.previousSibling !== row) row.parentNode.insertBefore(insp, row.nextSibling); }
      else sxParkDetail();
      insp.hidden = !sx.inline;
    } else {
      row.removeAttribute("aria-expanded");
      sxParkDetail();
      insp.hidden = false;
    }
  }
  function sxInspect() {
    var insp = $("sx-insp"), r = sx.m && sx.m.rows[sx.selRow], seek = sx.seek;
    if (!r || insp.hidden) return;
    sx.seek = false;
    sxInjDetail(r);
    var hit = sx.find.list[sx.find.i];
    // The same row with the same content is left as it is: its scroll and opened text stay.
    var key = [r.n, r.res ? r.res.n : "", r.failed ? 1 : 0, r.members.length, r.imgs.length, !!(hit && hit.beyond && hit.row === r.i)].join("|");
    var done = Promise.resolve();
    if (key !== sx.detailKey) {
      sx.detailKey = key;
      var head = $("sx-insp-head"), took = sxTook(r);
      clear(head);
      head.appendChild(el("h3", { text: sxName(r) }));
      head.appendChild(el("span", { class: "sx-muted", text: sxClock(r.ts) + (took ? ", took " + took : "") }));
      var st = sxStatus(r);
      if (st) head.appendChild(st);
      if (r.kind === "call") {
        var copy = sxButton("Copy command", "sx-plain", function () {
          sxNeed([r]).then(function () {
            var input = JSON.parse(sxEntry(r.n).text), text = input.command || input.cmd;
            return navigator.clipboard.writeText(Array.isArray(text) ? text.join(" ") : text);
          }).then(function () { copy.textContent = "Copied"; }, function () { copy.textContent = "Could not copy"; });
        });
        if (/^(Bash|PowerShell|shell|exec_command)/i.test(r.name)) head.appendChild(copy);
      }
      insp.scrollTop = 0;
      done = sxDetail(r, $("sx-insp-body"));
    }
    if (seek) done.then(function () { requestAnimationFrame(function () { sxShowMark($("sx-insp-body")); }); });
  }
  function sxReveal(block, i) {
    var row = sx.rowEl[i === undefined ? sx.selRow : i];
    if (!row) return;
    row.scrollIntoView({ block: block });
    // Rows off screen have an estimated height until they are drawn: aim again once they are.
    requestAnimationFrame(function () { if (row.isConnected) row.scrollIntoView({ block: block === "center" ? "center" : "nearest" }); });
  }
  function sxLogKey(e) {
    var row = e.target.closest ? e.target.closest(".sx-row") : null;
    if (!row || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    var at = sx.shown.indexOf(Number(row.getAttribute("data-r"))), to;
    if (e.key === "ArrowDown") to = at + 1;
    else if (e.key === "ArrowUp") to = at - 1;
    else if (e.key === "PageDown") to = at + 10;
    else if (e.key === "PageUp") to = at - 10;
    else if (e.key === "Home") to = 0;
    else if (e.key === "End") to = sx.shown.length - 1;
    else return;
    e.preventDefault();
    sxSelect(sx.shown[Math.max(0, Math.min(sx.shown.length - 1, to))], { focus: true, scroll: "nearest" });
  }
  function sxLogClick(e) {
    var row = e.target.closest ? e.target.closest(".sx-row") : null;
    if (!row) return;
    var i = Number(row.getAttribute("data-r"));
    sx.inline = sx.selRow === i ? !sx.inline : true;
    sxSelect(i, { focus: true });
  }

  // ---- Map: one block per request ----
  var SX_BARS = 12;
  function sxMap() {
    var map = $("sx-map"), m = sx.m, top = map.scrollTop;
    while (map.children.length > m.turns.length) map.lastChild.remove();
    m.turns.forEach(function (t, ti) {
      // Consecutive entries of one kind make one bar; a long request is squeezed into SX_BARS bars.
      var kinds = [];
      t.rows.forEach(function (i) {
        var r = m.rows[i], k = r.failed ? "f" : r.kind === "a" ? "a" : "s";
        if (k === "f" || kinds[kinds.length - 1] !== k) kinds.push(k);
      });
      if (kinds.length > SX_BARS) {
        var out = [];
        for (var j = 0; j < SX_BARS; j++) {
          var part = kinds.slice(Math.floor(j * kinds.length / SX_BARS), Math.floor((j + 1) * kinds.length / SX_BARS));
          out.push(part.indexOf("f") >= 0 ? "f" : part.indexOf("a") >= 0 ? "a" : "s");
        }
        kinds = out;
      }
      var bars = el("span", { class: "sx-bars", "aria-hidden": "true" }, el("i", { class: "sx-bu" }));
      kinds.forEach(function (k) { bars.appendChild(el("i", { class: "sx-b" + k })); });
      var start = sxTurnText(t), title = start.length > 120 ? start.slice(0, 120) + "…" : start, label = (t.num ? "Request " + t.num + ": " : "") + title;
      var b = el("button", { type: "button", "data-t": ti, "data-k": title + "|" + kinds.join("") + "|" + t.rows.length + "|" + t.failed, tabindex: "-1", "aria-current": "false", title: label,
        "aria-label": label + ". " + plural(t.rows.length, "step") + (t.failed ? ", " + t.failed + " failed" : "") },
        bars, el("span", { class: "sx-num" }, el("span", { text: t.num ? String(t.num) : "Start" }), t.failed ? sxFail(t.failed + " failed") : null));
      var old = map.children[ti];
      if (!old) map.appendChild(b);
      else if (old.getAttribute("data-k") !== b.getAttribute("data-k")) old.replaceWith(b);
    });
    map.scrollTop = top;
  }
  function sxGoTurn(ti, focus) {
    var t = sx.m.turns[ti];
    if (!t) return;
    var r = sx.m.rows[t.u >= 0 ? t.u : t.rows[0]];
    sx.n = r.n;
    if (sx.view === "talk") {
      sxNowTurn(ti);
      sxGoTalk({ focus: focus });
    } else {
      var i = sx.shown.indexOf(r.i) >= 0 ? r.i : sxNearRow(r.i);
      sxSelect(i, { keepN: true, focus: focus });
      sxReveal("center");
    }
  }
  function sxGoTalk(opt) {
    var bi = sx.m.nBlock[sx.n];
    if (sx.mode === "mine") return sxTalk(opt);
    if (bi >= sx.lo && bi < sx.hi && sxBlockEl(bi)) {
      // A target near the edge of the rendered part would be moved by the blocks loaded next.
      sxShow(opt);
      return Promise.resolve();
    }
    return sxTalk(opt);
  }

  // ---- Find in this chat ----
  function sxFindClear() {
    var f = sx.find;
    clearTimeout(f.timer);
    f.seq++; f.q = ""; f.hits = []; f.list = []; f.i = -1; f.total = 0; f.more = false;
  }
  function sxFindInput() {
    var f = sx.find;
    clearTimeout(f.timer);
    f.seq++;
    f.timer = setTimeout(sxFindRun, 300);
  }
  function sxSearching() {
    $("sx").classList.toggle("sx-searching", !!$("sx-q").value);
    sxBarSet();
  }
  // keep: the chat grew under an active find. The matches are updated and the reader is not moved.
  function sxFindRun(keep) {
    var f = sx.find, q = keep ? f.q : $("sx-q").value, seq = ++f.seq;
    clearTimeout(f.timer);
    if (!sx.m) return;
    if (!q.trim()) { var a = sxAnchor(); sxFindClear(); sxFindApply(); sxRestore(a); return; }
    if (!keep) $("sx-found").textContent = "Searching…";
    fetchJson("/api/backup/find?id=" + encodeURIComponent(sx.chat.id) + "&q=" + encodeURIComponent(q) + "&limit=" + FIND_LIMIT).then(function (j) {
      if (seq !== f.seq || !sx.m) return;
      f.q = q; f.hits = j.hits; f.total = j.total; f.more = j.more;
      if (keep) { if (sx.view === "log") sxLogHits(); sxMatches(false); }
      else sxFindApply();
    }).catch(function (e) {
      if (seq !== f.seq) return;

      $("sx-found").textContent = "Could not search. " + (e && e.message ? e.message : "");
    });
  }
  function sxFindApply() {
    var f = sx.find;
    f.i = -1;
    if (sx.view === "log") { sxLogHits(); }
    sxMatches(true);
    sxRemark($("sx-talk"));
    sxRemark($("sx-insp-body"));
    if (f.i >= 0) sxGoHit();
    else if (sx.view === "log") sxInspect();
    sxBarSet();
  }
  // One match per row, in chat order; in Log only rows that the filters leave.
  function sxMatches(pick) {
    var f = sx.find, seen = {}, old = f.list[f.i];
    f.list = [];
    f.hidden = 0;
    f.hits.forEach(function (h) {
      var row = sx.m.nRow[h.n];
      if (row === undefined || seen[row]) return;
      seen[row] = true;
      if (sx.view === "log" && !sxVisible(sx.m.rows[row])) { f.hidden++; return; }
      f.list.push({ n: h.n, row: row, snippet: h.snippet, beyond: h.beyond });
    });
    f.i = -1;
    if (f.list.length) {
      var at = old && !pick ? old.row : sx.m.nRow[sx.n] || 0;
      for (var i = 0; i < f.list.length && f.list[i].row < at; i++) ;
      f.i = i < f.list.length ? i : 0;
    }
    sxFoundText();
  }
  function sxFoundText() {
    var f = sx.find, box = $("sx-found"), h = f.list[f.i];
    sxOff($("sx-prev"), !f.list.length); sxOff($("sx-next"), !f.list.length);
    clear(box);
    if (!f.q) return;
    var text = !f.list.length ? (f.hidden ? "No match in the rows shown." : "No match.") : fmtNum(f.i + 1) + " of " + fmtNum(f.list.length) + (f.list.length === 1 ? " match" : " matches");
    if (f.hidden) text += " " + fmtNum(f.hidden) + " more hidden by the filters.";
    if (f.more) text += " Only the first " + fmtNum(FIND_LIMIT) + " of " + fmtNum(f.total) + " matching entries are listed.";
    box.appendChild(el("span", { text: text }));
    if (h && h.beyond) box.appendChild(el("span", null, el("span", { text: " This match is past the 20 KB shown here. " }), sxDownload("Download the JSONL to read it.")));
  }
  // The Log rows that match show the text around the match.
  function sxLogHits() {
    var f = sx.find, list = $("sx-log").querySelectorAll(".sx-hit"), i;
    for (i = 0; i < list.length; i++) {
      list[i].classList.remove("sx-hit");
      list[i].children[2].textContent = sxSummary(sx.m.rows[Number(list[i].getAttribute("data-r"))]);
    }
    if (!f.q) return;
    var seen = {};
    f.hits.forEach(function (h) {
      var row = sx.m.nRow[h.n], b = sx.rowEl[row];
      if (!b || seen[row]) return;
      seen[row] = true;
      b.classList.add("sx-hit");
      sxMark(b.children[2], h.snippet);
    });
  }
  function sxGoHit() {
    var h = sx.find.list[sx.find.i];
    if (!h) return;
    sxFoundText();
    sxBarSet();
    if (sx.view === "log") {
      sx.seek = true;
      sx.logSel = null;
      sx.away = null;
      sx.inline = true;
      sx.n = h.n;
      sxSelect(h.row, { keepN: true });
      sxReveal("center");
    } else {
      sx.n = h.n;
      sxNowTurn(sx.m.rows[h.row].turn);
      var opt = { open: true };
      var done;
      if (sx.mode === "mine" && sx.m.rows[h.row].kind !== "u") done = sxMode("msg", opt);
      else {
        var bi = sx.m.nBlock[h.n], node = sx.mode === "mine" ? null : sxBlockEl(bi);
        // A block rendered before the search may have no note about the match.
        if (node && sx.m.blocks[bi].type !== "run") node.replaceWith(sxBlock(sx.m.blocks[bi]));
        done = sxGoTalk(opt);
      }
      var id = sx.chat.id;
      done.then(function () {
        var at = sx.chat && sx.chat.id === id && sx.mode !== "mine" && sxCurNode(), step = at && at.querySelector("details.sx-step");
        return at && Promise.resolve(step && step.sxDone).then(function () { sxShowMark(at); });
      });
    }
  }
  function sxFindStep(step) {
    var f = sx.find;
    if ($("sx-q").value !== f.q) { sxFindRun(); return; }
    if (!f.list.length) return;
    f.i = (f.i + step + f.list.length) % f.list.length;
    sxGoHit();
  }

  // ---- Chat: header, views, loading ----
  var SX_PANES = ["talk", "log", "work", "got"];
  function sxPressed() {
    var list = $("view-chats").querySelectorAll("button[data-mode]");
    for (var i = 0; i < list.length; i++) list[i].setAttribute("aria-pressed", list[i].getAttribute("data-mode") === sx.mode ? "true" : "false");
    SX_PANES.forEach(function (k) {
      var b = $("sx-p-" + k), off = !!sx.chat && !sx.chat.saved && k !== "work";
      b.setAttribute("aria-pressed", k === (sx.pane === "read" ? sx.view : sx.pane) ? "true" : "false");
      sxOff(b, off);
      b.title = off ? "No saved copy" : "";
    });
  }
  function sxSyncFilters() {
    ["a", "think", "call", "sys"].forEach(function (k) {
      $("sx-f-" + k).checked = sx.filt[k];
      $("sx-c-" + k).textContent = sx.m ? fmtNum(sx.m.counts[k]) : "";
    });
    var only = $("sx-only");
    only.options[1].textContent = "failed only (" + fmtNum(sx.m ? sx.m.failed : 0) + ")";
    only.options[2].textContent = "with images (" + fmtNum(sx.m ? sx.m.images : 0) + ")";
    only.options[1].disabled = !sx.m || !sx.m.failed;
    only.options[2].disabled = !sx.m || !sx.m.images;
    sxInjOption();
    var at = { failed: 1, images: 2, context: 3 }[sx.filt.only];
    only.value = at && !only.options[at].disabled ? sx.filt.only : "";
  }
  function sxLayout() {
    var text = sx.pane === "read" && !$("sx-body").hidden;
    $("sx").setAttribute("data-view", sx.pane === "read" ? sx.view : "talk"); // only the log needs the place of the list
    $("sx-read").hidden = sx.pane !== "read";
    $("sx-work").hidden = sx.pane !== "work";
    $("sx-got").hidden = sx.pane !== "got";
    $("sx-find").hidden = !text;
    $("sx-talkbar").hidden = !text || sx.view !== "talk";
    $("sx-talk").hidden = sx.view !== "talk";
    $("sx-map").hidden = !text || sx.view !== "log";
    $("sx-key").hidden = !text || sx.view !== "log";
    $("sx-filters").hidden = sx.view !== "log";
    $("sx-vc").hidden = sx.view !== "log";
    sxPressed();
  }
  // Draws the open view at the position.
  function sxRender(opt) {
    opt = opt || {};
    sxLayout();
    sxMatches(false);
    if (sx.view === "log") {
      sx.talkSeq++; clear($("sx-talk"));
      // Back from Conversation without moving: the row that was selected is selected again.
      var sel = sx.logSel && sx.logSel.pos === sx.n ? sx.logSel.n : undefined;
      sx.logSel = null;
      sxLog(sel);
      var at = sx.m.nRow[sx.n] || 0;
      if (!opt.keepScroll && at > 0) sxReveal("center", sxNearRow(at));
      return Promise.resolve();
    }
    sxParkDetail(); clear($("sx-log")); sx.rowEl = []; sx.shown = []; sx.selRow = -1;
    sxNowTurn(sxRowOf(sx.n).turn);
    return sxTalk(opt);
  }
  // The Log was scrolled away from its selection: the position is what is on screen. The selection stays.
  function sxTakePosition() {
    var row = sx.rowEl[sx.selRow];
    if (!row) return;
    var sel = sx.m.rows[sx.selRow].n;
    if (sxOnScreen(row)) { sx.n = sel; return; }
    var a = sxAnchor();
    if (a) { sx.n = a.n; sx.logSel = { n: sel, pos: a.n }; }
  }
  function sxView(v) {
    if (v === sx.view) return;
    var ready = sx.m && sx.m.rows.length && !$("sx-body").hidden;
    if (ready && sx.view === "log") sxTakePosition();
    sx.view = v; sx.away = null; sxSave();
    if (ready) sxRender({ reveal: true });
    else sxLayout();
  }
  // Leaves or comes back to the reader, which stays as it was.
  function sxPane(to) {
    if (!sx.chat || to === sx.pane) return Promise.resolve();
    // late: something was still loading, so what is on screen is not yet where the reader asked to be.
    if (sx.pane === "read") sx.place = { y: window.scrollY, a: sxAnchor(), late: !!sx.pending || !sx.m };
    sx.pane = to;
    sxLayout();
    if (to !== "read") {
      // The start of the other view, when the page was further down.
      var above = $("sx-" + to).getBoundingClientRect().top - sxBarHeight();
      if (above < 0) window.scrollBy(0, above);
      if (to === "work") return sxWork();
      if (!sx.inj.asked) sxInjLoad();
      return Promise.resolve();
    }
    var place = sx.place, grown = sx.grown;
    sx.place = sx.grown = null;
    if (!sx.m) return sx.loading || sxLoad();
    if ($("sx-body").hidden) return grown ? sxReload(grown) : Promise.resolve();
    var done = Promise.resolve();
    sxBarSet();
    sxHold();
    if (place && place.late) done = sxRender();
    else if (place) { window.scrollTo(0, place.y); sxRestore(place.a); }
    return grown ? done.then(function () { return sxReload(grown); }) : done;
  }
  // The title and the facts of the open chat, and what it has. Again when a chat gets its copy.
  function sxHead() {
    var r = sx.chat, title = $("s-title"), note = $("sx-work-note"), name = sxTitle(r);
    var said = r.saved ? "" : sxLater(r) ? "This chat has no saved copy yet: one is made when it ends. Its crew work is here now." : "This chat has no saved copy. Only the crew work is kept.";
    // Written only when it changes: a selection in it stays.
    if (title.textContent !== name) title.textContent = title.title = name;
    note.hidden = !!r.saved;
    if (note.textContent !== said) note.textContent = said;
    sxFacts();
    sxLayout();
  }
  function sxFacts() {
    var r = sx.chat, out = $("sx-facts"), box = el("div"), last = r.saved ? r.last_ts : sxLast(r);
    var to = sxDayKey(r.first_ts) === sxDayKey(last) ? sxClock(last) : sxDay(last) + ", " + sxClock(last);
    box.appendChild(sxRepo(r));
    box.appendChild(el("span", { text: sxDay(r.first_ts) + ", " + sxClock(r.first_ts) + " to " + to }));
    if (r.saved) {
      box.appendChild(el("span", { text: plural(r.messages, "message") }));
      if (sx.m && sx.m.failed) box.appendChild(sxFail(plural(sx.m.failed, "failed call")));
      var size = "(" + fmtBytes(r.bytes_raw) + ")", dl = sxDownload("");
      dl.appendChild(sxWide("Download ")); dl.appendChild(el("span", { text: "JSONL " + size }));
      dl.setAttribute("aria-label", "Download JSONL " + size);
      box.appendChild(dl);
    }
    if (box.innerHTML === out.innerHTML) return;
    clear(out);
    while (box.firstChild) out.appendChild(box.firstChild);
  }
  function sxState(node) { var box = $("sx-state"); clear(box); if (node) box.appendChild(node); }
  function sxOutline(id, seq) {
    var items = [];
    function next() {
      return fetchJson("/api/backup/outline?id=" + encodeURIComponent(id) + "&offset=" + items.length + "&limit=" + OUTLINE_PAGE).then(function (j) {
        items = items.concat(j.items);
        return seq === sx.seq && j.items.length && items.length < j.total ? next() : items;
      });
    }
    return next();
  }
  // The request picker, the map and the counters of the open chat.
  function sxChrome() {
    var sel = $("sx-jump"), m = sx.m;
    m.turns.forEach(function (t, i) {
      var text = (t.num ? t.num + " of " + m.requests + ": " : "") + sxTurnText(t).slice(0, 60);
      if (!sel.options[i]) sel.appendChild(el("option", { text: text }));
      else if (sel.options[i].textContent !== text) sel.options[i].textContent = text;
    });
    while (sel.options.length > m.turns.length) sel.remove(sel.options.length - 1);
    sxMap();
    sxSyncFilters();
    sxFacts();
  }
  // Takes the open chat off the screen. r: the next one, or null.
  function sxBlank(r) {
    sx.chat = sx.row = r; sx.pane = "read"; sx.place = sx.grown = sx.loading = null; sx.m = null; sx.n = 0; sx.data = {}; sx.wait = {}; sx.open = {}; sx.inline = false;
    sx.detailKey = ""; sx.logSel = null; sx.away = null; sx.pending = null; sx.seek = false; sx.mode = sx.kept;
    clear($("sx-map")); clear($("sx-jump"));
    sxInjReset(); sxInjDetail(null); sxInjLine(); sxInjAll();
    sxFindClear();
    $("sx-q").value = "";
    clear($("sx-found"));
    sxSearching();
    sxParkDetail(); clear($("sx-log")); clear($("sx-talk")); sx.rowEl = []; sx.shown = []; sx.selRow = -1;
    sxWorkReset();
    $("sx-body").hidden = true;
    sxLayout();
  }
  // Back to no chat: the header has another repo than the open one.
  function sxClose() {
    sx.seq++;
    sxBlank(null);
    ["sx-facts", "sx-state"].forEach(function (id) { clear($(id)); });
    $("s-title").textContent = "Pick a chat to read it"; $("s-title").title = "";
    $("sx").classList.add("sx-none");
    sxSetList(false);
    sxMarkList();
    sxNear();
  }
  // Another chat, or another state of this one, takes the place of what is open. Nothing is loaded yet.
  function sxSwap(r, run) {
    sx.seq++;
    sxBlank(r);
    if (run || !r.saved) sx.pane = "work";
    sx.work.run = sx.work.go = run || "";
    $("sx").classList.remove("sx-none");
    sxMarkList();
    sxNear();
    sxState(null);
    sxHead();
  }
  // keepFocus: opened with Newer or Older chat, the focus stays on the button. run: a crew run to show.
  // A chat without a copy has no text to ask for.
  function sxOpen(r, keepFocus, run) {
    sxSwap(r, run);
    sxSetList(false);
    if (!keepFocus) $("s-title").focus({ preventScroll: true });
    window.scrollTo(0, 0);
    return sx.pane === "work" ? sxWork() : sxLoad();
  }
  // Reads the text of the open chat.
  function sxLoad() {
    var r = sx.chat, seq = ++sx.seq;
    sxState(el("div", { class: "state" }, el("p", { text: "Loading this chat…" }), el("div", { class: "p-sk" }), el("div", { class: "p-sk" }), el("div", { class: "p-sk" })));
    return sx.loading = sxOutline(r.id, seq).then(function (items) {
      if (seq !== sx.seq) return;
      sx.m = sxModel(items);
      // After the chat is drawn, so that opening it is not slower. Received has asked already when it was open first.
      var later = function () {
        if (seq !== sx.seq) return;
        if (sx.inj.asked) sxInjApply();
        else setTimeout(function () { if (seq === sx.seq) sxInjLoad(); }, 0);
      };
      if (!sxReadable(sx.m)) {
        later();
        sxState(el("p", { class: "state", text: r.messages ? "No readable entries in this transcript." : "This chat was closed before anything was written." }));
        return;
      }
      sxState(null);
      $("sx-body").hidden = false;
      sxChrome();
      return sxRender({ scroll: false }).then(later);
    }).catch(function (e) {
      if (seq !== sx.seq) return;
      sx.loading = null;
      $("sx-body").hidden = true;
      sxLayout();
      var again = sxButton("Try again", "primary", function () { sxOpen(sx.row); });
      sxState(el("div", { class: "state", role: "alert" }, el("p", null, el("strong", { text: "This chat could not be opened. " }), el("span", { text: e && e.message ? e.message : "" })), again));
    });
  }
  function sxReadable(m) { return !!m && m.rows.some(function (x) { return x.kind !== "sys"; }); }
  // A redraw may drop the keyboard focus: returns how to put it back where it was.
  function sxFocusSpot(node) {
    var spot = null;
    function into(box, find) {
      if (!spot && box.contains(node)) spot = function () {
        if (node.isConnected && document.activeElement === node) return;
        var to = find();
        if (to && !to.contains(document.activeElement)) to.focus({ preventScroll: true });
      };
    }
    var block = node.closest("[data-b]"), step = node.closest("[data-r]"), turn = node.getAttribute("data-t");
    var bi = block && block.getAttribute("data-b"), ri = step && step.getAttribute("data-r");
    into($("sx-map"), function () { return $("sx-map").children[turn]; });
    into($("sx-facts"), function () { return $("sx-facts").querySelector("a"); });
    into($("sx-insp"), function () { return $("sx-insp"); });
    into($("sx-log"), function () { return sx.rowEl[sx.selRow]; });
    into($("sx-talk"), function () {
      if (turn !== null) return $("sx-talk").querySelector('[data-t="' + turn + '"]');
      var b = bi !== null && sxBlockEl(bi);
      return b && ((ri !== null && b.querySelector('[data-r="' + ri + '"] summary')) || b);
    });
    return spot;
  }
  // The open chat grew: draw the new part and leave the reader where they are.
  function sxRedraw(was, m) {
    var fresh = !sxReadable(was), a = fresh ? null : sxAnchor(), refocus = sxFocusSpot(document.activeElement);
    var sel = sx.view === "log" && sx.selRow >= 0 ? was.rows[sx.selRow].n : null;
    var scrolls = Array.prototype.map.call($("sx-insp-body").querySelectorAll(".sx-out"), function (x) { return x.scrollTop; });
    sx.m = m;
    sxInjMap();
    sx.n = Math.min(sx.n, Math.max(0, m.total - 1));
    sxState(null);
    $("sx-body").hidden = false;
    sxChrome();
    var done = Promise.resolve();
    if (fresh) done = sxRender({ scroll: false });
    else if (sx.view === "log") {
      sxLayout();
      sxMatches(false);
      sxLog(sel === null ? undefined : sel);
    } else if (sx.pending || !$("sx-blocks") && sx.mode !== "mine") done = sxTalk(sx.pending || { scroll: false });
    else if (sx.mode === "mine") { sxNowTurn(sxRowOf(sx.n).turn); done = sxTalk({ scroll: false }); }
    else { sxNowTurn(sxRowOf(sx.n).turn); sxPatchTalk(was); }
    sxRestore(a);
    if (refocus) refocus();
    Array.prototype.forEach.call($("sx-insp-body").querySelectorAll(".sx-out"), function (x, i) { x.scrollTop = scrolls[i] || 0; });
    return done;
  }
  function sxReload(r) {
    var seq = ++sx.seq, before = sx.chat;
    sx.chat = r;
    return sxOutline(r.id, seq).then(function (items) {
      if (seq !== sx.seq) return;
      var was = sx.m, m = sxModel(items);
      $("s-title").textContent = $("s-title").title = sxTitle(r);
      if (!sxReadable(m)) { sx.m = m; sxFacts(); secError("chats", ""); return; }
      // Full pages do not change when a chat grows; the last, partial one does.
      if (!was || m.total < was.total) { sx.data = {}; sx.wait = {}; }
      else Object.keys(sx.wait).forEach(function (p) { if (Number(p) >= Math.floor(was.total / PAGE)) { delete sx.data[p]; delete sx.wait[p]; } });
      var need = [];
      if (sxReadable(was)) {
        if (sx.view === "log") { if (sx.selRow >= 0 && !$("sx-insp").hidden && m.rows[sx.selRow]) need = [m.rows[sx.selRow]]; }
        else if (sx.mode !== "mine") for (var i = sx.lo; i < sx.hi && i < m.blocks.length; i++) {
          if (m.blocks[i].type !== "run" && (!was.blocks[i] || sxBlockSig(was.blocks[i]) !== sxBlockSig(m.blocks[i]))) need.push(m.blocks[i].rows[0]);
        }
      }
      return sxNeed(need).then(function () {
        if (seq !== sx.seq) return;
        var done = sxRedraw(was, m);
        sxInjApply(); // the items move to the new blocks and rows
        sxInjLoad();
        if (sx.find.q && $("sx-q").value === sx.find.q) sxFindRun(true);
        secError("chats", "");
        return done;
      });
    }).catch(function (e) {
      if (seq !== sx.seq) return;
      sx.chat = before; // still the old text on screen: the next load of the list sees the change again
      secError("chats", e && e.message ? e.message : "Unknown error");
    });
  }

  // ---- Crew work of the open chat: all its runs, whatever Since in Crew says ----
  var SX_RUNS = 200;
  // sig: what is on screen. run: the one a link came for; go: it still has to be brought in view.
  function sxWorkReset() {
    sx.work = { seq: 0, sig: "", run: "", go: "" };
    clear($("sx-work-table")); clear($("sx-work-err"));
    $("sx-work-scroll").hidden = true;
    $("sx-work-sum").textContent = "";
  }
  function sxWork() {
    var w = sx.work, seq = ++w.seq;
    if (!w.sig) $("sx-work-sum").textContent = "Loading the crew work…";
    return fetchJson("/api/dispatches?session=" + encodeURIComponent(sx.chat.id) + "&limit=" + SX_RUNS).then(function (rows) {
      if (w !== sx.work || seq !== w.seq) return;
      clear($("sx-work-err"));
      sxWorkDraw(rows);
    }).catch(function (e) {
      if (w !== sx.work || seq !== w.seq) return;
      if (!w.sig) $("sx-work-sum").textContent = "";
      var box = $("sx-work-err"), text = "Could not load the crew work. " + (e && e.message ? e.message : "");
      if (box.firstChild && box.firstChild.firstChild.textContent === text) return; // said already
      clear(box);
      box.appendChild(el("div", { class: "state" }, el("p", { text: text }), sxButton("Try again", "", function () { $("s-title").focus({ preventScroll: true }); clear(box); sxWork(); })));
    });
  }
  function sxWorkDraw(rows) {
    var w = sx.work, all = rows.length < SX_RUNS, runs = all ? rows.length : Math.max(rows.length, sx.row.runs || 0);
    // The rows are all there is, else the list knows the totals.
    var sum = function (k) {
      var known = rows.filter(function (r) { return typeof r[k] === "number"; });
      return all ? (known.length ? known.reduce(function (n, r) { return n + r[k]; }, 0) : null) : sx.row[k];
    };
    var tokens = sum("tokens"), cost = sum("cost_usd"), time = sum("duration_ms");
    var text = !rows.length ? "The crew did not work in this chat."
      : [plural(runs, "run"), tokens ? fmtTokens(tokens) + " tokens" : "", typeof cost === "number" ? fmtUsd(cost) : "", time ? fmtDur(time) : ""].filter(Boolean).join(", ")
        + (runs > rows.length ? ". Showing " + rows.length + " of " + fmtNum(runs) + " runs." : "");
    if (w.go && !pjById(rows, w.go)) { text += " The run you followed is not in this list."; w.go = ""; }
    var sig = JSON.stringify([text, rows]);
    if (sig === w.sig && !w.go) return;
    w.sig = sig;
    $("sx-work-sum").textContent = text;
    $("sx-work-scroll").hidden = !rows.length;
    var t = $("sx-work-table"), had = t.contains(document.activeElement), at = null, tb = el("tbody");
    clear(t);
    head(t, [["Time"], ["Role"], ["Model"], ["Effort"], ["Status"], ["Duration", "num"], ["Tokens", "num"], ["Cost", "num"], ["Task"]]);
    rows.forEach(function (r) {
      var task = el("td", { class: "task", text: r.task || "–" });
      if (r.status === "blocked" && r.reason) task.appendChild(el("span", { class: "reason", text: "Reason: " + r.reason }));
      var time = cell(fmtTime(r.ts), "t-one");
      if (r.id) time.appendChild(el("span", { class: "sub mono", title: r.id, text: "#" + shortId(r.id) }));
      var st = el("td", null, badge(r.status));
      if (r.retry_of) st.appendChild(el("span", { class: "sub", title: r.retry_of, text: "↻ retry of #" + shortId(r.retry_of) }));
      if (r.escalated) st.appendChild(el("span", { class: "sub", text: "▲ escalated" }));
      var tr = el("tr", w.run && r.id === w.run ? { class: "sel", tabindex: "-1", "data-run": r.id } : null, time, cell(r.role || "–", "t-one t-main"), cell(r.resolved_model || r.model || "inherit", "t-id"),
        cell(r.effort || "–", "t-l"), st, cell(fmtDur(r.duration_ms), "num"), cell(fmtTokens(r.tokens), "num"), cell(fmtUsd(r.cost_usd), "num"), task);
      if (w.run && r.id === w.run) at = tr;
      tb.appendChild(tr);
    });
    t.appendChild(tb);
    tableFit(t);
    if (!at || !(w.go || had)) return;
    at.focus({ preventScroll: true });
    if (w.go) at.scrollIntoView({ block: "center" });
    w.go = "";
  }
  // A chat by its id: in the list on screen, else in all. A run in this repo can be of a chat that started in another one.
  function sxLookUp(id, offset) {
    var r = offset ? null : pjById(sx.items, id);
    if (r) return Promise.resolve(r);
    return sxAsk("", offset, 1000, true).then(function (d) {
      return pjById(d.items, id) || (d.items.length && offset + d.items.length < d.total ? sxLookUp(id, offset + d.items.length) : null);
    });
  }
  // From Retries: the chat of a run, at its crew work, with that run in view.
  function sxGoRun(id, run) {
    var open = sx.chat && sx.chat.id;
    var done = selectTab("chats");
    $(open ? "s-title" : "tab-chats").focus({ preventScroll: true }); // a small screen has no title while no chat is open
    return done.then(function () { return open === id ? sx.row : sxLookUp(id, 0); }).then(function (r) {
      // The user went on to something else meanwhile.
      if (state.tab !== "chats" || (sx.chat && sx.chat.id) !== open) return;
      if (!r) throw new Error("That chat is not listed any more.");
      if (open !== id) return sxOpen(r, true, run);
      sx.work.run = sx.work.go = run;
      return sx.pane === "work" ? sxWork() : sxPane("work");
    }).catch(function (e) { secError("chats", e && e.message ? e.message : "Unknown error"); });
  }

  $("s-q").addEventListener("input", function (e) {
    clearTimeout(sx.timer);
    var v = e.target.value;
    sx.timer = setTimeout(function () { sx.q = v.trim(); loadSessions(); }, 300);
  });
  $("s-more").addEventListener("click", function () {
    var had = sx.items.length;
    sx.want += PAGE;
    loadSessions().then(function () {
      var r = sx.items[had], b = r && $("s-list").querySelector('[data-id="' + r.id + '"]');
      if (b && [$("s-more"), $("s-q")].indexOf(document.activeElement) >= 0) b.focus();
    });
  });
  $("sx-choose").addEventListener("click", function () {
    if ($("sx").classList.contains("sx-open")) { sxCloseList(); return; }
    sx.back = window.scrollY;
    sxSetList(true);
    window.scrollTo(0, 0);
    $("s-q").focus();
  });
  $("sx-list").addEventListener("keydown", function (e) {
    if (e.key === "Escape" && $("sx").classList.contains("sx-open") && !(e.target.id === "s-q" && e.target.value)) { sxCloseList(); $("sx-choose").focus({ preventScroll: true }); }
  });
  $("sx-newer").addEventListener("click", function () { var r = sxSibling(-1); if (r) sxOpen(r, true); });
  $("sx-older").addEventListener("click", function () { var r = sxSibling(1); if (r) sxOpen(r, true); });
  SX_PANES.forEach(function (k) {
    $("sx-p-" + k).addEventListener("click", function () {
      if (!sx.chat || $("sx-p-" + k).getAttribute("aria-disabled") === "true") return;
      if (k === "work" || k === "got") { sxPane(k); return; }
      sxPane("read");
      sxView(k);
    });
  });
  Array.prototype.forEach.call($("view-chats").querySelectorAll("button[data-mode]"), function (b) {
    b.addEventListener("click", function () {
      var mode = b.getAttribute("data-mode");
      if (sx.m && mode !== sx.mode) sxMode(mode, { reveal: true }, true);
      else { sx.kept = sx.mode = mode; sxSave(); sxPressed(); }
    });
  });
  $("sx-turn-prev").appendChild(sxIcon("up"));
  $("sx-turn-next").appendChild(sxIcon("down"));
  $("sx-prev").appendChild(sxIcon("up"));
  $("sx-next").appendChild(sxIcon("down"));
  $("sx-turn-prev").addEventListener("click", function () { sxGoTurn($("sx-jump").selectedIndex - 1); });
  $("sx-turn-next").addEventListener("click", function () { sxGoTurn($("sx-jump").selectedIndex + 1); });
  $("sx-jump").addEventListener("change", function (e) { sxGoTurn(e.target.selectedIndex); });
  $("sx-q").addEventListener("input", function () { sxSearching(); sxFindInput(); });
  $("sx-q").addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); sxFindStep(e.shiftKey ? -1 : 1); }
  });
  $("sx-prev").addEventListener("click", function () { sxFindStep(-1); });
  $("sx-next").addEventListener("click", function () { sxFindStep(1); });
  ["a", "think", "call", "sys"].forEach(function (k) {
    $("sx-f-" + k).addEventListener("change", function (e) { sx.filt[k] = e.target.checked; sxSave(); if (sx.m) sxRefilter(); });
  });
  $("sx-only").addEventListener("change", function (e) { sx.filt.only = e.target.value; sxSave(); if (sx.m) sxRefilter(); });
  $("sx-log").addEventListener("click", sxLogClick);
  $("sx-log").addEventListener("keydown", sxLogKey);
  $("sx-map").addEventListener("click", function (e) {
    var b = e.target.closest("button");
    if (b) sxGoTurn(Number(b.getAttribute("data-t")));
  });
  $("sx-map").addEventListener("keydown", function (e) {
    var b = e.target.closest("button"), map = $("sx-map");
    if (!b) return;
    var at = Number(b.getAttribute("data-t")), last = map.children.length - 1;
    var to = e.key === "ArrowRight" || e.key === "ArrowDown" ? at + 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? last : null;
    if (to === null) return;
    e.preventDefault();
    to = Math.max(0, Math.min(last, to));
    sxGoTurn(to);
    map.children[to].focus({ preventScroll: true });
  });
  window.addEventListener("scroll", function () {
    cancelAnimationFrame(sx.spy);
    sx.spy = requestAnimationFrame(function () {
      sxSpy();
      if (sx.hold || state.tab !== "chats" || sx.pane !== "read" || !sx.m) return;
      var node = sxPosNode();
      // Where the reader is, when that is not where the position is: a new width returns here.
      sx.away = node && !sxOnScreen(node) ? sxAnchor() : null;
    });
  }, { passive: true });
  // A new width moves the text: bring the position back.
  var sxWidth = window.innerWidth;
  window.addEventListener("resize", function () {
    if (window.innerWidth === sxWidth) return;
    sxWidth = window.innerWidth;
    drawCharts();
    if (state.tab !== "chats" || sx.pane !== "read" || !sx.m || !sx.m.rows.length) return;
    sxHold();
    cancelAnimationFrame(sx.resize);
    sx.resize = requestAnimationFrame(function () {
      sxHold();
      sxBarSet();
      if (sx.view === "log") { sxPlaceDetail(); sxInspect(); if (sx.away) sxRestore(sx.away); else sxReveal("nearest"); return; }
      if (sx.away) { sxRestore(sx.away); return; }
      var node = sx.mode === "mine" ? $("sx-talk").querySelector('[aria-current="true"]') : sxCurNode();
      if (node && sxRowOf(sx.n).i > 0) sxScrollTo(node);
    });
  });
  if (window.ResizeObserver) {
    var sxBarWatch = new ResizeObserver(sxBarSet);
    sxBarWatch.observe($("sx-top"));
    sxBarWatch.observe($("sx-find"));
  }

  // ---- What a new chat of a repo would be given, from /api/context. Reads only. ----
  var cx = { repo: "", failed: "", moment: "session", role: "", seq: 0, query: "", sigs: {}, open: {}, text: "", timer: null };
  var CX_GONE = "the folder of this repo no longer exists", CX_WAITS = "waiting for approval";
  // Absolute and local: the server refuses network paths.
  function cxAbsolute(p) { return /^([A-Za-z]:[\\/]|\/(?!\/))/.test(String(p || "")); }
  function cxTokens(chars) { return "about " + fmtTokens(Math.ceil(chars / 4)) + " tokens"; }
  function cxState(node) {
    var box = $("cx-state"), had = box.contains(document.activeElement);
    clear(box);
    if (node) box.appendChild(node);
    if (had) (box.querySelector("button") || $("ln-context")).focus({ preventScroll: true });
  }
  function cxProblem(title, text, again) {
    cxState(el("div", { class: "n-one", role: "alert" }, el("span", null, el("strong", { text: title + " " }), el("span", { text: text })), again ? sxButton("Try again", "", function () { again(); }) : null));
  }
  function cxLoading() { cxState(el("p", { class: "muted n-state", text: "Loading…" })); }
  function cxRoles() {
    return fetchJson("/api/agents").then(function (rows) {
      var ids = (Array.isArray(rows) ? rows : []).map(function (a) { return a.id; }).filter(function (id) { return /^crew-/.test(id); });
      var sel = $("cx-role");
      cx.rolesDone = true; cx.rolesError = "";
      if (sel.getAttribute("data-sig") === ids.join()) return;
      sel.setAttribute("data-sig", ids.join());
      clear(sel);
      ids.forEach(function (id) { sel.appendChild(el("option", { value: id, text: id })); });
      if (ids.indexOf(cx.role) < 0) cx.role = ids.indexOf("crew-builder") >= 0 ? "crew-builder" : ids[0] || "";
      sel.value = cx.role;
    }).catch(function (e) { cx.rolesDone = true; cx.rolesError = e.message || "The dashboard did not answer."; }); // the role select stays as it is
  }
  function cxLoad(auto) {
    var had = cx.role;
    cx.repo = page.repo;
    cxRoles().then(function () { if (!had && cx.repo && cx.moment === "subagent" && secs.context.open) cxFetch(); });
    return cxFetch(auto);
  }
  function cxCount(data) {
    secCount("context", data.off === CX_GONE ? "folder not found" : data.off || !data.blocks.length ? "nothing" : "about " + fmtTokens(data.tokens_estimate) + " tokens at chat start");
  }
  // Only for the count of the closed line.
  function cxPeek() {
    var repo = page.repo, seq = ++cx.seq;
    if (!repo || repoOnly(repo)) { secCount("context", repo ? "only " + repoOnly(repo) : "choose a repo"); return Promise.resolve(); }
    return fetchJson("/api/context?repo=" + encodeURIComponent(repo) + "&moment=session").then(function (data) { if (seq === cx.seq && repo === page.repo) cxCount(data); },
      function () { if (seq === cx.seq && repo === page.repo) secBad("context"); });
  }
  function cxControls() {
    var list = $("lb-context").querySelectorAll("button[data-moment]");
    for (var i = 0; i < list.length; i++) list[i].setAttribute("aria-pressed", list[i].getAttribute("data-moment") === cx.moment ? "true" : "false");
    $("cx-promptbar").hidden = cx.moment !== "prompt";
    $("cx-rolebar").hidden = cx.moment !== "subagent";
  }
  // auto: by the timer. An error on screen stays until there is another answer.
  function cxFetch(auto) {
    cxControls();
    var only = repoOnly(cx.repo);
    $("cx-ask").hidden = !cx.repo || !!only;
    if (!cx.repo || only) {
      cx.seq++; cx.query = ""; cx.base = "";
      $("cx-body").hidden = true;
      if (only) {
        cx.choice = null;
        secCount("context", "only " + only);
        if ($("cx-state").textContent !== repoOnlyText(only)) cxState(el("p", { class: "muted n-state", text: repoOnlyText(only) }));
        return Promise.resolve();
      }
      secCount("context", "choose a repo");
      if (!$("cx-state").firstChild || !cx.choice) { cx.choice = el("div"); cxState(cx.choice); }
      repoChoice(cx.choice, "What a chat gets depends on its repo. Choose one:", function () { $("ln-context").focus(); });
      return Promise.resolve();
    }
    cx.choice = null;
    if (cx.moment === "subagent" && !cx.role) {
      // No answer can be asked for, so the preview of another moment must not stay.
      cx.seq++; cx.base = ""; cx.query = "";
      $("cx-body").hidden = true;
      if (!cx.rolesDone) cxLoading();
      else cxProblem(cx.rolesError ? "Could not load the roles." : "No crew role to preview.", cx.rolesError, function () {
        cx.rolesDone = false;
        cxLoading();
        cxRoles().then(cxFetch);
      });
      return Promise.resolve();
    }
    var p = new URLSearchParams(); p.set("repo", cx.repo); p.set("moment", cx.moment);
    if (cx.moment === "prompt") p.set("prompt", $("cx-prompt").value);
    if (cx.moment === "subagent") p.set("role", cx.role);
    var query = p.toString(), seq = ++cx.seq;
    var base = cx.repo + "|" + cx.moment + "|" + (cx.moment === "subagent" ? cx.role : "");
    if (base !== cx.base) {
      // Another repo or moment: the old answer must not stay on screen as if it were the new one.
      cx.base = base; cx.query = ""; cx.sigs = {};
      $("cx-body").hidden = true;
      errorBox($("le-context"), "", "");
      if (auto !== true) cxLoading();
    } else if (query !== cx.query) $("cx-busy").textContent = "Updating…";
    return fetchJson("/api/context?" + query).then(function (data) {
      if (seq !== cx.seq) return;
      cx.query = query;
      $("cx-busy").textContent = "";
      secError("context", ""); cx.failed = "";
      cxRender(data);
      if (cx.moment === "session") cxCount(data); else secOk("context");
      stamp();
    }).catch(function (e) {
      if (seq !== cx.seq) return;
      $("cx-busy").textContent = "";
      if (cx.query === query) { secError("context", e.message); return; }
      cx.query = ""; cx.base = "";
      $("cx-body").hidden = true;
      secBad("context");
      // Said already: the timer does not say it again.
      if (auto === true && cx.failed === e.message && $("cx-state").firstChild) return;
      cx.failed = e.message;
      cxProblem("Could not build the preview.", e.message, cxFetch);
    });
  }

  // Redraws one section only when its data changed; focus, open rows and box scrolls stay.
  function cxSection(id, sig, fill) {
    var box = $(id), key = JSON.stringify(sig);
    if (cx.sigs[id] === key) return;
    cx.sigs[id] = key;
    var at = box.contains(document.activeElement) ? document.activeElement.getAttribute("data-k") : null, tops = {};
    Array.prototype.forEach.call(box.querySelectorAll("pre[data-k]"), function (n) { tops[n.getAttribute("data-k")] = n.scrollTop; });
    clear(box);
    fill(box);
    Array.prototype.forEach.call(box.querySelectorAll("[data-k]"), function (n) {
      var k = n.getAttribute("data-k");
      if (tops[k]) n.scrollTop = tops[k];
      if (k === at) n.focus({ preventScroll: true });
    });
  }
  // A foldable row that remembers if it is open.
  function cxFold(key, head, body) {
    var det = el("details", { class: "cx-fold" });
    det.appendChild(el("summary", { "data-k": key }, sxIcon("chev"), head));
    var box = el("div", { class: "cx-in" });
    body.forEach(function (n) { box.appendChild(n); });
    det.appendChild(box);
    det.open = !!cx.open[key];
    det.addEventListener("toggle", function () { if (det.isConnected) cx.open[key] = det.open; });
    return det;
  }
  // The way to an item. Its text is in its own place, so here it is only the tooltip and the name for a screen reader.
  function cxId(kind, id, key, text) {
    var letter = { rule: "R", memory: "M", todo: "T", note: "N" }[kind], name = letter + id;
    if (!letter) return el("span", { class: "cx-id", text: kind + " " + id });
    var b = sxButton("Go to " + name, "sx-plain cx-id", function () { cxToItem(name); });
    if (text) { b.title = text; b.setAttribute("aria-label", "Go to " + name + ": " + text); }
    b.setAttribute("data-k", key + name);
    return b;
  }
  function cxToItem(key) {
    rlLeave();
    pjSearch("");
    // Notes are read on their own; what the others need comes with Needs you.
    if (key.charAt(0) === "N") { note.goto = key; secSet(secs.notes, true); }
    else {
      pj.sig = ""; // drawn again also when the lists did not change
      pj.unused = false;
      pj.open = key; pj.goto = key;
    }
    secGo("needs");
  }
  // The line under an injected item: who a rule is for, or what made the item load.
  function cxMatched(x) {
    if (!x.trigger) return "";
    if (x.kind === "rule") return "For: " + pjAudience(x.trigger);
    return "Matched: " + (x.kind === "memory" ? pjTriggerList(x.trigger) : x.trigger);
  }
  // Items are listed by id: their texts are in their own places, and as the chat gets them in Raw text.
  function cxBlock(b) {
    var items = b.items || [];
    var head = el("span", { class: "cx-head" }, el("span", { class: "cx-title", text: b.title }), el("span", { class: "sx-muted", title: b.source, text: cxSource(b.source) }),
      el("span", { class: "sx-muted cx-size", text: (items.length ? plural(items.length, "item") + ", " : "") + cxTokens(b.text.length) }));
    if (!items.length) return el("li", { class: "cx-line" }, head);
    var ul = el("ul", { class: "cx-ids" });
    items.forEach(function (x) { ul.appendChild(el("li", null, cxId(x.kind, x.id, "i-", x.text), el("span", { class: "sx-muted", text: cxMatched(x) }))); });
    return el("li", null, cxFold("b-" + cx.moment + "-" + b.id, head, [ul]));
  }
  // The items first: they are of this repo. The texts that every chat gets are one closed line.
  function cxBlocks(box, blocks) {
    var own = blocks.filter(function (b) { return !(b.items || []).length; });
    blocks.forEach(function (b) { if (own.indexOf(b) < 0) box.appendChild(cxBlock(b)); });
    if (!own.length) return;
    var ul = el("ul", { class: "cx-list" }), chars = own.reduce(function (n, b) { return n + b.text.length; }, 0);
    own.forEach(function (b) { ul.appendChild(cxBlock(b)); });
    box.appendChild(el("li", null, cxFold("own-" + cx.moment, el("span", { class: "cx-head" },
      el("span", { class: "cx-title", text: "From Agents Crew: " + plural(own.length, "block") + ", " + cxTokens(chars) })), [ul])));
  }
  // The settings file a row comes from: named by the server for routes and models, else the files in use.
  function cxWhere(c, files) {
    var from = c.from === "repo" ? files.filter(function (f) { return /\.agents-crew\.json$/.test(f); })
      : c.from === "user" ? files.filter(function (f) { return !/\.agents-crew\.json$/.test(f); }) : files;
    var box = el("span", null, el("span", { text: from.length > 1 ? "Set in one of " : "Set in " }));
    from.forEach(function (f, i) {
      if (i) box.appendChild(el("span", { text: " or " }));
      box.appendChild(cxFileName(f));
    });
    if (!from.length) box.appendChild(el("span", { text: c.from === "user" ? "your settings file" : "a settings file" }));
    return box;
  }
  function cxHow(c, i, files) {
    var how = el("div", { class: "cx-how" });
    how.appendChild(cxWhere(c, files));
    // Only plain words go into a command that is pasted into a shell; anything else is edited in the file.
    var plain = typeof c.value !== "object" && /^[\w.-]+$/.test(c.key) && /^[\w.-]+$/.test(String(c.value));
    // The backups and the budget are of the user, for every repo: a repo file cannot set the first and only lowers the second.
    var where = /^(backup|budget)(\.|$)/.test(c.key) ? "" : " --repo";
    how.appendChild(cxCommand((plain ? "crew config set " + c.key + " " + c.value : "crew config edit") + where, i));
    if (c.key.indexOf("routes.") === 0) {
      var go = sxButton("See the agents", "sx-plain", function () { secGo("agents"); $("ln-agents").focus(); });
      go.setAttribute("data-k", "a-" + c.key);
      how.appendChild(go);
    }
    return how;
  }
  function cxConfig(box, config) {
    config.warnings.forEach(function (w, i) {
      var found = /^(.*?(?:\.agents-crew|[\\/]config)\.json): ([\s\S]*)$/.exec(String(w));
      var p = el("div", { class: "cx-warn" }, el("p", null, el("strong", { text: "Warning: " }), el("span", { text: found ? found[2] : String(w) })));
      if (found) {
        p.appendChild(el("div", { class: "cx-how" }, el("span", null, el("span", { text: "In " }), cxFileName(found[1])),
          cxCommand("crew config edit" + (/\.agents-crew\.json$/.test(found[1]) ? " --repo" : ""), "w" + i)));
      }
      box.appendChild(p);
    });
    if (!config.changed.length) {
      box.appendChild(el("p", { text: "Everything is at its default." }));
      box.appendChild(el("div", { class: "cx-how" }, el("span", { text: "To change a setting for this repo, ask in the chat: \"use the deep tier for crew-ui in this repo\". Or run a command like this in its folder:" }),
        cxCommand("crew config set routes.crew-ui.tier deep --repo", "example")));
    } else {
      box.appendChild(el("p", { class: "sx-muted", text: "To change one, ask in the chat, with its name and new value. Or run its command with the new value: with --repo in the repo folder, for this repo; without it, for every repo." }));
      var ul = el("ul", { class: "cx-rows" });
      var show = function (v) { return v === null || v === undefined ? "not set" : typeof v === "object" ? JSON.stringify(v) : String(v); };
      config.changed.forEach(function (c, i) {
        ul.appendChild(el("li", null, el("code", { class: "cx-key", text: c.key }),
          el("span", null, el("span", { class: "sx-muted", text: "Value: " }), el("strong", { text: show(c.value) })),
          el("span", null, el("span", { class: "sx-muted", text: "Default: " }), el("span", { text: show(c["default"]) })),
          cxHow(c, i, config.files)));
      });
      box.appendChild(ul);
    }
    if (!config.files.length) { box.appendChild(el("p", { class: "sx-muted cx-file", text: "No config file is in use." })); return; }
    var head = el("span", { class: "cx-head sx-muted cx-file" }, el("span", { text: "Config files read: " }));
    var paths = el("ul", { class: "cx-paths cx-file" });
    config.files.forEach(function (f, i) {
      if (i) head.appendChild(el("span", { text: ", " }));
      head.appendChild(cxFileName(f));
      paths.appendChild(el("li", { class: "cx-fname", text: f }));
    });
    box.appendChild(cxFold("cfg-files", head, [paths]));
  }
  function cxExcluded(box, list) {
    if (!list.length) { box.appendChild(el("p", { text: "Nothing was left out." })); return; }
    var groups = [], byName = {};
    list.forEach(function (x) {
      var at = x.reason.indexOf(": "), name = at < 0 ? x.reason : x.reason.slice(0, at);
      if (!byName[name]) groups.push(byName[name] = { name: name, items: [] });
      var more = at < 0 ? "" : x.reason.slice(at + 2);
      byName[name].items.push({ kind: x.kind, id: x.id, more: name === "loads only on a trigger" ? pjTriggerList(more) : more });
    });
    function waits(g) { return g.name === CX_WAITS; }
    groups.sort(function (a, b) { return waits(b) - waits(a); });
    groups.forEach(function (g) {
      var ul = el("ul", { class: "cx-ids" });
      g.items.forEach(function (x) { ul.appendChild(el("li", null, cxId(x.kind, x.id, "e-"), x.more ? el("span", { class: "sx-muted", text: x.more }) : null)); });
      var title = waits(g) ? "Waiting for your approval" : g.name.charAt(0).toUpperCase() + g.name.slice(1);
      var body = waits(g) ? [el("p", { text: "Agents do not follow these until you approve them." }), ul] : [ul];
      box.appendChild(cxFold("g-" + g.name, el("span", { class: "cx-head" }, el("span", { class: "cx-title", text: title }), el("span", { class: "sx-muted", text: fmtNum(g.items.length) })), body));
    });
  }
  function cxRender(data) {
    if (data.off === CX_GONE) {
      $("cx-body").hidden = true;
      cxProblem("The folder of this repo is gone.", (data.repo || cx.repo) + " no longer exists, so a chat cannot start there.");
      return;
    }
    cxState(null);
    $("cx-body").hidden = false;
    var empty = data.off === "empty prompt";
    var sum = data.off ? (empty ? "Type a sample message to see what it would add." : "Nothing would be added: " + data.off + "." +
        (/^AGENTS_CREW_MODE=/.test(data.off) ? " This comes from the environment variable AGENTS_CREW_MODE of the dashboard. Change it where that variable is set." : ""))
      : !data.blocks.length ? "Nothing would be added."
      // The line of the section says the tokens of a chat start.
      : plural(data.blocks.length, "block") + ", " + fmtNum(data.chars) + " characters" + (cx.moment === "session" ? "." : ", about " + fmtNum(data.tokens_estimate) + " tokens (estimate).");
    if ($("cx-sum").textContent !== sum) $("cx-sum").textContent = sum;
    cxSection("cx-blocks", [cx.moment, data.blocks], function (box) { cxBlocks(box, data.blocks); });
    $("cx-blocks").hidden = !data.blocks.length;
    cxSection("cx-config", data.config, function (box) { cxConfig(box, data.config); });
    cxSection("cx-excluded", data.excluded, function (box) { cxExcluded(box, data.excluded); });
    var warned = data.config.warnings.length, waiting = data.excluded.filter(function (x) { return x.reason === CX_WAITS; }).length;
    // A closed line says what is wrong or waits in it.
    $("cx-config-n").textContent = fmtNum(data.config.changed.length) + (warned ? ", " + plural(warned, "warning") : "");
    $("cx-excluded-n").textContent = fmtNum(data.excluded.length) + (waiting ? ", " + fmtNum(waiting) + " waiting for your approval" : "");
    $("cx-leftbox").hidden = !!data.off && !data.excluded.length;
    cxSection("cx-differs", data.differs, function (box) { data.differs.forEach(function (t) { box.appendChild(el("li", { text: t })); }); });
    $("cx-differsbox").hidden = !data.differs.length;
    $("cx-rawbox").hidden = !data.text;
    if (cx.text !== data.text) {
      cx.text = data.text;
      $("cx-raw").textContent = data.text;
      $("cx-copied").textContent = "";
    }
  }
  // navigator.clipboard needs a secure context; the old command works without one.
  function cxCopyText(text, button, out, failed, done) {
    function old() {
      var t = el("textarea", { class: "sr", readonly: "", "aria-hidden": "true", tabindex: "-1" });
      t.value = text;
      document.body.appendChild(t);
      t.select();
      var done = false;
      try { done = document.execCommand("copy"); } catch (e) { done = false; }
      t.remove();
      button.focus({ preventScroll: true });
      return done;
    }
    function say(ok) { out.textContent = ok ? done || "Copied " + fmtNum(text.length) + " characters." : failed; }
    out.textContent = "";
    if (window.isSecureContext && navigator.clipboard) navigator.clipboard.writeText(text).then(function () { say(true); }, function () { say(old()); });
    else say(old());
  }
  function cxCopy() { cxCopyText(cx.text, $("cx-copy"), $("cx-copied"), "Could not copy. Select the text below and copy it by hand."); }
  // A command with its Copy button.
  function cxCommand(command, key) {
    var out = el("span", { class: "cx-said", role: "status" });
    var copy = sxButton("Copy", "cx-copybtn", function () { cxCopyText(command, copy, out, "Could not copy. Select the command and copy it by hand."); });
    copy.setAttribute("aria-label", "Copy command: " + command);
    copy.setAttribute("data-k", "c-" + key);
    return el("span", { class: "cx-cmd" }, el("code", { text: command }), copy, out);
  }
  function cxShort(path) { return String(path).split(/[\\/]/).filter(Boolean).pop() || String(path); }
  function cxFileName(path, short) { return el("span", { class: "cx-fname", title: path, text: short || cxShort(path) }); }
  var CX_SOURCES = {
    "crew.db rules": "your saved rules", "crew.db memories": "your saved memories", "crew.db todos": "your saved todos", "crew.db notes": "your saved notes",
    "tools found on PATH and in the repo": "tools found on this computer and in the repo", "dashboard server": "from the dashboard",
    "agents/*.md": "from Agents Crew", "routing.md": "from Agents Crew", "platforms.md": "from Agents Crew",
  };
  // Where a block comes from, in plain words. The exact source is in the title and in the opened block.
  function cxSource(source) {
    var words = [];
    String(source).split(", ").forEach(function (part) {
      var w = CX_SOURCES[part] || (/^agents-crew/.test(part) ? "from Agents Crew" : /\.agents-crew\.json$/.test(part) ? "settings file of this repo"
        : /[\\/]config\.json$/.test(part) ? "your settings file" : /[\\/]/.test(part) ? cxShort(part) : part);
      if (words.indexOf(w) < 0) words.push(w);
    });
    return words.join(", ");
  }

  // Opens the section for one repo (the link of a saved chat).
  function cxOpen(repo) {
    var key = (sx.chat && sx.chat.project) || repoKey(repo);
    secSet(secs.context, true);
    showPlace("crew");
    if (key && key !== page.repo) setRepo(key); else reload();
    $("ln-context").focus();
  }
  function cxDrop() {
    cx.seq++; cx.repo = page.repo; cx.base = cx.query = cx.failed = "";
    $("cx-body").hidden = true;
    cxState(null);
    errorBox($("le-context"), "", "");
  }
  section({ name: "context", place: "crew", late: true, load: cxLoad, peek: cxPeek, drop: cxDrop });
  Array.prototype.forEach.call($("lb-context").querySelectorAll("button[data-moment]"), function (b) {
    b.addEventListener("click", function () { cx.moment = b.getAttribute("data-moment"); cxFetch(); });
  });
  $("cx-role").addEventListener("change", function (e) { cx.role = e.target.value; cxFetch(); });
  $("cx-prompt").addEventListener("input", function () { clearTimeout(cx.timer); cx.seq++; cx.timer = setTimeout(cxFetch, 400); });
  $("cx-copy").addEventListener("click", cxCopy);

  // ---- Injected context of a saved chat, from /api/backup/context. Asked after the chat is on screen. ----
  var SX_EVENTS = { SessionStart: "session start", UserPromptSubmit: "your message", SubagentStart: "subagent start", PreToolUse: "before a tool", PostToolUse: "after a tool" };
  function sxInjReset() {
    sx.inj = { seq: (sx.inj ? sx.inj.seq : 0) + 1, items: [], rows: new Map(), blocks: new Map(), note: "", state: "load", error: "", asked: false };
  }
  sxInjReset();
  function sxInjLoad() {
    var id = sx.chat.id, seq = ++sx.inj.seq, items = [];
    sx.inj.asked = true;
    function next() {
      return fetchJson("/api/backup/context?id=" + encodeURIComponent(id) + "&offset=" + items.length + "&limit=1000").then(function (j) {
        if (seq !== sx.inj.seq) return;
        items = items.concat(j.items);
        if (j.items.length && items.length < j.total) return next();
        sx.inj.items = items; sx.inj.note = j.note || ""; sx.inj.state = "done";
        sxInjApply();
      });
    }
    return next().catch(function (e) {
      if (seq !== sx.inj.seq || sx.inj.state === "done") return;
      sx.inj.state = "error"; sx.inj.error = e.message;
      sxInjApply();
    });
  }
  function sxInjSize(list) {
    var chars = list.reduce(function (n, x) { return n + x.text.length; }, 0);
    return (list.some(function (x) { return x.cut; }) ? "at least " : "") + cxTokens(chars).replace(/^about /, "about ");
  }
  function sxInjItem(x, key) {
    var det = el("details", { class: "sx-injitem" });
    var source = x.source === "unknown" ? "source not recorded" : x.source;
    det.appendChild(el("summary", null, sxIcon("chev"), el("span", { class: "sx-injsrc", text: source }),
      el("span", { class: "sx-muted", text: x.event ? SX_EVENTS[x.event] || x.event : "added by the app" }),
      el("span", { class: "sx-muted", text: cxTokens(x.text.length) })));
    var filled = false;
    function fill() {
      if (filled) return;
      filled = true;
      sxInjText(det, x.text, key + ".all");
      if (x.cut) det.appendChild(el("p", { class: "sx-cut" }, el("span", { text: "Cut here. " }), sxDownload("Download the JSONL for the full text.")));
    }
    det.addEventListener("toggle", function () { if (det.open) { sx.open[key] = true; fill(); } else delete sx.open[key]; });
    if (sx.open[key]) { det.open = true; fill(); }
    return det;
  }
  // The start of a long text and a button for the rest. No box with its own scroll.
  function sxInjText(box, text, key) {
    var lines = text.split("\n"), short = lines.length > 10 ? lines.slice(0, 10).join("\n") : text;
    if (short.length > 600) short = short.slice(0, 600);
    var pre = el("pre", { class: "sx-injtext" });
    box.appendChild(pre);
    if (short === text) { pre.textContent = text; return; }
    var more = sxButton("", "sx-plain", function () { if (sx.open[key]) delete sx.open[key]; else sx.open[key] = true; show(); });
    function show() {
      var all = !!sx.open[key];
      pre.textContent = all ? text : short + "…";
      more.textContent = all ? "Show less" : "Show all " + fmtNum(text.length) + " characters";
      more.setAttribute("aria-expanded", all ? "true" : "false");
    }
    show();
    box.appendChild(more);
  }
  // One folded line for the items of one place.
  function sxInjGroup(list, key) {
    var det = el("details", { class: "sx-inj", "data-sig": key + ":" + list.length + ":" + sxInjSize(list) });
    det.appendChild(el("summary", null, sxIcon("chev"), el("span", { text: "Injected context: " + plural(list.length, "item") + ", " + sxInjSize(list) })));
    var box = el("ul", { class: "sx-injlist" }), filled = false;
    det.appendChild(box);
    function fill() {
      if (filled) return;
      filled = true;
      list.forEach(function (x, i) { box.appendChild(el("li", null, sxInjItem(x, key + "." + i))); });
    }
    det.sxFill = fill; // a jump opens the group and needs its items at once
    det.addEventListener("toggle", function () { if (det.open) { sx.open[key] = true; fill(); } else delete sx.open[key]; });
    if (sx.open[key]) { det.open = true; fill(); }
    return det;
  }
  // Puts, updates or removes the line of one rendered block of the conversation.
  function sxInjBlock(node, bi) {
    var list = sx.inj.blocks.get(bi), old = node.querySelector(":scope > details.sx-inj");
    if (!list) { if (old) old.remove(); return; }
    var key = "j" + sx.m.blocks[bi].n;
    if (old && old.getAttribute("data-sig") === key + ":" + list.length + ":" + sxInjSize(list)) return;
    var det = sxInjGroup(list, key);
    if (old) old.replaceWith(det);
    else node.insertBefore(det, node.querySelector(":scope > :not(.sx-daysep)"));
  }
  function sxInjTag(row) {
    var b = sx.rowEl[row.i], list = sx.inj.rows.get(row.i);
    if (!b || (!list && !b.sxTag)) return; // thousands of rows: most have nothing to do
    var text = list ? fmtNum(list.length) + " injected" : "";
    if (b.sxTag && b.sxTag.textContent === text) return;
    if (b.sxTag) b.sxTag.remove();
    b.sxTag = list ? el("span", { class: "sx-muted sx-injtag", text: text }) : null;
    if (list) b.children[3].appendChild(b.sxTag);
  }
  // The section of the selected row, under its text.
  function sxInjDetail(r) {
    var box = $("sx-insp-inj"), list = r && sx.inj.rows.get(r.i);
    var sig = list ? "d" + r.n + ":" + list.length + ":" + sxInjSize(list) : "";
    if (box.getAttribute("data-sig") === sig) return;
    box.setAttribute("data-sig", sig);
    clear(box);
    if (list) box.appendChild(sxInjGroup(list, "d" + r.n));
  }
  function sxInjLine() {
    var box = $("sx-injline"), inj = sx.inj, text = "";
    if (inj.state === "load") text = "Reading injected context…";
    else if (inj.state === "error") text = "Could not read the injected context. " + inj.error;
    else text = (inj.items.length ? plural(inj.items.length, "item") + ", " + sxInjSize(inj.items) + ", recorded in this chat. " : "") + (inj.note || (inj.items.length ? "" : "No injected context recorded."));
    var cwd = sx.chat && cxAbsolute(sx.chat.cwd) ? sx.chat.cwd : "";
    var sig = [text, cwd, inj.state].join("|");
    if (box.getAttribute("data-sig") === sig) return;
    box.setAttribute("data-sig", sig);
    var at = box.contains(document.activeElement) ? document.activeElement.getAttribute("data-k") : null;
    clear(box);
    if (text) box.appendChild(el("span", { text: text }));
    if (inj.state === "error") box.appendChild(sxButton("Try again", "sx-plain", function () { sx.inj.state = "load"; sxInjLine(); sxInjLoad(); }));
    if (cwd) {
      var link = sxButton("See what this repo gets today", "sx-plain", function () { cxOpen(cwd); });
      link.setAttribute("data-k", "today");
      box.appendChild(link);
    }
    if (at) { var again = box.querySelector('[data-k="' + at + '"]'); if (again) again.focus({ preventScroll: true }); }
  }
  function sxInjAll() {
    var box = $("sx-injall"), inj = sx.inj;
    var sig = inj.items.length ? inj.items.length + ":" + sxInjSize(inj.items) : "";
    if (box.getAttribute("data-sig") === sig) return;
    box.setAttribute("data-sig", sig);
    var at = box.contains(document.activeElement) ? document.activeElement.getAttribute("data-k") : null;
    clear(box);
    if (!sig) return;
    var ol = el("ol", { class: "sx-injlist" });
    inj.items.forEach(function (x, i) {
      var item = sxInjItem(x, "all." + i), go = sxButton("Go to place", "sx-plain sx-go", function () { sxInjGo(x); });
      item.firstChild.setAttribute("data-k", "s" + i);
      go.setAttribute("aria-label", "Go to place of item " + (i + 1) + ": " + (x.source === "unknown" ? "source not recorded" : x.source));
      go.setAttribute("data-k", "g" + i);
      ol.appendChild(el("li", { class: "sx-injrow" }, item, go));
    });
    box.appendChild(ol);
    if (at) { var again = box.querySelector('[data-k="' + at + '"]'); if (again) again.focus({ preventScroll: true }); }
  }
  // Moves to the place where one item was added and opens the line there.
  function sxInjGo(x) {
    var chat = sx.chat.id;
    // The text may not have been read yet, or have grown.
    return sxPane("read").then(function () { if (sx.chat && sx.chat.id === chat && sx.pane === "read") sxInjAt(x); });
  }
  function sxInjAt(x) {
    var m = sx.m, id = sx.chat.id;
    if (!m || $("sx-body").hidden) return;
    var n = Math.max(0, Math.min(x.n, m.total - 1)), i = m.nRow[n] || 0;
    // Opens the group of that place and puts the focus on this item, still folded.
    function land(box, list) {
      var det = box && box.querySelector("details.sx-inj");
      if (!det || !sx.chat || sx.chat.id !== id) return false;
      det.open = true;
      det.sxFill();
      var item = det.querySelectorAll(".sx-injlist>li>details>summary")[list ? list.indexOf(x) : 0];
      (item || det.querySelector("summary")).focus({ preventScroll: true });
      return item || det;
    }
    if (sx.view === "log" && !sx.rowEl[i]) sxView("talk"); // the filters hide that row
    sx.n = n; // after the switch: leaving the Log takes the position from what was on screen
    if (sx.view === "log") {
      sx.inline = true; sx.logSel = null; sx.away = null;
      sxSelect(i, { keepN: true });
      sxReveal("center");
      sxInjDetail(m.rows[i]);
      requestAnimationFrame(function () { var at = land($("sx-insp-inj"), sx.inj.rows.get(i)); if (at && sxNarrow.matches) { sxHold(); sxScrollTo(at); } });
      return;
    }
    sxNowTurn(sxRowOf(sx.n).turn);
    var done = sx.mode === "mine" ? sxMode("msg", { reveal: true }) : sxGoTalk({ reveal: true });
    done.then(function () {
      var bi = sx.m.nBlock[sx.n], at = land(sxBlockEl(bi), sx.inj.blocks.get(bi));
      if (at) { sxHold(); sxScrollTo(at); }
    });
  }
  // Which row and which block of the chat each item belongs to.
  function sxInjMap() {
    var inj = sx.inj, m = sx.m;
    inj.rows = new Map(); inj.blocks = new Map();
    function add(map, key, x) { if (key === undefined) return; var list = map.get(key); if (list) list.push(x); else map.set(key, [x]); }
    if (m) inj.items.forEach(function (x) { add(inj.rows, m.nRow[x.n], x); add(inj.blocks, m.nBlock[x.n], x); });
  }
  // Places the items in the chat on screen. The text the reader is at does not move.
  function sxInjApply() {
    var m = sx.m;
    sxInjMap();
    var y = sxBarHeight() + 4, mark = null, top = 0, anchor = null;
    if (window.scrollY && !$("sx-body").hidden) {
      if (sx.view === "talk" && sx.mode !== "mine" && $("sx-blocks")) {
        // The first message or step group that starts on screen. Its content, not the box of its block:
        // a line can be added above it inside the block.
        var first = sxBelow($("sx-blocks").children, y), next = first;
        while (next && next.lastElementChild.getBoundingClientRect().top < y - 4) next = next.nextElementSibling;
        if (!next || next.lastElementChild.getBoundingClientRect().top > window.innerHeight) next = first;
        mark = next && next.lastElementChild;
        if (mark) top = mark.getBoundingClientRect().top;
        if (top > window.innerHeight) mark = null; // the reader is above the chat: nothing to hold
      } else anchor = sxAnchor();
    }
    sxInjLine();
    sxInjAll();
    sxInjOption();
    if (m) {
      if (sx.view === "talk") {
        var nodes = $("sx-blocks") ? $("sx-blocks").children : [];
        for (var i = 0; i < nodes.length; i++) sxInjBlock(nodes[i], Number(nodes[i].getAttribute("data-b")));
      } else {
        if (sx.filt.only === "context") sxLog(sx.selRow >= 0 ? m.rows[sx.selRow].n : undefined);
        else m.rows.forEach(sxInjTag);
        sxInjDetail(sx.selRow >= 0 ? m.rows[sx.selRow] : null);
      }
    }
    if (mark && mark.isConnected) {
      var moved = mark.getBoundingClientRect().top - top;
      if (Math.abs(moved) >= 1) { sxHold(); window.scrollBy(0, moved); }
    } else sxRestore(anchor);
  }
  function sxInjOption() {
    var only = $("sx-only"), option = only.options[3], n = sx.inj.items.length;
    option.textContent = "with injected context (" + fmtNum(sx.inj.rows.size) + ")";
    option.disabled = !n;
    if (sx.filt.only === "context" && n) only.value = "context";
  }

  // ---- Agents. Agent ids, descriptions and bodies are user-controlled: textContent only.
  // roles: the runs of each role in the time of Since, null when not read. order: the ids as they are on screen. rows: by id, the row and its cells with numbers.
  var ag = { items: [], roles: null, order: [], rows: {}, seq: 0, sig: "", failed: false, loaded: false, loading: false, busy: false, editing: null, opener: null, confirmEl: null, confirmOpener: null, baseline: "",
    more: false, kept: "" }; // more: also those without runs; kept: the one that was changed last
  var AG_ID = /^crew-[a-z0-9]+(?:-[a-z0-9]+)*$/;
  var AG_SRC = { user: "Custom", override: "Edited" };
  var AG_NEW_TOOLS = "Read, Grep, Glob";
  var AG_PROTECTED = "crew-builder is the only role that edits code; without it the lead cannot delegate edits. ";
  var AG_BASE_HINT = "Plugin version changed since your edit: Edit \u203A Show plugin version to compare, or Reset.";

  // The URL fragment (#c=<code>, opened by `crew server open`) holds a code that works once. It is removed
  // from the address bar and redeemed for the write token, which is kept in sessionStorage for this tab.
  // The server never puts the token in the page or in a URL.
  var agTokenValue = "", agPending = null, agWas = ""; // agPending: the redeem, while it runs
  var linkTarget = null; // what the redeemed link asked to show
  try { agTokenValue = sessionStorage.getItem("crew-token") || ""; } catch (e) { agTokenValue = ""; }

  // Takes the code out of the address bar.
  function agTakeCode() {
    var m = /(?:^#|&)c=([A-Za-z0-9_-]+)(?:&|$)/.exec(location.hash);
    if (!m) return "";
    try { history.replaceState(null, "", location.pathname + location.search); } catch (e) { /* ignore */ }
    return m[1];
  }
  // Gives up after 10 s, so that a server that does not answer cannot leave the page waiting.
  function agTimed(path, opts) {
    var abort = new AbortController(), timer = setTimeout(function () { abort.abort(); }, 10000);
    opts.signal = abort.signal;
    return fetch(path, opts).then(function (res) {
      return res.text().then(function (t) { return { ok: res.ok, status: res.status, text: t }; });
    }).finally(function () { clearTimeout(timer); });
  }
  // Whether the key this tab already holds is still accepted.
  function agKeyWorks() {
    if (!agTokenValue) return Promise.resolve(false);
    return agTimed("/api/findings", { headers: { Accept: "application/json", "X-Crew-Token": agTokenValue } })
      // Only a refusal drops the key: a timeout or a server fault says nothing about it.
      .then(function (r) { return r.status !== 403; }, function () { return true; });
  }
  function agRedeem(code) {
    clear($("link-note"));
    return agTimed("/api/open-code/redeem", { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify({ code: code }) })
      .then(function (r) {
        if (!r.ok) throw r;
        var j = JSON.parse(r.text);
        if (!j || typeof j.token !== "string" || !j.token) throw new Error("no token");
        agTokenValue = j.token;
        if (j.open && typeof j.open === "object") linkTarget = j.open;
        try { sessionStorage.setItem("crew-token", agTokenValue); } catch (e) { /* storage blocked: token lasts until reload */ }
      })
      .catch(function (e) {
        var used = !!e && e.status === 403;
        return agKeyWorks().then(function (works) {
          if (works) return;
          agTokenValue = "";
          var why = used ? "This link was already used or has expired." : "This link could not be checked.";
          var text = (used ? "If you did not open it yourself, use Open in the crew panel (SYSTEM section) only after running `crew server restart`. " : "") +
            "Findings stay hidden and the rest of the dashboard is read-only. To get a new link, use Open in the crew panel (SYSTEM section), or `crew server open`.";
          $("link-note").appendChild(el("div", { class: "banner note" }, el("strong", { text: why + " " }), pjRich(el("span"), text)));
        });
      });
  }
  function agUseCode(code) {
    if (!code) return;
    if (!agPending) agWas = $("updated").textContent;
    var run = (agPending || Promise.resolve()).then(function () {
      $("updated").textContent = "Checking the link\u2026";
      return agRedeem(code);
    }).then(function () {
      if (agPending !== run) return;
      agPending = null;
      agKeyChanged();
    });
    agPending = run;
  }
  // The sections show what the key allows: drop what was drawn without it, and load again.
  function agKeyChanged() {
    $("updated").textContent = agWas;
    find.rejected = false; find.error = null; find.sig = ""; idea.sig = ""; pj.sig = "";
    assets.rejected = false; assets.error = null;
    // The stored repo can be one that only findings name: looked up again, now with the key.
    if (page.stored && !page.chosen && page.repo !== page.stored) page.picked = false;
    clear($("a-status"));
    var open = linkTarget;
    linkTarget = null;
    roNote();
    if (open) asOpenLink(open); else refresh();
  }
  agUseCode(agTakeCode());
  function agToken() { return agTokenValue; }
  function agLock(control) { control.disabled = !agToken(); return control; }
  var AG_GET_KEY = "use Open in the crew panel (SYSTEM section), or run `crew server open`.";
  function agReadOnly(action) { return "This page is read-only. To " + action + ", " + AG_GET_KEY; }
  // Resolves parsed JSON; rejects with an Error that carries .status and .code from the server.
  function agApi(method, path, body) {
    var opts = { method: method, headers: { Accept: "application/json" } };
    // Findings and assets need the token to be read too.
    if (method !== "GET" || path.indexOf("/api/findings") === 0 || path.indexOf("/api/assets") === 0) opts.headers["X-Crew-Token"] = agToken();
    if (method !== "GET") {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body || {});
    }
    return fetch(path, opts).then(function (res) {
      return res.text().then(function (t) {
        var j = null;
        try { j = t ? JSON.parse(t) : null; } catch (e) { j = null; }
        if (res.ok) return j;
        var keyless = !opts.headers["X-Crew-Token"];
        var err = new Error(res.status === 403 ? (keyless ? agReadOnly("change anything here") : "The dashboard token was rejected. Copy your text first, then " + AG_GET_KEY)
          : (j && j.error) || ("Request failed (" + res.status + ")"));
        err.status = res.status;
        err.keyless = keyless; err.code = j && j.code;
        throw err;
      });
    });
  }

  // Live regions stay in the accessibility tree when empty (CSS collapses them with :empty).
  function agNotice(text) {
    var box = $("a-status"); clear(box);
    if (!text) return;
    box.appendChild(el("div", { text: text }));
    box.appendChild(el("div", { text: "Takes effect in the next chat." }));
  }
  function agWarn(sync) {
    var box = $("a-warn"); clear(box);
    if (sync && sync.error) box.appendChild(el("p", { text: "The Claude Code copy was not updated: " + sync.error }));
    (sync && Array.isArray(sync.conflicts) ? sync.conflicts : []).forEach(function (c) {
      var id = typeof c === "string" ? c : (c && (c.id || c.name)) || "agent";
      id = String(id).replace(/\.md$/, "").replace(/^.*[\\/]/, "");
      box.appendChild(el("p", { text: "The Claude Code copy was not updated: that file was changed outside the crew. File: ~/.claude/agents/" + id + ".md. Delete or rename it so the crew can sync it." }));
    });
  }
  function agSaved(text, r) {
    agNotice(text);
    agWarn(r && r.sync);
  }
  // Error text plus an optional Retry button, inside a live region that is always present.
  function agMsgBox(box, text, retry) {
    clear(box);
    if (!text) return;
    box.appendChild(pjRich(el("span"), text));
    if (retry) {
      var b = el("button", { type: "button", class: "a-retry", text: "Retry" });
      b.addEventListener("click", retry);
      box.appendChild(b);
    }
  }
  function agError(text, retry) { agMsgBox($("a-error"), text, retry); }
  function agFormErr(text, retry) { agMsgBox($("a-form-err"), text, retry); }

  function agRowButtons() { return $("a-body").querySelectorAll("button[data-agent]"); }
  function agRowEl(id) { return ag.rows["/" + id] ? ag.rows["/" + id].tr : null; }
  // Row buttons: all locked while a change runs; the row being edited stays locked while the form is open.
  function agRowState() {
    var bs = agRowButtons();
    for (var i = 0; i < bs.length; i++) bs[i].disabled = ag.busy || !agToken() || (ag.editing !== null && ag.editing !== "" && bs[i].getAttribute("data-agent") === ag.editing);
    $("a-table").setAttribute("aria-busy", ag.busy || ag.loading ? "true" : "false");
    $("a-new").disabled = ag.busy || !agToken();
  }
  function agBusy(on) { ag.busy = on; agRowState(); }

  // quiet: a refresh, which redraws only when the list changed. auto: by the timer, or for the count of the closed line.
  function agLoad(quiet, auto) {
    var seq = ++ag.seq, bad = null;
    ag.loading = !quiet;
    if (!ag.loaded) { $("a-state").textContent = "Loading agents\u2026"; $("a-state").hidden = false; $("a-list").hidden = true; }
    agRowState();
    // Without the runs the agents can still be changed.
    return Promise.all([agApi("GET", "/api/agents"), get("/api/roles").catch(function (e) { bad = e; return null; })]).then(function (r) {
      if (seq !== ag.seq) return;
      var list = Array.isArray(r[0]) ? r[0] : [], roles = r[1], off = list.filter(function (a) { return a.disabled; }).length;
      var used = roles ? list.filter(function (a) { return roles.some(function (x) { return x.role === a.id; }); }).length : 0;
      secCount("agents", fmtNum(list.length) + (off ? ", " + off + " disabled" : "") + (used ? ", " + used + " used" : ""));
      errorBox($("le-agents"), "Could not load the runs of the agents.", bad ? bad.message || "Unknown error" : "", secAgain("agents"));
      stamp();
      // A form or a question opened while the timer's answer was on its way.
      if (auto && agAsks()) return;
      ag.roles = roles;
      if (!auto) ag.order = [];
      // A question in the table stays: only the numbers change under it, and the rest with the next answer.
      if (agAsksRow()) return agNumbers();
      ag.items = list;
      var rows = agRows(), sig = JSON.stringify([list, rows.map(function (x) { return x.id; })]);
      if (quiet && !ag.failed && sig === ag.sig) return agNumbers();
      var act = document.activeElement, at = quiet && act && act.getAttribute && $("a-body").contains(act) ? [act.getAttribute("data-agent"), act.getAttribute("data-act")] : null;
      ag.loaded = true; ag.sig = sig;
      if (!quiet || ag.failed) agError("");
      ag.failed = false;
      agRender(rows);
      if (at) Array.prototype.forEach.call(agRowButtons(), function (b) { if (b.getAttribute("data-agent") === at[0] && b.getAttribute("data-act") === at[1]) b.focus({ preventScroll: true }); });
    }).catch(function (e) {
      if (seq !== ag.seq) return;
      if (!ag.loaded) $("a-state").hidden = true;
      secBad("agents");
      // A message already on screen is not announced again by each tick of the timer.
      if (auto && ag.failed) return;
      ag.failed = true;
      agError("Could not load agents. " + (e && e.message ? e.message : ""), function () { agLoad(); });
    }).then(function () { if (seq === ag.seq) { ag.loading = false; agRowState(); } });
  }
  // The agents, then the roles of the log that are not in their list. Most runs first; the timer leaves the order as it is,
  // so that no row moves away under the pointer.
  function agRows() {
    var rows = ag.items.map(function (a) { return { id: a.id, agent: a }; });
    (ag.roles || []).forEach(function (r) { if (!pjById(ag.items, r.role)) rows.push({ id: r.role || "(none)", agent: null }); });
    function runs(x) { var use = agRole(x.id); return use ? use.total : 0; }
    function at(x) { var i = ag.order.indexOf(x.id); return i < 0 ? ag.order.length : i; }
    rows.sort(function (a, b) { return !a.agent - !b.agent || at(a) - at(b) || runs(b) - runs(a) || a.id.localeCompare(b.id); });
    ag.order = rows.map(function (x) { return x.id; });
    return rows;
  }
  function agRole(id) { return (ag.roles || []).filter(function (r) { return (r.role || "(none)") === id; })[0] || null; }
  // Writes the numbers in the rows that are there. Empty: not read. A dash: no run.
  function agNumbers() {
    Object.keys(ag.rows).forEach(function (k) {
      var row = ag.rows[k], r = agRole(k.slice(1));
      var said = r ? [fmtNum(r.total), fmtNum(r.blocked), fmtTokens(r.tokens), fmtUsd(r.cost_usd), fmtDur(r.avg_ms)] : null;
      row.cells.forEach(function (c, i) { var text = said ? said[i] : ag.roles ? "–" : ""; if (c.textContent !== text) c.textContent = text; });
      row.tr.className = [row.cls, r ? "" : "a-idle"].filter(Boolean).join(" ");
    });
    agFold();
  }
  // While some agents have runs, those of the plugin without any wait behind a button. One in use stays.
  function agFold() {
    // Runs that were not read are not none: all are shown.
    var some = !!ag.roles && ag.items.some(function (a) { return agRole(a.id); }), act = document.activeElement, idle = 0, b = $("a-more");
    ag.items.forEach(function (a) {
      var row = ag.rows["/" + a.id];
      if (!row) return;
      var used = !some || a.source !== "plugin" || a.disabled || a.invalid || agRole(a.id) || a.id === ag.kept || a.id === ag.editing || row.tr.contains(act) || (ag.confirmEl && row.tr.contains(ag.confirmOpener));
      if (!used) idle++;
      row.tr.hidden = !used && !ag.more;
    });
    if (!idle && act === b) $("ln-agents").focus();
    b.hidden = !idle;
    b.textContent = ag.more ? "Hide those without runs" : "Show " + idle + " more without runs";
  }
  // Another repo or time: the agents stay, with a form or a question in use, and their numbers go.
  function agDrop() {
    ag.seq++; ag.loading = false; ag.roles = null; ag.order = []; ag.sig = "";
    Object.keys(ag.rows).forEach(function (k) { if (ag.rows[k].tr.getAttribute("data-log")) { ag.rows[k].tr.remove(); delete ag.rows[k]; } });
    agNumbers();
    errorBox($("le-agents"), "", "");
  }

  function agBadge(text, cls, title) {
    var b = el("span", { class: "badge " + cls, text: text });
    if (title) b.title = title;
    return b;
  }
  function agBtn(label, id, act) {
    return el("button", { type: "button", text: label, "data-agent": id, "data-act": act, "aria-label": label + " " + id });
  }

  function agRender(rows) {
    var body = $("a-body");
    if (agAsksRow()) agCloseConfirm(false);
    clear(body);
    ag.rows = {};
    $("a-state").textContent = "No agents found.";
    $("a-state").hidden = !!rows.length; $("a-list").hidden = !rows.length;
    rows.forEach(function (x) {
      var a = x.agent, name = el("th", { scope: "row", class: "t-all" }, el("span", { class: "mono a-id", text: x.id })), act = el("td", { class: "t-all" });
      var cls = !a || a.disabled ? "a-off" : "", tr = el("tr", a ? { "data-agent": a.id } : { "data-log": "1" }, name);
      var cells = ["Runs", "Blocked", "Tokens", "Cost", "Avg"].map(function () { var c = cell("", "num"); tr.appendChild(c); return c; });
      if (a) {
        name.appendChild(agBadges(a));
        name.appendChild(el("span", { class: "a-desc-text", text: a.description || "", title: a.description || "" }));
        if (a.baseChanged) name.appendChild(el("span", { class: "sub a-hint", text: AG_BASE_HINT }));
        act.appendChild(agActions(a));
      } else name.appendChild(el("span", { class: "a-desc-text", text: "Not in the list of agents." }));
      tr.appendChild(act);
      ag.rows["/" + x.id] = { tr: tr, cells: cells, cls: cls };
      body.appendChild(tr);
    });
    tableFit($("a-table"));
    agNumbers();
    agRowState();
  }
  function agActions(a) {
    var act = el("div", { class: "a-actions" });
    var edit = agBtn("Edit", a.id, "edit");
    edit.addEventListener("click", function () { agOpen(a.id, edit); });
    act.appendChild(edit);
    var tog = agBtn(a.disabled ? "Enable" : "Disable", a.id, "toggle");
    tog.addEventListener("click", function () { agToggle(a, tog); });
    act.appendChild(tog);
    if (a.source === "override") {
      var rs = agBtn("Reset", a.id, "reset");
      rs.title = "Reset to plugin version";
      rs.addEventListener("click", function () { agReset(a, rs); });
      act.appendChild(rs);
    } else if (a.source === "user") {
      var rm = agBtn("Delete", a.id, "delete");
      rm.addEventListener("click", function () { agDelete(a, rm); });
      act.appendChild(rm);
    }
    return act;
  }
  // What is not usual about an agent. One of the plugin, unchanged and enabled, has none.
  function agBadges(a) {
    var st = el("span", { class: "a-badges" });
    if (a.source !== "plugin") st.appendChild(agBadge(AG_SRC[a.source] || String(a.source), a.source === "override" ? "stale" : "other"));
    if (a.disabled) st.appendChild(agBadge("Disabled", "off"));
    if (a.baseChanged) st.appendChild(agBadge("Plugin updated", "running", "The plugin version changed since you edited this agent."));
    if (a.invalid) {
      st.appendChild(agBadge("Invalid", "blocked"));
      st.appendChild(el("span", { class: "reason", text: String(a.invalid) }));
    }
    return st;
  }

  // Focus the row's first usable button after a change; fall back to the status box if the row is gone.
  function agRefocus(id) {
    var bs = agRowButtons();
    for (var i = 0; i < bs.length; i++) if (bs[i].getAttribute("data-agent") === id && !bs[i].disabled) { bs[i].focus(); return; }
    $("a-status").focus();
  }

  // Inline confirm (no blocking window.confirm). o: { opener, anchor (row), text, label, danger, onOk }.
  // Without an anchor it renders in the editor's slot. Cancel comes first in DOM order and gets focus.
  function agConfirm(o) {
    agCloseConfirm(false);
    var box = el("div", { class: "a-confirm", role: "alertdialog", "aria-label": "Confirm", "aria-describedby": "a-confirm-text" });
    var ok = el("button", { type: "button", class: o.danger ? "danger" : "primary", text: o.label });
    var no = el("button", { type: "button", text: "Cancel" });
    box.appendChild(el("p", { id: "a-confirm-text", text: o.text }));
    box.appendChild(el("div", { class: "a-row" }, no, ok));
    ok.addEventListener("click", function () { agCloseConfirm(false); o.onOk(); });
    no.addEventListener("click", function () { agCloseConfirm(true); });
    var node = box;
    if (o.anchor && o.anchor.parentNode) {
      node = el("tr", { class: "a-confirm-row", role: "row" }, el("td", { colspan: "7", role: "cell", class: "t-all" }, box));
      o.anchor.parentNode.insertBefore(node, o.anchor.nextSibling);
    } else $("a-form-confirm").appendChild(box);
    ag.confirmEl = node; ag.confirmOpener = o.opener || null;
    no.focus();
    if (node.scrollIntoView) node.scrollIntoView({ block: "nearest" });
  }
  function agCloseConfirm(restore) {
    if (!ag.confirmEl) return;
    var n = ag.confirmEl, o = ag.confirmOpener;
    ag.confirmEl = null; ag.confirmOpener = null;
    if (n.parentNode) n.parentNode.removeChild(n);
    if (restore) { if (o && o.isConnected && !o.disabled) o.focus(); else if (ag.editing !== null) $("a-form-title").focus(); else $("a-status").focus(); }
  }

  // Runs a change, then reloads. PROTECTED errors offer a forced retry labelled by forceLabel (if given).
  function agMutate(a, opener, run, okText, forceLabel, force) {
    if (ag.busy) return;
    ag.kept = a.id;
    agError(""); agNotice(""); agWarn(null);
    agBusy(true);
    run(!!force).then(function (r) {
      agSaved(okText, r);
      return agLoad();
    }).catch(function (e) {
      if (e.code === "PROTECTED" && !force && forceLabel) {
        agConfirm({ opener: opener, anchor: agRowEl(a.id), text: AG_PROTECTED + e.message, label: forceLabel, danger: true, onOk: function () {
          agMutate(a, opener, run, okText, forceLabel, true);
        } });
        return;
      }
      agError(e.message);
    }).then(function () {
      agBusy(false);
      if (!ag.confirmEl) agRefocus(a.id);
    });
  }
  function agToggle(a, btn) {
    var path = "/api/agents/" + encodeURIComponent(a.id);
    if (a.disabled) return agMutate(a, btn, function () { return agApi("POST", path + "/enable", {}); }, a.id + " enabled.");
    agMutate(a, btn, function (force) { return agApi("POST", path + "/disable", force ? { force: true } : {}); }, a.id + " disabled.", "Disable anyway");
  }
  function agReset(a, btn) {
    agConfirm({ opener: btn, anchor: agRowEl(a.id), text: "Reset " + a.id + " to the plugin version? Your edits are discarded.", label: "Reset", danger: true, onOk: function () {
      agMutate(a, btn, function () { return agApi("POST", "/api/agents/" + encodeURIComponent(a.id) + "/reset", {}); }, a.id + " reset to the plugin version.");
    } });
  }
  function agDelete(a, btn) {
    agConfirm({ opener: btn, anchor: agRowEl(a.id), text: "Delete " + a.id + " permanently? This cannot be undone.", label: "Delete", danger: true, onOk: function () {
      agMutate(a, btn, function (force) {
        return agApi("DELETE", "/api/agents/" + encodeURIComponent(a.id) + (force ? "?force=1" : ""), {});
      }, a.id + " deleted.", "Delete anyway");
    } });
  }

  // ---- Editor
  function agFieldErr(name, text) {
    var e = $("a-" + name + "-err"), f = $("a-" + name);
    e.textContent = text || "";
    if (text) f.setAttribute("aria-invalid", "true"); else f.removeAttribute("aria-invalid");
  }
  function agCount() {
    var n = $("a-desc-in").value.length;
    $("a-count").textContent = n + " / 1024";
  }
  // Snapshot of the editable fields; the form is dirty when it differs from the snapshot taken at load.
  function agSnap() { return JSON.stringify([$("a-id").value, $("a-desc-in").value, $("a-tools").value, $("a-body-in").value]); }
  function agDirty() { return ag.editing !== null && agSnap() !== ag.baseline; }
  function agFieldsReadOnly(on) { ["a-desc-in", "a-tools", "a-body-in"].forEach(function (i) { $(i).readOnly = on; }); }
  // Runs proceed(), after an inline "Discard unsaved changes?" confirm when the editor has edits.
  function agGuard(opener, proceed) {
    if (agDirty() && !ag.busy) {
      agConfirm({ opener: opener, text: "Discard unsaved changes?", label: "Discard", danger: true, onOk: proceed });
      return;
    }
    proceed();
  }
  function agOpen(id, opener) { agGuard(opener, function () { agDoOpen(id, opener); }); }
  function agDoOpen(id, opener) {
    agCloseConfirm(false); agError(""); agNotice(""); agWarn(null);
    ag.opener = opener || $("a-new");
    ["id", "desc-in", "tools", "body-in"].forEach(function (n) { agFieldErr(n, ""); });
    agFormErr("");
    var adding = id === null;
    ag.editing = adding ? "" : id;
    $("a-form").hidden = false;
    $("a-form-title").textContent = adding ? "New agent" : "Edit " + id;
    $("a-id").readOnly = !adding;
    $("a-id").value = adding ? "crew-" : id;
    $("a-desc-in").value = ""; $("a-tools").value = adding ? AG_NEW_TOOLS : ""; $("a-body-in").value = "";
    agFieldsReadOnly(false);
    $("a-plugin-wrap").hidden = true; $("a-plugin-toggle").setAttribute("aria-expanded", "false"); $("a-plugin-toggle").textContent = "Show plugin version"; $("a-plugin-body").hidden = true;
    $("a-base-hint").hidden = true;
    agCount();
    ag.baseline = agSnap();
    agRowState();
    $("a-form-title").focus();
    $("a-form").scrollIntoView({ block: "nearest" });
    if (adding) { $("a-save").disabled = false; return; }
    agLoadForm(id);
  }
  // Loads one agent into the editor; fields stay read-only until it arrives.
  function agLoadForm(id) {
    agFormErr("");
    agFieldsReadOnly(true);
    $("a-save").disabled = true;
    $("a-form-status").textContent = "Loading\u2026";
    agApi("GET", "/api/agents/" + encodeURIComponent(id)).then(function (a) {
      if (ag.editing !== id) return;
      $("a-desc-in").value = a.description || "";
      $("a-tools").value = (a.tools || []).join(", ");
      $("a-body-in").value = a.body || "";
      if (a.source === "override" && typeof a.pluginBody === "string") {
        $("a-plugin-wrap").hidden = false; $("a-plugin-body").value = a.pluginBody;
      }
      var row = null;
      ag.items.forEach(function (x) { if (x.id === id) row = x; });
      var changed = a.baseChanged !== undefined ? a.baseChanged : row && row.baseChanged;
      $("a-base-hint").textContent = AG_BASE_HINT;
      $("a-base-hint").hidden = !(changed && a.source === "override");
      agFieldsReadOnly(false);
      agCount(); ag.baseline = agSnap();
      $("a-form-status").textContent = ""; $("a-save").disabled = false;
    }).catch(function (e) {
      if (ag.editing !== id) return;
      $("a-form-status").textContent = "";
      agFormErr("Could not load this agent. " + e.message, function () { agLoadForm(id); });
    });
  }
  function agClose(restore) {
    if (ag.editing === null) return;
    ag.editing = null; $("a-form").hidden = true;
    agCloseConfirm(false); agFormErr("");
    agRowState();
    var o = ag.opener; ag.opener = null;
    if (restore !== false) (o && o.isConnected && !o.disabled ? o : $("a-new")).focus();
  }
  function agRequestClose(opener) {
    if (ag.editing === null || ag.busy) return;
    agGuard(opener, function () { agClose(true); });
  }
  function agSave(ev) {
    ev.preventDefault();
    if (ag.busy || ag.editing === null || $("a-save").disabled) return;
    var adding = ag.editing === "", id = $("a-id").value.trim(), desc = $("a-desc-in").value;
    var bad = false;
    agFieldErr("id", ""); agFieldErr("desc-in", ""); agFieldErr("body-in", ""); agFormErr("");
    var first = null;
    function fail(field, input, text) { agFieldErr(field, text); if (!first) first = input; bad = true; }
    if (adding && (!AG_ID.test(id) || id.length > 64)) fail("id", $("a-id"), "Use crew- followed by lowercase letters, digits and hyphens, up to 64 characters.");
    if (!desc.trim()) fail("desc-in", $("a-desc-in"), "Description is required.");
    else if (/[\r\n]/.test(desc)) fail("desc-in", $("a-desc-in"), "Description must be a single line.");
    if (bad) { first.focus(); return; }
    var payload = { description: desc.trim(), tools: $("a-tools").value.split(",").map(function (s) { return s.trim(); }).filter(Boolean), body: $("a-body-in").value };
    if (adding) payload.id = id;
    var keep = adding ? id : ag.editing, ok = false, focusSave = false;
    var btn = $("a-save"); btn.disabled = true; $("a-form-status").textContent = "Saving\u2026";
    agBusy(true);
    var req = adding ? agApi("POST", "/api/agents", payload) : agApi("PUT", "/api/agents/" + encodeURIComponent(ag.editing), payload);
    req.then(function (r) {
      ok = true;
      $("a-form-status").textContent = "";
      agClose(false); agSaved(keep + " saved.", r); agError("");
      return agLoad();
    }).catch(function (e) {
      if (e.code === "BAD_ID" || e.code === "EXISTS") { agFieldErr("id", e.message); $("a-id").focus(); }
      else { agFormErr(e.message); focusSave = true; }
    }).then(function () {
      $("a-form-status").textContent = "";
      agBusy(false);
      if (ok) agRefocus(keep);
      else { btn.disabled = false; if (focusSave) btn.focus(); }
    });
  }

  $("a-new").addEventListener("click", function () {
    if (!secs.agents.open) { secSet(secs.agents, true); secShow(secs.agents); }
    agOpen(null, $("a-new"));
  });
  $("a-form").addEventListener("submit", agSave);
  $("a-cancel").addEventListener("click", function () { agRequestClose($("a-cancel")); });
  // Esc closes an open confirm first; otherwise it asks before closing a dirty editor (also inside the body textarea).
  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape" || state.tab !== "crew" || !secs.agents.open) return;
    // Another section can be in use while the form is open.
    var act = document.activeElement;
    if (act && act !== document.body && act !== $("a-new") && !$("lb-agents").contains(act)) return;
    if (ag.confirmEl) { e.preventDefault(); agCloseConfirm(true); return; }
    if (ag.editing !== null && !$("a-form").hidden) { e.preventDefault(); agRequestClose(document.activeElement); }
  });
  $("a-desc-in").addEventListener("input", agCount);
  $("a-plugin-toggle").addEventListener("click", function () {
    var open = $("a-plugin-toggle").getAttribute("aria-expanded") !== "true";
    $("a-plugin-toggle").setAttribute("aria-expanded", open ? "true" : "false");
    $("a-plugin-toggle").textContent = open ? "Hide plugin version" : "Show plugin version";
    $("a-plugin-body").hidden = !open;
  });

  $("a-more").addEventListener("click", function () {
    var was = Array.prototype.filter.call(agRowButtons(), function (b) { return agRowEl(b.getAttribute("data-agent")).hidden; });
    ag.more = !ag.more;
    agFold();
    if (ag.more && was[0] && !was[0].disabled) was[0].focus();
  });

  function agAsksRow() { return !!ag.confirmEl && $("a-body").contains(ag.confirmEl); }
  function agAsks() { return ag.editing !== null || !!ag.confirmEl || ag.busy; }
  section({ name: "agents", place: "crew", load: function (auto) { return agLoad(true, auto); }, peek: function () { return agLoad(true, true); }, drop: agDrop, busy: agAsks });

  // ---- Project: rules, todos and memories. All of it is user text: textContent only.
  var PJ_STATUS = { open: "Open", doing: "In progress", blocked: "Blocked", done: "Done" };
  var PJ_KIND = { preference: "Preference", complaint: "Complaint", convention: "Convention", gotcha: "Gotcha" };
  // A memory with several triggers is listed once, under the first of these that it has.
  // Who gets a memory and when it loads. The stored trigger types do not change. The rows of the last three say their file, topic or agent.
  var PJ_WHEN = { always: "when a session opens and when a subagent starts", session: "when a session opens; subagents never get it" };
  var PJ_GROUPS = [["always", "Orchestrator + agents", PJ_WHEN.always], ["session", "Orchestrator", PJ_WHEN.session],
    ["path", "On file", ""], ["topic", "On topic", ""], ["role", "Agent", ""]];
  var RL_CAP = 15, RL_STATUS = { pending: ["Waiting for approval", "running"], active: ["Active", "done"], off: ["Off", "off"] };
  // Shown for the server's code LIMIT. Its own text is not used: it names the folder of the repo.
  var RL_FULL = RL_CAP + " of " + RL_CAP + " active. Turn one off or delete one first.";
  var PJ_DAY = 86400000, PJ_IDLE_DAYS = 60, PJ_NEW_DAYS = 14;
  // pending: writes in flight, by "T<id>" / "M<id>". epoch: bumped when a write starts and ends.
  var pj = { data: null, repo: "", unused: false, open: null, goto: null, elsewhere: null, doneTotal: 0,
    seq: 0, epoch: 0, pending: {}, sig: "", toast: null, error: null, sayTimer: null, acted: 0,
    // failed: why the last write of an item failed, by its key; said next to it. hold: the item with the focus.
    failed: {}, hold: "",
    // all: lists of Needs you that show every row. need, lines: the "o-" keys of the rows, in the order on screen.
    all: {}, need: { rules: [], memories: [], findings: [], todos: [] }, lines: { rules: [], memories: [], done: [] },
    // Rules. edit: the open edit form; confirm: the rule asked to be deleted; agents: rows of /api/agents.
    edit: null, confirm: null, adding: false, agents: null, agentsFailed: false };
  var NEEDS_MAX = 5, NEEDS = { rules: ["rule", "rules"], memories: ["memory", "memories"], findings: ["finding", "findings"], todos: ["todo", "todos"] };
  // What is redrawn, and can hold a control with a data-k.
  var PJ_BOXES = ["n-edit", "n-rules", "n-memories", "n-findings", "n-todos", "r-list", "p-rules", "note-list", "done-list"];

  function pjTime(v) { var t = Date.parse(v || ""); return isFinite(t) ? t : null; }
  // A plain date is stored as midnight UTC and keeps its day; a real time is shown in local time.
  function pjDay(v) {
    var t = pjTime(v);
    if (t === null) return "";
    var o = { day: "numeric", month: "short" };
    if (t % PJ_DAY === 0) o.timeZone = "UTC";
    if (Math.abs(t - Date.now()) > 180 * PJ_DAY) o.year = "numeric";
    return new Date(t).toLocaleDateString([], o);
  }
  // Same rule as the server: a date without a time is late from the next day.
  function pjLate(t) {
    var due = pjTime(t.due);
    if (due === null || t.status === "done") return false;
    return Date.now() >= (due % PJ_DAY === 0 ? due + PJ_DAY : due);
  }
  // Never used, or last used more than 60 days ago. A memory under 14 days old has had no chance yet.
  function pjIdle(m) {
    var now = Date.now(), created = pjTime(m.created), last = pjTime(m.last_used);
    if (created !== null && now - created < PJ_NEW_DAYS * PJ_DAY) return false;
    return last === null || now - last > PJ_IDLE_DAYS * PJ_DAY;
  }
  function pjPlain(s) { return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, ""); }
  function pjMatch(text) { return !page.q || pjPlain(text).indexOf(pjPlain(page.q)) !== -1; }
  function pjTrigger(t) {
    if (t.type === "session") return "Orchestrator";
    if (t.type === "always") return "Orchestrator + agents";
    return ({ path: "On file", topic: "On topic", role: "Agent" }[t.type] || t.type) + ": " + t.value;
  }
  // "always, role:crew-ui" as the preview API writes triggers.
  function pjTriggerList(s) {
    return String(s).split(", ").map(function (part) {
      var at = part.indexOf(":");
      return pjTrigger(at < 0 ? { type: part } : { type: part.slice(0, at), value: part.slice(at + 1) });
    }).join(", ");
  }
  function pjAudience(a) { return a === "lead" ? "Orchestrator" : a === "all" ? "Orchestrator + agents" : "Agent: " + a; }
  function pjKeywords(v) { return (Array.isArray(v) ? v : String(v || "").split(",")).filter(Boolean).join(", "); }
  function pjWhere(x) { return x.scope === "global" ? "All repos" : repoLabel(x.repo); }
  function pjById(list, id) { for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i]; return null; }

  // Text with `commands`: the parts between backticks become <code>.
  function pjRich(node, text) {
    clear(node);
    String(text).split("`").forEach(function (part, i) {
      if (part) node.appendChild(i % 2 ? el("code", { text: part }) : document.createTextNode(part));
    });
    return node;
  }
  function pjSay(text, urgent) {
    var box = $(urgent ? "p-alert" : "p-live");
    box.textContent = "";
    setTimeout(function () { box.textContent = text.replace(/`/g, ""); }, 30);
  }

  // Todos and memories as they should look now, with the writes still in flight applied.
  function pjTodoRows() {
    return pj.data.todos.map(function (t) {
      var p = pj.pending["T" + t.id];
      if (!p) return t;
      var c = {};
      for (var k in t) c[k] = t[k];
      c.status = p.status;
      c.done_at = p.status === "done" ? new Date().toISOString() : null;
      c.overdue = pjLate(c);
      return c;
    });
  }
  function pjMemoryRows() {
    var rows = pj.data.memories.filter(function (m) { var p = pj.pending["M" + m.id]; return !(p && p.retired); });
    return rows.concat(pj.data.pending.filter(function (m) { var p = pj.pending["M" + m.id]; return p && p.approving; }));
  }
  // Proposed rules the user has not decided on. Agents do not follow these.
  function pjWaitingRows() {
    return pj.data.pending.filter(function (m) { var p = pj.pending["M" + m.id]; return !(p && (p.retired || p.approving)); });
  }
  // Overdue first, then what is in progress, then by priority.
  function pjTodoOrder(a, b) {
    var rank = function (t) { return t.overdue ? 0 : t.status === "doing" ? 1 : 2; }, x = pjTime(a.due), y = pjTime(b.due);
    return rank(a) - rank(b) || b.priority - a.priority || (x === y ? 0 : x === null ? 1 : y === null ? -1 : x - y) || b.id - a.id;
  }

  // ---- Project: focus ----
  function pjFind(key) {
    for (var b = 0; b < PJ_BOXES.length; b++) {
      var list = $(PJ_BOXES[b]).querySelectorAll("[data-k]");
      for (var i = 0; i < list.length; i++) if (list[i].getAttribute("data-k") === key) return list[i];
    }
    return null;
  }
  // The item, such as "T5", whose row holds this node.
  function pjItemOf(node) {
    while (node && !(node.getAttribute && node.getAttribute("data-item"))) node = node.parentNode;
    return node ? node.getAttribute("data-item") : "";
  }
  // Where the focus goes when the row that had it is gone: the line it was in, else Needs you.
  function pjHome(node) {
    var name = { "r-list": "rules", "p-rules": "memories", "note-list": "notes", "done-list": "done" };
    var box = Object.keys(name).filter(function (id) { return node && $(id).contains(node); })[0];
    return box ? "ln-" + name[box] : "needs-h";
  }
  // Focuses the control with this key; when it is not on screen, `home`.
  function pjFocus(key, home) {
    var n = pjFind(key);
    // The next row takes the place of the one that left: the page does not scroll.
    if (n && n.getClientRects().length) { n.focus(/^o-/.test(key) ? { preventScroll: true } : undefined); return; }
    var back = $(home || "needs-h");
    (back.getClientRects().length ? back : $("needs-h")).focus();
  }
  // The text of the row to focus when this one leaves its list: the next one, else the previous.
  // Never one of its buttons, so that a second Enter cannot decide something nobody read.
  function pjNeighbor(key) {
    var lists = [pj.need.rules.concat(pj.need.memories, pj.need.findings, pj.need.todos), pj.lines.rules, pj.lines.memories, pj.lines.done];
    return lists.map(function (keys) { return rlNext(keys, key); }).filter(Boolean)[0] || "gone";
  }
  // The rows that wait for approval, by their item, as they are on screen.
  function pjAsks() {
    var out = {};
    if (pj.data) [["R", pj.data.rules.filter(function (r) { return r.status === "pending"; })], ["M", pj.data.pending]].forEach(function (g) {
      g[1].forEach(function (x) { out[g[0] + x.id] = JSON.stringify(x); });
    });
    return out;
  }
  // A refresh changed, added, removed or moved rows to approve: a press meant for what was there must not decide.
  // was: pjAsks() before it. Returns where the focus goes when it is on Approve and that text is another one now, else null.
  function pjMoved(was) {
    var now = pjAsks(), act = document.activeElement, on = /^(uap|ap)-(\d+)$/.exec((act && act.getAttribute("data-k")) || "");
    if (JSON.stringify(was) === JSON.stringify(now)) return null;
    pj.acted = Date.now();
    var key = on && (on[1] === "uap" ? "R" : "M") + on[2];
    return key && was[key] !== now[key] ? "o-" + key : null;
  }
  // Rows move up when one leaves: the second click of a double click must not decide the next one.
  function pjOnce(fn) {
    return function () {
      if (Date.now() - pj.acted < 500) return;
      pj.acted = Date.now();
      fn();
    };
  }

  // ---- Project: rendering ----
  // Why the last try to change this item failed; it stays until the next try.
  function pjFailed(key) { return pj.failed[key] ? pjRich(el("p", { class: "r-err", "data-k": "err-" + key }), pj.failed[key]) : null; }
  function pjOpenButton(key, text) {
    var open = pj.open === key;
    var b = el("button", { type: "button", class: "p-open", "data-k": "o-" + key, "aria-expanded": open ? "true" : "false" },
      el("span", { class: open ? "" : "p-clip", text: text }));
    b.addEventListener("click", function () { pj.open = open ? null : key; pjRender(); });
    return b;
  }
  // Colored dot and repo name; a click shows only that repo. The color never stands alone.
  function pjRepoTag(x, key) {
    var all = x.scope === "global", name = pjWhere(x), i = all ? -1 : sxColor(x.repo);
    var link = !pj.repo && !all && repoKey(x.repo);
    var tag = el(link ? "button" : "span", { class: "p-repo", title: all ? "Applies to every repo" : x.repo || "" },
      el("span", { class: "p-dot" + (i < 0 ? "" : " p-c" + i), "aria-hidden": "true" }), el("span", { class: "p-repo-name", text: name }));
    if (link) {
      tag.setAttribute("type", "button");
      tag.setAttribute("data-k", "f-" + key);
      tag.setAttribute("aria-label", "Show only " + name);
      tag.addEventListener("click", function () { setRepo(link); $("repo").focus(); });
    }
    return tag;
  }
  // The gray line of an item, after its repo. With one repo selected only what applies to every repo is marked.
  function pjSub(x, key, text) {
    var sub = el("span", { class: "sub", text: text });
    return !pj.repo || x.scope === "global" ? el("div", { class: "p-meta" }, pjRepoTag(x, key), sub) : sub;
  }
  // A todo, memory or note of a linked worktree is listed with its repo, but only the chats of that worktree get it.
  // Another folder, such as a link to the repo, is only named: a chat may get it elsewhere too.
  function pjTree(x, does) {
    var key = x.scope === "global" ? null : repoKey(x.repo);
    if (!key || repoId(key) === repoId(x.repo)) return "";
    return (page.trees[repoId(x.repo)] ? "worktree " + cxShort(x.repo) + ", " + does + " only there" : "stored for folder " + cxShort(x.repo)) + " \u00B7 ";
  }
  // A row of Needs you: what kind of item it is, then the item.
  function pjNeedRow(type, node) {
    return el("li", { "data-item": node.getAttribute("data-item") }, el("span", { class: "n-type", text: type }), node);
  }
  function pjTick(t) {
    var done = t.status === "done", text = done ? "Reopen" : "Mark done";
    var b = el("button", { type: "button", class: "p-sm", "data-k": "tick-" + t.id, "aria-label": text + " T" + t.id + ": " + t.text, text: text });
    if (pj.pending["T" + t.id]) b.setAttribute("aria-disabled", "true");
    agLock(b).addEventListener("click", pjOnce(function () { pjSetStatus(t.id, t.status, done ? "open" : "done", false); }));
    return b;
  }
  function pjTodoItem(t) {
    var key = "T" + t.id, sub = [], done = t.status === "done";
    if (t.overdue) sub.push("Overdue");
    if (t.status === "doing" || t.status === "blocked") sub.push(PJ_STATUS[t.status]);
    if (done && t.done_at) sub.push("Done " + pjDay(t.done_at));
    else if (t.due) sub.push("Due " + pjDay(t.due));
    sub.push("priority " + t.priority);
    var li = el(done ? "li" : "div", { class: "p-item p-rule", "data-item": key },
      el("div", null, pjOpenButton(key, t.text), pjSub(t, key, pjTree(t, "shown") + sub.join(" \u00B7 "))), pjTick(t));
    if (pj.open === key) {
      // Buttons, not a select: on Windows the arrow keys on a closed select would save every status passed over.
      var set = el("div", { class: "p-status p-tog", role: "group", "aria-label": "Status of " + key });
      Object.keys(PJ_STATUS).forEach(function (s) {
        var b = el("button", { type: "button", class: "p-sm", "data-k": "st-" + s + "-" + t.id, "aria-pressed": s === t.status ? "true" : "false", text: PJ_STATUS[s] });
        if (pj.pending[key]) b.setAttribute("aria-disabled", "true");
        b.addEventListener("click", function () { pjSetStatus(t.id, t.status, s, false); });
        set.appendChild(agLock(b));
      });
      var dates = [];
      [["Created", t.created], ["updated", t.updated], ["due", t.due], ["done", t.done_at]].forEach(function (d) {
        if (d[1]) dates.push(d[0] + " " + pjDay(d[1]));
      });
      var words = pjKeywords(t.keywords);
      li.appendChild(el("div", { class: "p-more" },
        set,
        el("span", { class: "sub", text: key + (words ? " \u00B7 keywords: " + words : "") }),
        el("span", { class: "sub", text: dates.join(" \u00B7 ") })));
    }
    var failed = pjFailed(key);
    if (failed) li.appendChild(failed);
    return done ? li : pjNeedRow("Todo", li);
  }
  // When a memory loads, in one line. all: also when the heading of its group says all of it; one that waits is under none.
  function pjLoadsWhen(m, all) {
    var when = [], of = { path: [], topic: [], role: [] };
    all = all || (m.triggers || []).some(function (t) { return of[t.type]; });
    (m.triggers || []).forEach(function (t) {
      if (of[t.type]) of[t.type].push(t.value);
      else if (all && PJ_WHEN[t.type] && when.indexOf(PJ_WHEN[t.type]) < 0) when.push(PJ_WHEN[t.type]);
    });
    if (of.path.length) when.push("when your message names a file that matches: " + of.path.join(", "));
    if (of.topic.length) when.push("when your message mentions: " + of.topic.join(", "));
    if (of.role.length) when.push("when " + of.role.join(" or ") + " starts");
    return when.length ? el("span", { class: "sub muted", text: "Loads " + when.join("; or ") }) : null;
  }
  function pjRuleItem(m) {
    var key = "M" + m.id;
    var uses = m.hits ? fmtNum(m.hits) + (m.hits === 1 ? " use" : " uses") + (m.last_used ? ", last " + pjDay(m.last_used) : "") : "never used";
    var rm = el("button", { type: "button", class: "p-sm", "data-k": "rm-" + m.id, "aria-label": "Remove " + key + ": " + m.rule, text: "Remove" });
    if (pj.pending[key]) rm.setAttribute("aria-disabled", "true");
    agLock(rm).addEventListener("click", pjOnce(function () { pjRetire(m); }));
    var li = el("li", { class: "p-item p-rule", "data-item": key },
      el("div", null, pjOpenButton(key, m.rule),
        pjSub(m, key, pjTree(m, "loads") + (PJ_KIND[m.kind] || m.kind) + " \u00B7 importance " + m.importance + " \u00B7 " + uses), pjLoadsWhen(m, false)),
      el("div", { class: "r-acts" }, rm));
    if (pj.open === key) {
      li.appendChild(el("div", { class: "p-more" },
        el("p", null, el("span", { class: "muted", text: "Why: " }), el("span", { text: m.why || "No reason recorded." })),
        el("span", { class: "sub", text: key + " \u00B7 " + pjWhere(m) + (m.created ? " \u00B7 created " + pjDay(m.created) : "") })));
    }
    var failed = pjFailed(key);
    if (failed) li.appendChild(failed);
    return li;
  }
  // The whole text and its effect are on screen before it can be approved.
  // A row to approve: the text, one line about it, then why and what approving does. The same for rules and memories.
  function pjWaitRow(key, text, meta, why, effect) {
    return el("div", { class: "p-item p-wait", "data-item": key },
      el("div", { class: "p-wait-text" }, el("p", { class: "r-text", tabindex: "-1", "data-k": "o-" + key, text: text }), meta,
        why ? el("p", { class: "p-why" }, el("span", { class: "muted", text: "Why: " }), el("span", { text: why })) : null, effect));
  }
  function pjWaitItem(m) {
    var key = "M" + m.id;
    var ok = el("button", { type: "button", class: "primary p-sm", "data-k": "ap-" + m.id, "aria-label": "Approve " + key + ": " + m.rule, text: "Approve" });
    var no = el("button", { type: "button", class: "p-sm", "data-k": "rj-" + m.id, "aria-label": "Discard " + key + ": " + m.rule, text: "Discard" });
    if (pj.pending[key]) { ok.setAttribute("aria-disabled", "true"); no.setAttribute("aria-disabled", "true"); }
    agLock(ok); agLock(no);
    ok.addEventListener("click", pjOnce(function () { pjApprove(m); }));
    no.addEventListener("click", pjOnce(function () { pjRetire(m, true); }));
    var item = pjWaitRow(key, m.rule,
      pjSub(m, key, pjTree(m, "loads") + key + " \u00B7 " + (PJ_KIND[m.kind] || m.kind) + " \u00B7 importance " + m.importance + (m.created ? " \u00B7 created " + pjDay(m.created) : "")),
      m.why || "No reason recorded.", pjLoadsWhen(m, true));
    item.appendChild(el("div", { class: "p-acts" }, ok, no));
    var failed = pjFailed(key);
    if (failed) item.appendChild(failed);
    return pjNeedRow("Memory", item);
  }
  function pjList(items, fn) {
    var ul = el("ul", { class: "p-list" });
    items.forEach(function (x) { ul.appendChild(fn(x)); });
    return ul;
  }
  function pjGroup(box, title, hint, items, fn) {
    if (!items.length) return null;
    var group = el("div", { class: "p-group" },
      title ? el("div", { class: "p-group-head" }, el("h4", { text: title + " (" + items.length + ")" }), hint ? el("span", { class: "sub", text: hint }) : null) : null,
      pjList(items, fn));
    box.appendChild(group);
    return group;
  }
  function pjEmpty(box, text) { box.appendChild(pjRich(el("p", { class: "muted n-state" }), text)); }

  // ---- Needs you: what waits for the user. An item is here or in its line, never in both. ----
  // The rows to show: the first ones, and any that is in use. held(x): a form, a question or details are open in it.
  function needsCut(type, items, held) {
    var all = pj.all[type] || !!page.q, b = $("n-more-" + type);
    var shown = items.filter(function (x, i) { return all || i < NEEDS_MAX || held(x); }), left = items.length - shown.length;
    var text = left ? "Show " + left + " more " + NEEDS[type][left === 1 ? 0 : 1] : "Show fewer " + NEEDS[type][1];
    b.hidden = !!page.q || !(left || (pj.all[type] && items.length > NEEDS_MAX));
    if (b.hidden && document.activeElement === b) $("needs-h").focus();
    if (b.textContent !== text) b.textContent = text;
    $("n-" + type).hidden = !shown.length;
    return shown;
  }
  function needsList(type, items, letter, draw) {
    pj.need[type] = items.map(function (x) { return "o-" + letter + x.id; });
    var rows = needsCut(type, items, function (x) {
      var key = letter + x.id;
      return key === pj.hold || key === pj.open || (letter === "R" && [pj.edit, pj.confirm].some(function (o) { return o && o.id === x.id; }));
    });
    clear($("n-" + type));
    rows.forEach(function (x) { $("n-" + type).appendChild(draw(x)); });
  }
  // The numbers of the place, and what is said when no row is on screen. Drawn after the rows.
  function needsHead() {
    var here = !!pj.data, locked = !agToken() || (find.rejected && !find.data);
    var read = !locked && !!find.data;
    var wait = here ? pj.data.rules.filter(function (r) { return r.status === "pending"; }).length + pjWaitingRows().length : 0;
    var todos = here ? pjTodoRows().filter(function (t) { return t.status !== "done"; }).length : 0;
    var serious = read ? find.data.findings.filter(fdSerious).length : 0, all = wait + serious + todos;
    var put = function (id, text) { if ($(id).textContent !== text) $(id).textContent = text; $(id).hidden = !text; };
    // Under a search the rows on screen are only some of them, and the others are not gone.
    var found = pj.need.rules.length + pj.need.memories.length + pj.need.todos.length + (read ? find.data.findings.filter(function (f) { return fdSerious(f) && pj.need.findings.indexOf("o-F" + f.id) >= 0; }).length : 0);
    put("needs-n", !all ? "" : page.q ? fmtNum(found) + " of " + fmtNum(all) : fmtNum(all));
    // Not the todos, so that it can reach 0.
    put("n-tab-n", wait + serious ? fmtNum(wait + serious) : "");
    $("n-tab").hidden = !(wait + serious);
    var e = (here && pj.repo && pj.elsewhere) || {}, more = (e.rules || 0) + (e.memories || 0) + (e.todos || 0) + (read && find.repo ? find.elsewhere : 0);
    if (!more && document.activeElement === $("needs-more")) $("needs-h").focus();
    put("needs-more", more ? fmtNum(more) + (more === 1 ? " more in another repo" : " more in other repos") : "");
    var rows = ["rules", "memories", "findings", "todos"].some(function (t) { return $("n-" + t).firstChild; });
    searchNone(rows);
    // Hidden is not empty: what was not read is never said to be nothing.
    put("needs-state", !here || rows ? "" : page.q ? ($("q-none").hidden ? "Nothing here matches the search." : "")
      : locked ? "Nothing to approve and no open todo. Findings are not shown while the page is read-only."
      : !read ? (find.error ? "Nothing to approve and no open todo." : "")
      : "Nothing needs you.");
  }
  function needsLoad(auto) {
    // What stayed in place after an action goes to its line when the user asks for fresh data, not on the timer.
    if (!auto) fdLetGo();
    return Promise.all([pjLoad(), fdLoad()]);
  }
  Object.keys(NEEDS).forEach(function (type) {
    $("n-more-" + type).addEventListener("click", function () {
      var had = pj.need[type].filter(pjFind), first;
      pj.all[type] = !pj.all[type];
      pjRender(); fdRender();
      first = pj.need[type].filter(function (k) { return had.indexOf(k) < 0 && pjFind(k); })[0];
      if (pj.all[type] && first) pjFocus(first);
    });
  });
  $("needs-more").addEventListener("click", function () { setRepo(""); $("needs-h").focus(); });

  // ---- Search this project: Needs you and every line. The lines with matches open, the others are hidden. ----
  function searchFields(list) { return pjMatch(list.filter(Boolean).join(" ")); }
  function pjSearch(q) {
    if (q === page.q) return;
    page.q = q;
    if ($("p-q").value.trim() !== q) $("p-q").value = q;
    var lines = Object.keys(secs).map(function (k) { return secs[k]; }).filter(function (s) { return s.find; });
    lines.forEach(function (s) { s.hits = null; s.shutFor = ""; secDraw(s); });
    pjRender(); fdRender(); idRender(); noteRender();
    asSearch();
    // Those that are read only when they open.
    if (q && page.ready && !page.down) { if (!idea.data) idLoad(); if (!note.data) noteLoad(); }
    clearTimeout(pj.sayTimer);
    if (q) pj.sayTimer = setTimeout(function () {
      var n = lines.reduce(function (sum, s) { return sum + (s.hits || 0); }, 0);
      Object.keys(NEEDS).forEach(function (t) { n += $("n-" + t).childNodes.length; });
      pjSay(n === 1 ? "1 match." : n + " matches.");
    }, 500);
  }
  // Said only when every line has answered.
  function searchNone(rows) {
    if (rows === undefined) rows = Object.keys(NEEDS).some(function (t) { return $("n-" + t).firstChild; });
    var none = !!page.q && !rows && !!pj.data && Object.keys(secs).every(function (k) { return !secs[k].find || (secs[k].hits === 0 && !secs[k].bad); });
    if (none && $("q-none").hidden) $("needs-state").hidden = true;
    $("q-none").hidden = !none;
    $("q-chats").textContent = "Search chats for \"" + page.q + "\"";
  }
  $("p-q").addEventListener("input", function () { pjSearch($("p-q").value.trim()); });
  $("p-q").addEventListener("keydown", function (e) { if (e.key === "Escape" && $("p-q").value) { e.preventDefault(); pjSearch(""); $("p-q").value = ""; } });
  $("q-chats").addEventListener("click", function () {
    sx.q = $("s-q").value = page.q;
    selectTab("chats");
    $("s-q").focus();
  });

  function pjRenderLists() {
    rlRender();
    var todos = pjTodoRows().filter(function (t) { return searchFields(["T" + t.id, t.text, pjKeywords(t.keywords)]); });
    needsList("todos", todos.filter(function (t) { return t.status !== "done"; }).sort(pjTodoOrder), "T", pjTodoItem);
    var done = todos.filter(function (t) { return t.status === "done"; })
      .sort(function (a, b) { return String(b.done_at || "").localeCompare(String(a.done_at || "")) || b.id - a.id; });
    pj.lines.done = done.map(function (t) { return "o-T" + t.id; });
    clear($("done-list"));
    done.forEach(function (t) { $("done-list").appendChild(pjTodoItem(t)); });
    var total = pjDoneTotal();
    $("done-foot").textContent = total ? "Removed after 30 days." + (total > pjDoneRows() ? " The latest " + pjDoneRows() + " are listed." : "") : "No todo was done in the last 30 days.";
    secHits("done", done.length);

    var found = function (m) {
      return searchFields(["M" + m.id, m.rule, m.why, PJ_KIND[m.kind] || m.kind, pjKeywords(m.keywords), (m.triggers || []).map(pjTrigger).join(" ")]);
    };
    var all = pjMemoryRows(), rules = all.filter(found), idle = rules.filter(pjIdle);
    needsList("memories", pjWaitingRows().filter(found).sort(function (a, b) { return b.importance - a.importance || b.id - a.id; }), "M", pjWaitItem);
    if (!idle.length && !page.q) pj.unused = false;
    var shown = (pj.unused ? idle : rules).slice().sort(function (a, b) { return b.importance - a.importance || b.hits - a.hits || b.id - a.id; });
    var group = function (m) {
      for (var i = 0; i < PJ_GROUPS.length; i++) {
        if ((m.triggers || []).some(function (t) { return t.type === PJ_GROUPS[i][0]; })) return PJ_GROUPS[i][0];
      }
      return "other";
    };
    var box = $("p-rules"); clear(box);
    pj.lines.memories = [];
    PJ_GROUPS.concat([["other", "Without a trigger", ""]]).forEach(function (g) {
      var list = shown.filter(function (m) { return group(m) === g[0]; });
      pjGroup(box, g[1], g[2], list, pjRuleItem);
      pj.lines.memories = pj.lines.memories.concat(list.map(function (m) { return "o-M" + m.id; }));
    });
    if (!all.length) pjEmpty(box, "Agents follow no saved memory. Ask in the chat: `remember that ...`.");
    else if (!shown.length) pjEmpty(box, "No memory matches.");
    if (!idle.length && document.activeElement === $("p-unused")) $("ln-memories").focus();
    $("p-unused-box").hidden = !idle.length;
    $("p-unused").textContent = "Not used recently (" + idle.length + ")";
    $("p-unused").setAttribute("aria-pressed", pj.unused ? "true" : "false");
    secHits("memories", rules.length);
  }

  // ---- Project: user rules. ----
  function rlFind(id) { return pj.data ? pjById(pj.data.rules, id) : null; }
  function rlAudienceHint(a) {
    if (a === "lead") return "Loads when a session opens. Subagents never get it.";
    if (a === "all") return "Loads when a session opens and when each subagent starts.";
    return "Loads only when " + a + " starts.";
  }
  function rlFillAudience(sel, value) {
    var opts = [["lead", pjAudience("lead")], ["all", pjAudience("all")]], known = false;
    (pj.agents || []).forEach(function (a) { opts.push([a.id, pjAudience(a.id) + (a.disabled ? " (disabled)" : "")]); });
    opts.forEach(function (o) { if (o[0] === value) known = true; });
    if (value && !known) opts.push([value, pjAudience(value) + (pj.agents ? " (missing)" : "")]);
    var sig = JSON.stringify(opts);
    if (sel.getAttribute("data-sig") !== sig) {
      sel.setAttribute("data-sig", sig);
      clear(sel);
      opts.forEach(function (o) { sel.appendChild(el("option", { value: o[0], text: o[1] })); });
    }
    sel.value = value || "lead";
  }
  function rlSyncAudience() {
    rlFillAudience($("r-aud"), $("r-aud").value || "lead");
    $("r-aud-hint").textContent = rlAudienceHint($("r-aud").value) + (pj.agentsFailed ? " The agent list could not be loaded." : "");
    if (pj.edit) rlFillAudience(pj.edit.aud, pj.edit.aud.value);
  }
  function rlLoadAgents() {
    return agApi("GET", "/api/agents").then(function (rows) {
      pj.agents = Array.isArray(rows) ? rows : [];
      pj.agentsFailed = false;
      rlSyncAudience();
    }).catch(function () { pj.agentsFailed = true; rlSyncAudience(); });
  }
  // What approving a rule does. On screen before it can be approved.
  function rlEffect(a) {
    return a === "all" ? "Read at the start of every chat, by the orchestrator and all agents." : a === "lead" ? "Read at the start of every chat, by the orchestrator only." : "Read by " + a + " each time it starts.";
  }
  // Why the rule loads for nobody, and how to fix it. "" when its audience exists.
  function rlWarning(r) {
    if (r.audience_state === "disabled") return "this rule loads for nobody now. Agent " + r.audience + " is disabled. Enable it in Crew, under Agents, or change the audience.";
    if (r.audience_state === "missing") return "this rule loads for nobody now. Agent " + r.audience + " no longer exists. Change the audience, or add that agent in Crew, under Agents.";
    return "";
  }
  function rlBadge(r) {
    if (r.status === "active" && rlWarning(r)) return ["Active, not loading", "running"];
    return RL_STATUS[r.status] || [r.status, "other"];
  }
  // Whether the project of this rule already has RL_CAP active rules. A global rule counts the fullest repo.
  function rlFull(r, rules) {
    var global = 0, repos = {};
    rules.forEach(function (x) {
      if (x.status !== "active") return;
      if (x.scope === "global") global++; else repos[x.repo] = (repos[x.repo] || 0) + 1;
    });
    var n = r.scope === "repo" ? repos[r.repo] || 0 : Math.max.apply(null, [0].concat(Object.keys(repos).map(function (k) { return repos[k]; })));
    return global + n >= RL_CAP;
  }
  function rlSavedText(now) {
    return "Not saved. Current saved version: " + now.text + " (" + pjAudience(now.audience) + (now.why ? ", why: " + now.why : "") + "). Save again to apply your changes over it.";
  }
  // The rule that takes the focus when `key` leaves its place: the next one, else the previous.
  function rlNext(keys, key) {
    var i = keys.indexOf(key);
    return i < 0 ? null : keys[i + 1] || keys[i - 1] || null;
  }
  // A rule write went through: an older cap error in the add form is no longer true.
  function rlWrote() { $("r-form-err").textContent = ""; }
  function rlDropToast() { pj.toast = null; pjRenderToast(); }

  // "This repo" is offered only when one repo is on screen.
  function rlSyncScope() {
    var sel = $("r-scope"), name = pj.repo ? repoLabel(pj.repo) : "", only = repoOnly(pj.repo), here = pj.repo && !only;
    var sig = JSON.stringify([pj.repo, name, only]);
    if (sel.getAttribute("data-sig") !== sig) {
      var keep = sel.getAttribute("data-repo") === pj.repo ? sel.value : "";
      sel.setAttribute("data-sig", sig);
      sel.setAttribute("data-repo", pj.repo);
      clear(sel);
      if (here) sel.appendChild(el("option", { value: "repo", text: "This repo: " + name }));
      sel.appendChild(el("option", { value: "global", text: "All repos" }));
      sel.value = here && keep ? keep : here ? "repo" : "global";
    }
    $("r-scope-hint").textContent = only ? repoOnlyText(only) + " A rule of its own can be added after its first chat." : pj.repo ? "" : "To add a rule for one repo, choose it in Repo at the top.";
  }
  function rlCount() {
    var on = pj.data.rules.filter(function (r) { return r.status === "active" && (pj.repo || r.scope === "global"); }).length;
    if (on >= RL_CAP) return RL_FULL;
    return pj.repo ? on + " of " + RL_CAP + " active for this project, with those for all repos."
      : on + " of " + RL_CAP + " active for all repos. Choose a repo to see the total for that project.";
  }
  function rlButton(key, text, cls, label, fn) {
    var b = el("button", { type: "button", class: (cls ? cls + " " : "") + "p-sm", "data-k": key, "aria-label": label, text: text });
    b.addEventListener("click", fn);
    return b;
  }
  function rlItem(r) {
    var key = "R" + r.id, status = rlBadge(r), warning = rlWarning(r), waits = r.status === "pending";
    var drop = waits ? "Discard" : "Delete", failed = pjFailed(key);
    var effect = warning ? el("p", { class: "r-warn" }, el("strong", { text: "Warning: " }), el("span", { text: warning })) : null;
    // The place or the group says its status. Only what they cannot say is a badge.
    var li = waits ? pjWaitRow(key, r.text, pjSub(r, key, key + " \u00B7 " + pjAudience(r.audience) + (r.created ? " \u00B7 created " + pjDay(r.created) : "")), r.why,
      effect || el("span", { class: "sub muted", text: rlEffect(r.audience) })) : el("li", { class: "p-item r-item", "data-item": key },
      el("div", { class: "r-top" }, el("span", { class: "mono", text: key }), warning ? el("span", { class: "badge " + status[1], text: status[0] }) : null,
        el("span", { class: "p-trig", text: pjAudience(r.audience) }),
        !pj.repo || r.scope === "global" ? pjRepoTag(r, key) : null),
      el("p", { class: "r-text", tabindex: "-1", "data-k": "o-" + key, text: r.text }),
      r.why ? el("p", { class: "p-why" }, el("span", { class: "muted", text: "Why: " }), el("span", { text: r.why })) : null, effect);
    if (failed) li.appendChild(failed);
    var row = waits ? pjNeedRow("Rule", li) : li;
    if (pj.edit && pj.edit.id === r.id) { li.appendChild(pj.edit.node); return row; }
    if (pj.confirm && pj.confirm.id === r.id) {
      var rev = pj.confirm.rev;
      li.appendChild(el("div", { class: "a-confirm", role: "group", "aria-label": drop + " " + key },
        el("p", { text: (drop === "Discard" ? "Discard " + key + "? It is deleted permanently." : "Delete " + key + " permanently?") + " This cannot be undone." }),
        el("div", { class: "a-row" },
          rlButton("uyes-" + r.id, drop, "danger", drop + " " + key + " permanently", function () { rlDelete(r.id, rev, drop); }),
          rlButton("uno-" + r.id, "Cancel", "", "Cancel, keep " + key, rlCloseConfirm))));
      return row;
    }
    var about = " " + key + ": " + r.text, acts = el("div", { class: waits ? "p-acts" : "p-acts r-acts" });
    if (waits) acts.appendChild(rlButton("uap-" + r.id, "Approve", "primary", "Approve" + about, pjOnce(function () { rlSetStatus(r, "active", "uap-"); })));
    else acts.appendChild(rlButton("uon-" + r.id, r.status === "off" ? "Turn on" : "Turn off", "", (r.status === "off" ? "Turn on" : "Turn off") + about,
      pjOnce(function () { rlSetStatus(r, r.status === "off" ? "active" : "off", "uon-"); })));
    acts.appendChild(rlButton("ued-" + r.id, "Edit", "", "Edit" + about, function () { rlEdit(r); }));
    acts.appendChild(rlButton("udel-" + r.id, drop, "", drop + about, function () {
      if (pj.pending[key]) return;
      pj.confirm = { id: r.id, rev: r.rev };
      pjRender("uno-" + r.id);
      pjSay(drop + " " + key + "? Confirm or cancel.");
    }));
    if (pj.pending[key]) Array.prototype.forEach.call(acts.children, function (b) { b.setAttribute("aria-disabled", "true"); });
    Array.prototype.forEach.call(acts.childNodes, agLock);
    li.insertBefore(acts, waits ? failed : null);
    return row;
  }
  // Those that wait are in Needs you; the line has the active ones, then those that are off.
  function rlRender() {
    var box = $("n-edit"), all = pj.data ? pj.data.rules : [];
    // The rule being edited is gone (deleted, or of another repo): what was typed stays on screen.
    if (!pj.edit || rlFind(pj.edit.id)) clear(box);
    else if (!box.contains(pj.edit.node)) {
      clear(box);
      box.appendChild(el("div", { class: "r-warn" }, el("p", { text: "R" + pj.edit.id + " is not in this view. Your unsaved changes are kept: save or cancel them." }), pj.edit.node));
    }
    // The form names the repo it adds to, also while that one is still loading.
    rlSyncScope();
    if (!pj.data) { $("r-count").textContent = ""; return; }
    $("r-count").textContent = rlCount();
    rlSyncAudience();
    var used = function (r) { return [pj.edit, pj.confirm].some(function (o) { return o && o.id === r.id; }); };
    var match = function (r) { return searchFields(["R" + r.id, r.text, r.why, pjAudience(r.audience)]); };
    var rows = all.filter(function (r) { return match(r) || used(r); }), of = function (status) { return rows.filter(function (r) { return r.status === status; }); };
    var full = function (list, verb) {
      var n = list.filter(function (r) { return rlFull(r, all); }).length;
      return n ? (n < list.length ? "For some of these, " : "") + verb + " does not work until you turn one off or delete one." : "";
    };
    var waits = of("pending"), why = full(waits, "Approve");
    needsList("rules", waits, "R", rlItem);
    if ($("needs-full").textContent !== why) {
      $("needs-full").textContent = why;
      pj.acted = Date.now(); // it moves the rows below it: see pjOnce
    }
    $("needs-full").hidden = !why;

    box = $("r-list"); clear(box);
    // The line of the section says the status when all have the same one.
    var mixed = ["active", "off"].every(function (s) { return all.some(function (r) { return r.status === s; }); });
    [["active", "Active"], ["off", "Off"]].forEach(function (g) {
      var list = of(g[0]), group = pjGroup(box, mixed ? g[1] : "", "", list, rlItem);
      why = g[0] === "off" ? full(list, "Turn on") : "";
      if (group && why) group.insertBefore(el("p", { class: "r-full", text: why }), group.lastChild);
    });
    pj.lines.rules = of("active").concat(of("off")).map(function (r) { return "o-R" + r.id; });
    if (!box.firstChild) pjEmpty(box, all.some(function (r) { return r.status !== "pending"; }) ? "No rule matches the search." : "No rule yet.");
    secHits("rules", rows.filter(function (r) { return r.status !== "pending" && match(r); }).length);
  }

  function rlReplace(row) {
    if (!pj.data) return;
    pj.data.rules = pj.data.rules.map(function (x) { return x.id === row.id ? row : x; });
  }
  function rlSetStatus(r, to, from) {
    var key = "R" + r.id;
    if (pj.pending[key]) return;
    // Stay in place: the text of the next rule, not one of its buttons, so that nobody approves unread text.
    var next = pjNeighbor("o-" + key);
    var verb = from === "uap-" ? "approve" : to === "off" ? "turn off" : "turn on";
    pjWrite({
      key: key, pending: { rule: true }, focus: next, origin: from + r.id,
      send: function () { return agApi("PUT", "/api/rules/" + r.id, { rev: r.rev, status: to }); },
      done: function (row) {
        rlReplace(row);
        rlWrote();
        pj.toast = { text: key + (from === "uap-" ? " approved." : to === "off" ? " turned off." : " turned on.") };
      },
      failText: "Could not " + verb + " " + key + "."
    });
  }
  function rlCloseConfirm() {
    if (!pj.confirm) return;
    var id = pj.confirm.id;
    pj.confirm = null;
    pjRender("udel-" + id);
  }
  function rlDelete(id, rev, verb) {
    var key = "R" + id;
    if (pj.pending[key]) return;
    pj.confirm = null;
    pjWrite({
      key: key, pending: { rule: true }, focus: pjNeighbor("o-" + key), origin: "udel-" + id,
      send: function () { return agApi("DELETE", "/api/rules/" + id, { rev: rev }); },
      done: function () {
        if (pj.data) pj.data.rules = pj.data.rules.filter(function (x) { return x.id !== id; });
        rlWrote();
        pj.toast = { text: "Rule " + key + (verb === "Discard" ? " discarded." : " deleted.") };
      },
      failText: "Could not " + verb.toLowerCase() + " " + key + "."
    });
  }
  function rlDirty() {
    var e = pj.edit;
    return !!e && (e.text.value !== e.base.text || e.why.value !== e.base.why || e.aud.value !== e.base.audience);
  }
  function rlCounter(input, out) { out.textContent = input.value.length + " / " + input.getAttribute("maxlength"); }
  function rlField(id, label, control, extra) {
    return el("div", { class: "a-field r-field" }, el("label", { for: id, text: label }), control, extra);
  }
  function rlEdit(r) {
    var key = "R" + r.id;
    if (pj.pending[key]) return;
    if (pj.edit && rlDirty()) {
      rlDropToast();
      pj.edit.first.textContent = "Save or cancel your changes to R" + pj.edit.id + " first.";
      pj.edit.first.hidden = false;
      pjRender("ux-text");
      pj.edit.first.scrollIntoView({ block: "nearest" });
      pjSay(pj.edit.first.textContent, true);
      return;
    }
    var text = el("textarea", { id: "r-e-text", rows: "2", maxlength: "160", required: "", "data-k": "ux-text", "aria-describedby": "r-e-text-num" });
    var why = el("textarea", { id: "r-e-why", rows: "2", maxlength: "200", "data-k": "ux-why", "aria-describedby": "r-e-why-num" });
    var aud = el("select", { id: "r-e-aud", "data-k": "ux-aud" });
    var textNum = el("span", { class: "r-num", id: "r-e-text-num" }), whyNum = el("span", { class: "r-num", id: "r-e-why-num" });
    var err = el("p", { class: "r-err" }), saved = el("p", { class: "r-warn", hidden: "" }), first = el("p", { class: "r-warn", hidden: "" });
    var save = el("button", { type: "submit", class: "primary p-sm", "data-k": "ux-save", text: "Save" });
    var node = el("form", { class: "r-edit", "aria-label": "Edit " + key, novalidate: "" },
      first, rlField("r-e-text", "Rule", text, textNum), rlField("r-e-why", "Why (optional)", why, whyNum), rlField("r-e-aud", "Audience", aud), err, saved,
      el("div", { class: "a-row" }, save, rlButton("ux-cancel", "Cancel", "", "Cancel editing " + key, rlCloseEdit)));
    text.value = r.text; why.value = r.why || "";
    rlFillAudience(aud, r.audience);
    pj.edit = { id: r.id, rev: r.rev, node: node, text: text, why: why, aud: aud, err: err, saved: saved, first: first, save: save, busy: false,
      base: { text: r.text, why: r.why || "", audience: r.audience } };
    pj.confirm = null;
    if (!pj.agents) rlLoadAgents();
    rlCounter(text, textNum); rlCounter(why, whyNum);
    text.addEventListener("input", function () { rlCounter(text, textNum); text.removeAttribute("aria-invalid"); });
    why.addEventListener("input", function () { rlCounter(why, whyNum); });
    node.addEventListener("input", function () { first.hidden = true; });
    node.addEventListener("submit", function (ev) { ev.preventDefault(); rlSave(); });
    pjRender("ux-text");
  }
  function rlCloseEdit() {
    if (!pj.edit) return;
    var id = pj.edit.id;
    pj.edit = null;
    pjRender("ued-" + id);
  }
  function rlSave() {
    var e = pj.edit;
    if (!e || e.busy) return;
    var key = "R" + e.id, body = { rev: e.rev };
    rlDropToast(); // an older message must not cover what this save answers
    e.first.hidden = true;
    if (!e.text.value.trim()) {
      e.text.setAttribute("aria-invalid", "true");
      e.err.textContent = "Write the rule.";
      e.text.focus();
      pjSay("Write the rule.", true);
      return;
    }
    // Only what the user changed is sent, so that the rest keeps its saved value.
    if (e.text.value !== e.base.text) body.text = e.text.value;
    if (e.why.value !== e.base.why) body.why = e.why.value;
    if (e.aud.value !== e.base.audience) body.audience = e.aud.value;
    if (Object.keys(body).length < 2) { rlCloseEdit(); return; }
    e.busy = true; e.err.textContent = ""; e.saved.hidden = true;
    e.save.setAttribute("aria-disabled", "true"); e.save.textContent = "Saving\u2026";
    pj.epoch++;
    var idle = function () { e.busy = false; e.save.removeAttribute("aria-disabled"); e.save.textContent = "Save"; };
    agApi("PUT", "/api/rules/" + e.id, body).then(function (row) {
      idle();
      pj.epoch++; pj.sig = "";
      rlReplace(row);
      rlWrote();
      if (pj.edit === e) pj.edit = null;
      pj.toast = { text: key + " saved." };
      pjSay(pj.toast.text);
      var act = document.activeElement;
      pjRender(!act || act === document.body || e.node.contains(act) ? "ued-" + e.id : null);
      pjLoad();
    }, function (x) {
      idle();
      pj.epoch++; pj.sig = "";
      var failed = function () {
        var text = key + " was not saved: " + pjWriteError(x);
        pjRich(e.err, text);
        pjSay(text, true);
      };
      if (x.code !== "CONFLICT") {
        failed();
        if (x.status === 409 || x.status === 404) pjLoad();
        return;
      }
      pjLoad().then(function () {
        // The rule may have left this view (another repo was chosen): the list of all repos has it.
        return rlFind(e.id) || agApi("GET", "/api/project").then(function (d) { return pjById((d && d.rules) || [], e.id); }, function () { return null; });
      }).then(function (now) {
        if (pj.edit !== e) return;
        if (!now) return failed();
        // The text on screen stays; a second Save writes it over the version shown here.
        e.rev = now.rev;
        e.saved.textContent = rlSavedText(now);
        e.saved.hidden = false;
        pjSay(e.saved.textContent, true);
      });
    });
  }

  function rlAddError(text, field) {
    pjRich($("r-form-err"), field ? "" : text);
    $("r-text-err").textContent = field ? text : "";
    if (field) { $("r-text").setAttribute("aria-invalid", "true"); $("r-text").focus(); } else $("r-text").removeAttribute("aria-invalid");
    if (text) pjSay(text, true);
  }
  function rlCounts() { rlCounter($("r-text"), $("r-text-num")); rlCounter($("r-why"), $("r-why-num")); }
  function rlBusy(on) {
    pj.adding = on;
    $("r-submit").textContent = on ? "Adding\u2026" : "Add rule";
    if (on) $("r-submit").setAttribute("aria-disabled", "true"); else $("r-submit").removeAttribute("aria-disabled");
  }
  function rlAdd(ev) {
    ev.preventDefault();
    if (pj.adding) return;
    if (!pj.data) { rlAddError("The project is not loaded yet, so nothing was added. Try again in a moment."); return; }
    if (!$("r-text").value.trim()) { rlAddError("Write the rule.", true); return; }
    rlAddError("");
    rlDropToast();
    var sent = { text: $("r-text").value, why: $("r-why").value, audience: $("r-aud").value, scope: $("r-scope").value };
    if (sent.scope === "repo") sent.repo = $("r-scope").getAttribute("data-repo"); // the one it names
    rlBusy(true);
    pj.epoch++;
    agApi("POST", "/api/rules", sent).then(function (row) {
      rlBusy(false);
      pj.epoch++; pj.sig = "";
      // What was typed while the request ran stays.
      if ($("r-text").value === sent.text) $("r-text").value = "";
      if ($("r-why").value === sent.why) $("r-why").value = "";
      rlCounts();
      pj.toast = { text: "R" + row.id + " added and active." };
      pjSay(pj.toast.text);
      pjRender();
      pjLoad();
    }, function (e) {
      rlBusy(false);
      pj.epoch++; pj.sig = "";
      rlAddError("The rule was not added: " + pjWriteError(e));
      if (e.status === 409) pjLoad();
    });
  }

  function pjRenderError() {
    var e = pj.error, box = $("p-banner");
    if (!e) {
      var had = box.contains(document.activeElement);
      box.hidden = true;
      $("p-err-title").textContent = ""; $("p-err-text").textContent = "";
      if (had) $("needs-h").focus();
      return;
    }
    var said = serverText(e, pj.data ? "Could not refresh the project." : "Could not load the project."), title = said.title, text = said.text;
    if (pj.data) text += " The lists below may be out of date.";
    box.hidden = false;
    // Only touch the text when it changes, so a failing auto-refresh does not repeat itself.
    if ($("p-err-title").textContent !== title || $("p-err-text").getAttribute("data-raw") !== text) {
      $("p-err-title").textContent = title;
      pjRich($("p-err-text"), text).setAttribute("data-raw", text);
      pjSay(title + " " + text, true);
    }
  }
  function pjRenderToast() {
    var t = pj.toast, box = $("p-toast");
    box.hidden = !t;
    box.className = t && t.failed ? "p-toast p-failed" : "p-toast";
    pjRich($("p-toast-text"), t ? t.text : "");
    $("p-undo").hidden = !(t && t.undo);
  }
  // Redraws the lists. Focus stays on the same control, or goes to `focusKey`.
  function pjRender(focusKey) {
    var act = document.activeElement, had = !!act && PJ_BOXES.some(function (id) { return $(id).contains(act); }), home = pjHome(act);
    var key = focusKey || (had ? act.getAttribute("data-k") : null);
    // The row that has the focus, or gets it, is shown also when its list is cut.
    pj.hold = /^o-/.test(focusKey || "") ? focusKey.slice(2) : had ? pjItemOf(act) : "";
    [$("r-submit"), $("r-open")].forEach(agLock);
    // Scroll anchoring would move the page when the lists are rebuilt.
    var y = key && /^o-/.test(key) ? window.scrollY : null;
    pjRenderError();
    $("p-loading").hidden = !(!pj.data && !pj.error);
    if (pj.data) { pjRenderLists(); pjCount(); }
    else {
      rlRender();
      ["rules", "memories", "todos"].forEach(function (type) { needsList(type, [], "", null); });
      ["r-list", "p-rules", "done-list", "done-foot"].forEach(function (id) { clear($(id)); });
      $("needs-full").hidden = $("p-unused-box").hidden = true;
      pj.lines = { rules: [], memories: [], done: [] };
    }
    needsHead();
    pjRenderToast();
    if (key && (pj.data || had)) pjFocus(key, home);
    if (y !== null) window.scrollTo(window.scrollX, y);
  }

  function pjDoneRows() { return pjTodoRows().filter(function (t) { return t.status === "done"; }).length; }
  // The server lists 50 at most, and counts all.
  function pjDoneTotal() { var n = pjDoneRows(); return n < 50 ? n : Math.max(n, pj.doneTotal); }
  // The counts of the lines whose data comes with the project.
  function pjCount() {
    var rules = pj.data.rules, on = rules.filter(function (r) { return r.status === "active"; }), off = rules.filter(function (r) { return r.status === "off"; }).length;
    var idle = on.filter(rlWarning).length, mems = pjMemoryRows(), unused = mems.filter(pjIdle).length;
    var said = [[on.length, " active"], [off, " off"], [idle, " not loading"]].filter(function (p) { return p[0]; }).map(function (p) { return fmtNum(p[0]) + p[1]; });
    if (rlCount() === RL_FULL) said.push("limit reached");
    secCount("rules", said.join(", ") || "0");
    secCount("memories", fmtNum(mems.length) + (unused ? ", " + fmtNum(unused) + " not used recently" : ""));
    secCount("done", fmtNum(pjDoneTotal()));
  }

  // ---- Project: loading and writing ----
  function pjLoad() {
    var seq = ++pj.seq, epoch = pj.epoch, repo = pj.repo;
    if (!pj.data) pjRender();
    if (state.tab === "project" && pj.edit && !secs.rules.open && !page.q) rlLoadAgents(); // open or searched, that section asks for them
    // counts: the ideas and notes, whose own sections can be closed, and what waits in other repos.
    return agApi("GET", "/api/project?counts=1" + (repo ? "&project=" + encodeURIComponent(repo) : "")).then(function (d) {
      if (seq !== pj.seq) return;
      // A write started or ended while this request ran: the answer may be older than it.
      if (epoch !== pj.epoch) return pjLoad();
      var next = { repos: (d && d.repos) || [], todos: (d && d.todos) || [], memories: (d && d.memories) || [], pending: (d && d.pending) || [], rules: (d && d.rules) || [] };
      var sig = JSON.stringify(next), same = sig === pj.sig && !pj.error, first = !pj.data, was = pjAsks();
      if (pj.error) pj.acted = Date.now(); // the message above the rows goes away
      pj.data = next; pj.sig = sig; pj.error = null;
      var to = first ? null : pjMoved(was), counts = (d && d.counts) || null;
      pj.elsewhere = (d && d.elsewhere) || null; pj.doneTotal = (counts && counts.done_todos) || 0;
      stamp();
      if (!same) pjRender(to); else { pjCount(); needsHead(); rlSyncScope(); }
      if (counts) {
        if (!secs.ideas.open) idCount(counts.ideas || {});
        if (!secs.notes.open) secCount("notes", fmtNum(counts.notes || 0));
      }
      if (pj.goto) pjArrive();
    }).catch(function (e) {
      if (seq !== pj.seq) return;
      if (!pj.error) pj.acted = Date.now();
      pj.error = e || new Error("Unknown error");
      pj.goto = null; // not later, when the user is somewhere else
      pjRender();
      ["rules", "memories", "done"].forEach(secBad);
      ["ideas", "notes"].forEach(function (k) { if (!secs[k].open) secBad(k); });
    });
  }
  function pjGone(key) {
    pj.toast = { text: key + " is not here any more." };
    pjSay(pj.toast.text, true);
    pjRenderToast();
    $("needs-h").focus();
  }
  // A link to an item: opens the line it is in, and shows it.
  function pjArrive() {
    var key = pj.goto, id = Number(key.slice(1)), at = key.charAt(0), x;
    pj.goto = null;
    if (at === "R") x = rlFind(id);
    else if (at === "T") x = pjById(pj.data.todos, id);
    else x = pjById(pj.data.memories, id) || pjById(pj.data.pending, id);
    if (!x) return pjGone(key);
    var line = at === "R" ? (x.status === "pending" ? "" : "rules") : at === "T" ? (x.status === "done" ? "done" : "") : pjById(pj.data.memories, id) ? "memories" : "";
    if (line) secSet(secs[line], true);
    pjRender("o-" + key);
    var found = pjFind("o-" + key);
    if (found) found.scrollIntoView({ block: "center" });
  }
  function pjWriteError(e) {
    if (e && e.status === 403) return e.keyless ? e.message : "The dashboard token was rejected. Use Open in the crew panel (SYSTEM section), or run `crew server open`.";
    if (!e || !e.status) return "The dashboard server did not answer.";
    if (e.code === "LIMIT") return RL_FULL;
    return e.message;
  }
  // Starts a write: the change shows at once; a failure puts the item back and says why.
  function pjWrite(o) {
    var had = $("p-toast").contains(document.activeElement);
    delete pj.failed[o.key];
    pj.pending[o.key] = o.pending;
    pj.epoch++;
    pj.toast = null;
    if (o.before) o.before();
    var target = o.focus || (had ? "gone" : null);
    pjRender(target);
    var landed = document.activeElement, moved = landed && landed.getAttribute("data-k");
    o.send().then(function (res) {
      delete pj.pending[o.key];
      pj.epoch++; pj.sig = "";
      o.done(res); // the data is null while another repo loads: the toast still applies
      pjSay(pj.toast.text);
      pjRender();
    }, function (e) {
      delete pj.pending[o.key];
      pj.epoch++; pj.sig = "";
      if (o.failed) o.failed();
      pj.acted = Date.now(); // the row comes back between the others
      var text = pj.failed[o.key] = o.failText + " " + pjWriteError(e);
      pjSay(text, true);
      // Give the focus back to the item, unless the user has moved on since.
      var act = document.activeElement, k = act && act.getAttribute("data-k");
      pjRender(o.origin && (act === document.body || act === landed || (moved && k === moved)) ? o.origin : null);
      // Said next to the item; when that is not on screen, at the bottom.
      var said = pjFind("err-" + o.key);
      if (!said || !said.getClientRects().length) { delete pj.failed[o.key]; pj.toast = { failed: true, text: text }; pjRenderToast(); }
      pjLoad();
    });
  }
  function pjSetStatus(id, from, to, isUndo) {
    var key = "T" + id;
    if (pj.pending[key] || from === to) { pjRender(); return; }
    var leaves = (from === "done") !== (to === "done");
    var act = document.activeElement, origin = act && act.getAttribute("data-k");
    pjWrite({
      key: key, pending: { status: to },
      // Undo goes to the restored item; a todo that changes list hands the focus to its neighbour.
      focus: isUndo ? "o-" + key : leaves ? pjNeighbor("o-" + key) : null,
      origin: origin || "tick-" + id,
      send: function () { return agApi("PUT", "/api/todos/" + id, { status: to }); },
      done: function (row) {
        if (pj.data) pj.data.todos = pj.data.todos.map(function (t) { return t.id === id ? row : t; });
        pj.toast = isUndo ? { text: "Undone. " + key + ": " + PJ_STATUS[to].toLowerCase() }
          : { text: key + ": " + PJ_STATUS[to].toLowerCase(), undo: function () { pjSetStatus(id, to, from, true); } };
      },
      failText: "Could not set " + key + " to " + PJ_STATUS[to].toLowerCase() + "."
    });
  }
  // Whether a memory belongs to the repo on screen.
  function pjHere(m) { return !pj.repo || m.scope === "global" || repoKey(m.repo) === pj.repo; }
  // Takes a memory out of one list of the data: "memories" (approved) or "pending".
  function pjDrop(list, id) { if (pj.data) pj.data[list] = pj.data[list].filter(function (x) { return x.id !== id; }); }
  function pjApprove(m) {
    var key = "M" + m.id;
    if (pj.pending[key]) return;
    pjWrite({
      key: key, pending: { approving: true }, focus: pjNeighbor("o-" + key), origin: "ap-" + m.id,
      send: function () { return agApi("POST", "/api/memories/" + m.id + "/approve", { rev: m.rev }); },
      done: function (row) {
        pjDrop("pending", m.id);
        pjDrop("memories", m.id);
        if (pj.data && pjHere(m)) pj.data.memories.push(row);
        pj.toast = { text: key + " approved" };
      },
      failText: "Could not approve " + key + "."
    });
  }
  // Removes an approved rule, or rejects a waiting one.
  function pjRetire(m, waiting) {
    var key = "M" + m.id;
    if (pj.pending[key]) return;
    var from = (waiting ? "rj-" : "rm-") + m.id;
    pjWrite({
      key: key, pending: { retired: true }, focus: pjNeighbor("o-" + key), origin: from,
      send: function () { return agApi("POST", "/api/memories/" + m.id + "/retire", {}); },
      done: function () {
        pjDrop(waiting ? "pending" : "memories", m.id);
        pj.toast = { text: "Memory " + key + (waiting ? " discarded." : " removed."), undo: function () { pjRestore(m, waiting); } };
      },
      failText: "Could not " + (waiting ? "discard " : "remove ") + key + "."
    });
  }
  function pjRestore(m, waiting) {
    var key = "M" + m.id, list = waiting ? "pending" : "memories";
    if (pj.pending[key]) return;
    var drop = function () { pjDrop(list, m.id); };
    pjWrite({
      key: key, pending: { restoring: true }, focus: "o-" + key,
      before: function () { if (pj.data && pjHere(m) && !pjById(pj.data[list], m.id)) pj.data[list].push(m); },
      send: function () { return agApi("POST", "/api/memories/" + m.id + "/restore", {}); },
      done: function (row) {
        drop();
        if (pj.data && pjHere(m)) pj.data[list].push(row);
        pj.toast = { text: "Undone. Memory " + key + (waiting ? " is waiting for approval again." : " is back.") };
      },
      failed: drop,
      failText: "Could not restore " + key + "."
    });
  }

  // Before the view changes: an edit with unsaved changes stays open, wherever the user goes.
  function rlLeave() {
    pj.confirm = null;
    if (!rlDirty()) pj.edit = null;
    else pjSay("Your unsaved changes to R" + pj.edit.id + " are kept.");
  }
  // The header has another repo: nothing of the old one stays, but for unsaved text.
  function pjSetRepo(repo) {
    pj.seq++;
    pj.repo = repo;
    pj.data = null; pj.sig = ""; pj.error = null; pj.elsewhere = null; pj.failed = {}; pj.all = {};
    if (!pj.goto) pj.open = null; // a link to an item can come with its repo
    rlLeave();
    $("r-form-err").textContent = "";
  }
  $("p-unused").addEventListener("click", function () {
    pj.unused = !pj.unused;
    pjRender();
    pjSay(pj.lines.memories.length + " memories shown.");
  });
  $("r-open").addEventListener("click", function () {
    $("r-add").hidden = false;
    secSet(secs.rules, true);
    secShow(secs.rules);
    $("r-text").focus();
  });
  // What was typed stays for the next time.
  $("r-close").addEventListener("click", function () { $("r-add").hidden = true; $("r-open").focus(); });
  $("p-retry").addEventListener("click", pjLoad);
  $("r-form").addEventListener("submit", rlAdd);
  $("r-text").addEventListener("input", function () { rlCounts(); $("r-text").removeAttribute("aria-invalid"); $("r-text-err").textContent = ""; });
  $("r-why").addEventListener("input", rlCounts);
  $("r-aud").addEventListener("change", rlSyncAudience);
  // Esc closes a delete confirm, or an edit form with nothing changed.
  $("view-project").addEventListener("keydown", function (e) {
    if (e.key !== "Escape" || !/^(R|$)/.test(pjItemOf(e.target)) || e.target === $("p-q")) return;
    if (pj.confirm) { e.preventDefault(); rlCloseConfirm(); }
    else if (pj.edit && !rlDirty()) { e.preventDefault(); rlCloseEdit(); }
  });
  $("p-undo").addEventListener("click", function () { if (pj.toast && pj.toast.undo) pj.toast.undo(); });
  $("p-close").addEventListener("click", function () { pj.toast = null; pjRenderToast(); $("needs-h").focus(); });

  section({ name: "needs", place: "project", always: true, everywhere: true, load: needsLoad, shut: fdLetGo, drop: function () { pjSetRepo(page.repo); pjRender(); fdReset(page.repo); fdRender(); } });
  // The data of these three comes with Needs you.
  section({ name: "rules", place: "project", find: true, load: rlLoadAgents });
  section({ name: "memories", place: "project", find: true });
  section({ name: "done", place: "project", find: true });

  // ---- Notes: decisions, commands and facts. The server has no write for them. ----
  var NOTE_KIND = { decision: "Decision", command: "Command", fact: "Fact" };
  var note = { data: null, sig: "", seq: 0, goto: null }; // goto: the one a link came for, until the notes are read
  function noteRender() {
    var all = note.data || [], rows = all.filter(function (n) { return searchFields(["N" + n.id, n.text, n.category, pjKeywords(n.keywords)]); }), list = $("note-list");
    if (!note.data) { clear(list); $("note-foot").textContent = "Loading notes\u2026"; return; }
    var act = document.activeElement, key = act && list.contains(act) ? act.getAttribute("data-k") : null;
    clear(list);
    rows.forEach(function (n) {
      var sub = ["N" + n.id, NOTE_KIND[n.kind] || n.kind, n.hits ? "used " + fmtNum(n.hits) + (n.hits === 1 ? " time" : " times") + (n.last_used ? ", last " + pjDay(n.last_used) : "") : "never used"];
      if (n.expires) sub.push(pjTime(n.expires) < Date.now() ? "expired, not loaded any more" : "expires " + pjDay(n.expires));
      list.appendChild(el("li", { class: "p-item p-rule", "data-item": "N" + n.id }, el("div", null, el("p", { class: "note-text", tabindex: "-1", "data-k": "o-N" + n.id, text: n.text }), pjSub(n, "N" + n.id, pjTree(n, "shown") + sub.join(" \u00B7 ")))));
    });
    pjRich($("note-foot"), all.length ? "To change a note, ask in the chat: `change note N" + (rows[0] || all[0]).id + " to ...`." : "No note yet. Ask in the chat: `save a note that ...`.");
    secHits("notes", rows.length);
    if (key) pjFocus(key, "ln-notes");
  }
  function noteLoad() {
    var repo = page.repo, seq = ++note.seq;
    if (!note.data) noteRender();
    return agApi("GET", "/api/notes" + (repo ? "?project=" + encodeURIComponent(repo) : "")).then(function (d) {
      if (seq !== note.seq) return;
      var rows = (d && d.notes) || [], sig = JSON.stringify(rows);
      note.data = rows;
      secError("notes", "");
      stamp();
      secCount("notes", fmtNum(rows.length));
      if (sig !== note.sig || (page.q && secs.notes.hits === null)) { note.sig = sig; noteRender(); }
      if (note.goto) noteArrive();
    }).catch(function (e) {
      if (seq !== note.seq) return;
      if (note.goto && state.tab === "project") $("ln-notes").focus();
      note.goto = null;
      if (!note.data) $("note-foot").textContent = "";
      secError("notes", serverText(e, "").text);
    });
  }
  function noteArrive() {
    var key = note.goto, row = pjFind("o-" + key);
    note.goto = null;
    if (state.tab !== "project") return; // the user went on
    if (!row) return pjGone(key);
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "center" });
  }
  function noteDrop() {
    note.seq++; note.data = null; note.sig = ""; note.goto = null;
    errorBox($("le-notes"), "", "");
    noteRender();
  }
  section({ name: "notes", place: "project", find: true, load: noteLoad, drop: noteDrop }); // the count comes with the project

  // ---- Ideas: rounds, ideas and opinions. All of it is untrusted text: textContent only.
  // Cards are kept and updated in place, so that a refresh never takes an open form, a confirm, the focus
  // or an open "Reasons" away.
  var ID_LEVELS = { awake: ["Awake", 1], dream: ["Dream", 2], delirium: ["Delirium", 3] };
  var ID_STATUS = { new: "New", liked: "Liked", building: "Building", done: "Done", discarded: "Discarded" };
  var ID_VERDICTS = { for: ["For", "\u2713"], doubts: ["Doubts", "?"], against: ["Against", "\u2715"] };
  var idea = { data: null, sig: "", repo: "", status: "", level: "", clash: false, seq: 0, epoch: 0, error: null, cards: {}, rounds: {} };

  function idSay(text, urgent) {
    var box = $(urgent ? "idea-alert" : "idea-live");
    box.textContent = "";
    setTimeout(function () { box.textContent = text; }, 30);
  }
  function idAgent(a) { return a === "user" ? "You" : a; }
  // Fixed order: agents by id, the user last.
  function idOpinions(it) {
    return it.opinions.slice().sort(function (a, b) {
      return (a.agent === "user") - (b.agent === "user") || (a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0);
    });
  }
  function idMine(it) { return it.opinions.filter(function (o) { return o.agent === "user"; })[0] || null; }
  function idClashes(it) {
    var has = function (v) { return it.opinions.some(function (o) { return o.verdict === v; }); };
    return has("for") && has("against");
  }
  function idStatusMatch(it, status) { return status === "all" || (status ? it.status === status : it.status !== "discarded"); }
  function idOtherMatch(it) { return (!idea.level || it.level === idea.level) && (!idea.clash || idClashes(it)); }
  function idVerdict(v) {
    var d = ID_VERDICTS[v] || [v, "?"];
    return el("span", { class: "idea-verdict", "data-verdict": v }, el("span", { "aria-hidden": "true", text: d[1] }), el("span", { text: d[0] }));
  }
  // Removes first, then inserts: a node that stays is never moved, so it keeps the focus.
  function idPlace(parent, nodes) {
    Array.prototype.slice.call(parent.childNodes).forEach(function (n) { if (nodes.indexOf(n) === -1) parent.removeChild(n); });
    nodes.forEach(function (n, i) { if (parent.childNodes[i] !== n) parent.insertBefore(n, parent.childNodes[i] || null); });
  }

  function idWrite(c, method, path, body, done, failed) {
    if (c.busy) return false;
    c.busy = true; c.err.textContent = ""; idea.epoch++;
    agApi(method, path, body).then(function (row) {
      c.busy = false; idea.epoch++; idea.sig = "";
      done(row);
    }, function (e) {
      c.busy = false; idea.epoch++; idea.sig = "";
      var text = pjWriteError(e);
      failed(text);
      idSay(c.data.name + ": " + text, true);
      if (e.status === 404) idLoad();
    });
    return true;
  }
  function idReplace(row) {
    if (idea.data) idea.data.ideas = idea.data.ideas.map(function (x) { return x.id === row.id ? row : x; });
    if (idea.cards[row.id]) idea.cards[row.id].data = row;
  }
  function idSetStatus(c, status) {
    var before = c.data.status;
    if (status === before) return;
    var sent = idWrite(c, "PUT", "/api/ideas/" + c.id, { status: status }, function (row) {
      if (status === "discarded") c.prev = before;
      c.kept = true; // stays on screen until a filter changes, so that it can be undone
      idReplace(row);
      idRender();
      idSay(row.name + ": " + ID_STATUS[row.status] + ".");
    }, function (text) { c.select.value = c.data.status; c.err.textContent = "Not saved: " + text; });
    if (!sent) c.select.value = before;
  }

  function idCloseSub(c, back) {
    c.form = null; c.confirm = null;
    c.kept = true; // the focus returns to this card: a filter must not take it away here
    clear(c.sub);
    c.sub.hidden = true;
    c.opBtn.setAttribute("aria-expanded", "false");
    c.del.setAttribute("aria-expanded", "false");
    idRender();
    if (back && back.parentNode) back.focus();
  }
  function idOpenSub(c, node, opener) {
    c.form = null; c.confirm = null;
    clear(c.sub);
    c.sub.appendChild(node);
    c.sub.hidden = false;
    c.err.textContent = "";
    c.opBtn.setAttribute("aria-expanded", opener === c.opBtn ? "true" : "false");
    c.del.setAttribute("aria-expanded", opener === c.del ? "true" : "false");
  }

  function idAskDelete(c) {
    if (c.confirm) return c.confirm.keep.focus();
    if (c.form && c.form.dirty()) {
      c.form.err.textContent = "Save or cancel your opinion first.";
      c.form.reason.focus();
      return idSay(c.form.err.textContent, true);
    }
    var name = c.data.name;
    var yes = el("button", { type: "button", class: "danger", text: "Delete", "aria-label": "Delete " + name + " for good" });
    var keep = el("button", { type: "button", text: "Keep", "aria-label": "Keep " + name });
    var node = el("div", { role: "group", "aria-label": "Confirm deleting " + name },
      el("p", { text: "Delete this idea and its opinions? This cannot be undone. Discard keeps it." }), el("div", { class: "a-row" }, yes, keep));
    idOpenSub(c, node, c.del);
    c.confirm = { keep: keep };
    keep.addEventListener("click", function () { idCloseSub(c, c.del); });
    yes.addEventListener("click", function () {
      idWrite(c, "DELETE", "/api/ideas/" + c.id, {}, function () { idDeleted(c); }, function (text) { c.err.textContent = "Not deleted: " + text; });
    });
    keep.focus();
  }
  function idDeleted(c) {
    var shown = Array.prototype.slice.call($("idea-list").childNodes).reduce(function (all, sec) {
      return all.concat(Array.prototype.slice.call(sec.lastChild.childNodes));
    }, []);
    var at = shown.indexOf(c.node), near = shown[at + 1] || shown[at - 1];
    var act = document.activeElement, here = !act || act === document.body || c.node.contains(act);
    var name = c.data.name;
    delete idea.cards[c.id];
    if (idea.data) idea.data.ideas = idea.data.ideas.filter(function (x) { return x.id !== c.id; });
    idRender();
    var next = Object.keys(idea.cards).map(function (k) { return idea.cards[k]; }).filter(function (x) { return x.node === near; })[0];
    if (here) (next ? next.title : $("idea-status")).focus();
    idSay(name + " deleted.");
  }

  function idOpinionForm(c) {
    if (c.form) return c.form.reason.focus();
    var mine = idMine(c.data), name = c.data.name, key = "idea-op-" + c.id;
    var radios = Object.keys(ID_VERDICTS).map(function (v) {
      var input = el("input", { type: "radio", name: key, value: v });
      input.checked = !!mine && mine.verdict === v;
      return input;
    });
    var set = el("fieldset", null, el("legend", { text: "Verdict" }));
    radios.forEach(function (r) { set.appendChild(el("label", null, r, el("span", { text: ID_VERDICTS[r.value][0] }))); });
    var reason = el("textarea", { id: key, rows: "3", maxlength: "400", required: "", "aria-describedby": key + "-num" });
    reason.value = mine ? mine.reason : "";
    var num = el("span", { class: "r-num", id: key + "-num" });
    var err = el("p", { class: "idea-err", role: "alert" });
    var save = el("button", { type: "submit", class: "primary", text: "Save", "aria-label": "Save my opinion on " + name });
    var cancel = el("button", { type: "button", text: "Cancel", "aria-label": "Cancel my opinion on " + name });
    var row = el("div", { class: "a-row" }, save, cancel);
    var remove = null;
    if (mine) row.appendChild(remove = el("button", { type: "button", class: "danger", text: "Remove opinion", "aria-label": "Remove opinion on " + name }));
    var node = el("form", { "aria-label": "My opinion on " + name, novalidate: "" }, set,
      el("div", { class: "a-field r-field" }, el("label", { for: key, text: "Reason" }), reason, num), row, err);
    var count = function () { num.textContent = reason.value.length + " / 400"; };
    var chosen = function () { var r = radios.filter(function (x) { return x.checked; })[0]; return r ? r.value : ""; };
    var base = { verdict: mine ? mine.verdict : "", reason: reason.value };
    idOpenSub(c, node, c.opBtn);
    var form = c.form = { reason: reason, err: err, dirty: function () { return chosen() !== base.verdict || reason.value !== base.reason; } };
    var send = function (method, body, said) {
      idWrite(c, method, "/api/ideas/" + c.id + "/opinion", body, function (saved) {
        var act = document.activeElement, here = !act || act === document.body || node.contains(act);
        c.kept = true;
        idReplace(saved);
        idSay(said);
        if (c.form === form) idCloseSub(c, here ? c.opBtn : null); else idRender();
      }, function (text) { err.textContent = "Not saved: " + text; });
    };
    count();
    reason.addEventListener("input", function () { count(); reason.removeAttribute("aria-invalid"); err.textContent = ""; });
    node.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var verdict = chosen();
      if (!verdict) { err.textContent = "Choose a verdict."; return radios[0].focus(); }
      if (!reason.value.trim()) {
        err.textContent = "Write a reason.";
        reason.setAttribute("aria-invalid", "true");
        return reason.focus();
      }
      send("PUT", { verdict: verdict, reason: reason.value }, "Your opinion on " + name + " saved.");
    });
    cancel.addEventListener("click", function () { idCloseSub(c, c.opBtn); });
    if (remove) remove.addEventListener("click", function () { send("DELETE", {}, "Your opinion on " + name + " removed."); });
    (radios.filter(function (x) { return x.checked; })[0] || radios[0]).focus();
  }

  function idCard(id) {
    var c = { id: id, sig: "", kept: false, busy: false, form: null, confirm: null, prev: "new" };
    c.title = el("h5", { tabindex: "-1" });
    c.meta = el("div", { class: "idea-meta" });
    c.scene = el("p", { class: "idea-scene" });
    c.breaks = el("span"); c.seed = el("span");
    c.seedLine = el("p", { class: "idea-extra" }, el("b", { text: "Seed" }), c.seed);
    c.chips = el("ul", { class: "idea-chips", "aria-label": "Opinions" });
    c.summary = el("summary");
    c.reasons = el("ul", { class: "idea-reasons" });
    c.why = el("details", { class: "idea-why" }, c.summary, c.reasons);
    c.like = el("button", { type: "button" }, el("span", { "aria-hidden": "true" }), el("span", { text: " Like" }));
    c.discard = el("button", { type: "button", class: "idea-discard" });
    c.select = el("select");
    Object.keys(ID_STATUS).forEach(function (s) { c.select.appendChild(el("option", { value: s, text: ID_STATUS[s] })); });
    c.selName = el("span", { class: "sr" });
    c.opBtn = el("button", { type: "button", "aria-expanded": "false" });
    c.del = el("button", { type: "button", class: "idea-del", text: "Delete", "aria-expanded": "false" });
    c.sub = el("div", { class: "idea-sub", hidden: "" });
    c.err = el("p", { class: "idea-err" });
    c.node = el("article", { class: "idea-card" }, c.title, c.meta, c.scene,
      // The chips follow "Reasons", so that hiding them does not move the control that was pressed.
      el("p", { class: "idea-extra" }, el("b", { text: "Breaks the rule" }), c.breaks), c.seedLine, c.why, c.chips,
      el("div", { class: "idea-acts" }, el("div", { class: "idea-main" }, c.like, c.opBtn),
        el("div", { class: "idea-rest" }, el("label", null, c.selName, c.select), c.discard, c.del)),
      c.sub, c.err);
    c.why.addEventListener("toggle", function () { idChips(c); });
    c.like.addEventListener("click", function () { idSetStatus(c, c.data.status === "liked" ? "new" : "liked"); });
    c.discard.addEventListener("click", function () { idSetStatus(c, c.data.status === "discarded" ? c.prev : "discarded"); });
    c.select.addEventListener("change", function () { idSetStatus(c, c.select.value); });
    c.opBtn.addEventListener("click", function () { idOpinionForm(c); });
    c.del.addEventListener("click", function () { idAskDelete(c); });
    c.node.addEventListener("keydown", function (e) {
      if (e.key !== "Escape") return;
      if (c.confirm) { e.preventDefault(); idCloseSub(c, c.del); }
      else if (c.form && !c.form.dirty()) { e.preventDefault(); idCloseSub(c, c.opBtn); }
    });
    return c;
  }

  // Open reasons say what the chips say.
  function idChips(c) { c.chips.hidden = !!c.why.open && !c.why.hidden; }

  function idFill(c) {
    var it = c.data, sig = JSON.stringify(it);
    if (sig === c.sig) return;
    c.sig = sig;
    var name = it.name, mine = idMine(it), level = ID_LEVELS[it.level] || [it.level, 1];
    c.node.setAttribute("aria-label", name);
    c.node.setAttribute("data-status", it.status);
    c.title.textContent = name;
    clear(c.meta);
    var dots = el("span", { class: "idea-dots", "aria-hidden": "true" });
    [1, 2, 3].forEach(function (n) { dots.appendChild(el("i", { class: n <= level[1] ? "on" : "" })); });
    c.meta.appendChild(el("span", { class: "idea-level", "data-level": it.level }, dots, el("span", { text: level[0] })));
    if (it.status !== "new") {
      var pill = { liked: "badge idea-liked", building: "badge running", done: "badge done" }[it.status] || "";
      c.meta.appendChild(el("span", { class: pill, text: ID_STATUS[it.status] || it.status }));
    }
    if (idClashes(it)) c.meta.appendChild(el("span", { class: "idea-clashes" }, el("span", { "aria-hidden": "true", text: "\u21C4" }), el("span", { text: "They clash" })));
    c.meta.appendChild(el("span", { class: "mono", text: "I" + it.id }));
    c.scene.textContent = it.scene;
    c.breaks.textContent = it.breaks;
    c.seed.textContent = it.seed || "";
    c.seedLine.hidden = !it.seed;
    var opinions = idOpinions(it);
    clear(c.chips); clear(c.reasons);
    opinions.forEach(function (o) {
      c.chips.appendChild(el("li", { class: "idea-chip" }, el("span", { text: idAgent(o.agent) }), idVerdict(o.verdict)));
      c.reasons.appendChild(el("li", null, el("strong", { text: idAgent(o.agent) + " " }), idVerdict(o.verdict), el("p", { text: o.reason })));
    });
    if (!opinions.length) c.chips.appendChild(el("li", { class: "muted", text: "No opinions yet." }));
    if (!opinions.length && c.why.contains(document.activeElement)) c.title.focus();
    c.why.hidden = !opinions.length;
    idChips(c);
    clear(c.summary);
    c.summary.appendChild(el("span", { text: "Reasons (" + opinions.length + ")" }));
    c.summary.appendChild(el("span", { class: "sr", text: " for " + name }));
    var liked = it.status === "liked";
    // A focused button is not hidden under the user's hands.
    c.like.hidden = !(liked || it.status === "new") && document.activeElement !== c.like;
    c.like.setAttribute("aria-pressed", liked ? "true" : "false");
    c.like.setAttribute("aria-label", "Like " + name);
    c.like.firstChild.textContent = liked ? "\u2665" : "\u2661";
    c.discard.textContent = it.status === "discarded" ? "Restore" : "Discard";
    c.discard.setAttribute("aria-label", c.discard.textContent + " " + name);
    c.select.value = it.status;
    c.selName.textContent = "Status of " + name;
    c.opBtn.textContent = mine ? "Edit my opinion" : "Give my opinion";
    c.opBtn.setAttribute("aria-label", c.opBtn.textContent + " on " + name);
    c.del.setAttribute("aria-label", "Delete " + name);
  }

  function idRound(r, names) {
    var s = idea.rounds[r.id];
    if (!s) {
      s = idea.rounds[r.id] = { title: el("h4"), wish: el("p", { class: "idea-wish" }), when: el("p", { class: "idea-when" }), list: el("div") };
      s.node = el("section", { class: "idea-round" }, s.title, s.wish, s.when, s.list);
    }
    s.title.textContent = r.topic || "Round " + r.id;
    s.wish.textContent = r.wish ? "Wish: " + r.wish : "";
    s.wish.hidden = !r.wish;
    s.when.textContent = pjDay(r.created) + " \u00B7 " + (r.repo ? repoName(r.repo, names) : "All repos");
    s.when.setAttribute("title", r.repo || "");
    return s;
  }

  // by: how many ideas each status has. Discarded ones are left out, as in the list.
  function idCount(by) {
    var parts = Object.keys(ID_STATUS).filter(function (s) { return s !== "discarded" && by[s]; });
    secCount("ideas", parts.map(function (s) { return fmtNum(by[s]) + " " + ID_STATUS[s].toLowerCase(); }).join(", ") || "0");
  }
  function idRenderError() {
    var e = idea.error, box = $("idea-banner");
    if (!e) {
      var had = box.contains(document.activeElement);
      box.hidden = true;
      $("idea-err-title").textContent = ""; $("idea-err-text").textContent = "";
      if (had) $("idea-status").focus();
      return;
    }
    var said = serverText(e, idea.data ? "Could not refresh the ideas." : "Could not load the ideas."), title = said.title, text = said.text;
    if (idea.data) text += " The ideas below may be out of date.";
    box.hidden = false;
    // Only touched when it changes, so that a failing auto-refresh does not repeat itself.
    if ($("idea-err-title").textContent !== title || $("idea-err-text").getAttribute("data-raw") !== text) {
      $("idea-err-title").textContent = title;
      pjRich($("idea-err-text"), text).setAttribute("data-raw", text);
    }
  }

  // Returns how many ideas are on screen.
  function idRender() {
    idRenderError();
    $("idea-loading").hidden = !(!idea.data && !idea.error);
    if (!idea.data) return 0;
    var over = 0, hits = 0;
    var act = document.activeElement, rounds = {}, present = {};
    idea.data.rounds.forEach(function (r) { rounds[r.id] = r; });
    idea.data.ideas.forEach(function (it) {
      var c = idea.cards[it.id] || (idea.cards[it.id] = idCard(it.id));
      c.data = it;
      c.round = rounds[it.round_id] || c.round || { id: it.round_id, topic: "", repo: null, created: "" };
      present[it.id] = true;
    });
    var cards = Object.keys(idea.cards).map(function (k) { return idea.cards[k]; }), open = [];
    cards.forEach(function (c) {
      // Gone from the answer: kept only while an opinion is being written, so that the text is not lost.
      if (!present[c.id] && !c.form) return delete idea.cards[c.id];
      if (present[c.id] && c.gone) { c.gone = false; c.err.textContent = ""; }
      if (!present[c.id]) c.gone = true;
      if (!present[c.id]) c.err.textContent = "This idea is not in the list any more (deleted, or another repo is chosen). Copy your text if you need it.";
      var match = idStatusMatch(c.data, idea.status) && idOtherMatch(c.data);
      var found = searchFields(["I" + c.id, c.data.name, c.data.scene]);
      if (found && present[c.id]) hits++;
      if (((match || c.kept) && found) || c.form || c.confirm || c.node.contains(act)) open.push(c);
      else if (found) over++;
    });
    open.sort(function (a, b) {
      return String(b.round.created).localeCompare(String(a.round.created)) || b.round.id - a.round.id || a.id - b.id;
    });
    var names = baseCounts(idea.data.rounds.map(function (r) { return r.repo; })), sections = [], lists = [];
    open.forEach(function (c) {
      idFill(c);
      [c.like, c.opBtn, c.select, c.discard, c.del].forEach(agLock);
      var s = idRound(c.round, names), at = sections.indexOf(s);
      if (at === -1) { at = sections.push(s) - 1; lists.push([]); }
      lists[at].push(c.node);
    });
    idPlace($("idea-list"), sections.map(function (s) { return s.node; }));
    sections.forEach(function (s, i) { idPlace(s.list, lists[i]); });

    var scope = idea.data.ideas.filter(idOtherMatch), sel = $("idea-status");
    Array.prototype.slice.call(sel.getElementsByTagName("option")).forEach(function (o) {
      var v = o.getAttribute("value");
      var label = (v === "" ? "All but discarded" : v === "all" ? "All" : ID_STATUS[v]) + " (" + scope.filter(function (it) { return idStatusMatch(it, v); }).length + ")";
      if (o.textContent !== label) o.textContent = label;
    });
    $("idea-empty").hidden = !(!idea.data.ideas.length && !open.length);
    var nomatch = !!(idea.data.ideas.length && !open.length);
    if (!nomatch && $("idea-nomatch").contains(document.activeElement)) sel.focus();
    $("idea-nomatch").hidden = !nomatch;
    overNote("idea", page.q && open.length ? over : 0);
    secHits("ideas", hits);
    var by = {};
    idea.data.ideas.forEach(function (it) { by[it.status] = (by[it.status] || 0) + 1; });
    idCount(by);
    return open.length;
  }

  // A search has matches that the filters above the list leave out.
  function overNote(name, n) {
    if (!n && $(name + "-over").contains(document.activeElement)) $(name + "-status").focus();
    $(name + "-over").hidden = !n;
    $(name + "-over-text").textContent = n + (n === 1 ? " more matches" : " more match") + ", hidden by the filters above.";
  }

  // Another repo: cards without typed text go, and the list loads again.
  function idReset(repo) {
    Object.keys(idea.cards).forEach(function (k) {
      var c = idea.cards[k];
      c.kept = false;
      if (!c.form) delete idea.cards[k];
    });
    idea.seq++; idea.repo = repo; idea.data = null; idea.sig = ""; idea.error = null;
    idPlace($("idea-list"), []);
    $("idea-empty").hidden = $("idea-nomatch").hidden = true;
    overNote("idea", 0);
    idRender();
  }

  function idLoad() {
    var seq = ++idea.seq, epoch = idea.epoch, repo = idea.repo;
    if (!idea.data) idRender();
    return agApi("GET", "/api/ideas" + (repo ? "?project=" + encodeURIComponent(repo) : "")).then(function (d) {
      if (seq !== idea.seq) return;
      // A write started or ended while this request ran: the answer may be older than it.
      if (epoch !== idea.epoch) return idLoad();
      var next = { repos: (d && d.repos) || [], rounds: (d && d.rounds) || [], ideas: (d && d.ideas) || [] };
      var sig = JSON.stringify(next), same = sig === idea.sig && !idea.error;
      idea.data = next; idea.sig = sig; idea.error = null;
      stamp();
      if (!same) idRender();
    }).catch(function (e) {
      if (seq !== idea.seq) return;
      idea.error = e || new Error("Unknown error");
      idRender();
      secBad("ideas");
    });
  }
  section({ name: "ideas", place: "project", find: true, load: idLoad, drop: function () { idReset(page.repo); } }); // the count comes with the project

  $("idea-over-clear").addEventListener("click", function () { $("idea-clear").click(); });

  // A filter the user changes lets go of the cards that were only kept after an action.
  function idFilter(say) {
    Object.keys(idea.cards).forEach(function (k) { idea.cards[k].kept = false; });
    var n = idRender();
    if (say && idea.data) idSay(n === 1 ? "1 idea shown." : n + " ideas shown.");
  }
  $("idea-status").addEventListener("change", function () { idea.status = $("idea-status").value; idFilter(true); });
  $("idea-level").addEventListener("change", function () { idea.level = $("idea-level").value; idFilter(true); });
  $("idea-clash").addEventListener("click", function () {
    idea.clash = !idea.clash;
    $("idea-clash").setAttribute("aria-pressed", idea.clash ? "true" : "false");
    idFilter(true);
  });
  $("idea-clear").addEventListener("click", function () {
    idea.status = "all"; idea.level = ""; idea.clash = false;
    $("idea-status").value = "all"; $("idea-level").value = "";
    $("idea-clash").setAttribute("aria-pressed", "false");
    idFilter(true);
    $("idea-status").focus();
  });
  $("idea-retry").addEventListener("click", idLoad);

  // ---- Findings: defects the crew stored, of every kind. All of it is untrusted text: textContent only.
  // Rows are kept and updated in place, as the idea cards are.
  var FD_SEV = { critical: ["Critical", "critical"], high: ["High", "not_started"], medium: ["Medium", "running"], low: ["Low", "other"] };
  var FD_STATUS = { open: ["Open", "running"], fixed: ["Fixed", "stale"], verified: ["Verified", "done"], accepted: ["Accepted risk", "other"], false_positive: ["False positive", "off"] };
  var FD_KIND = { security: "Security", bug: "Bug", ui: "UI", a11y: "Accessibility", performance: "Performance", quality: "Quality", docs: "Docs", test: "Test" };
  var FD_ASK = { accepted: "Why accept this risk?", false_positive: "Why is this a false positive?" };
  var find = { data: null, sig: "", repo: "", repos: [], kind: "", severity: "", status: "todo", seq: 0, epoch: 0, error: null, rejected: false, retrying: false, retried: "", elsewhere: 0, cards: {} };

  function fdSay(text, urgent) {
    var box = $(urgent ? "find-alert" : "find-live");
    box.textContent = "";
    setTimeout(function () { box.textContent = text; }, 30);
  }
  function fdName(f) { return "F" + f.id; }
  function fdStatusMatch(f, s) { return s === "all" || (s === "todo" ? f.status === "open" || f.status === "fixed" : f.status === s); }
  // A crew older than the kinds sends none: all it stored is security.
  function fdKind(f) { return f.kind || "security"; }
  function fdScopeMatch(f) { return (!find.kind || fdKind(f) === find.kind) && (!find.severity || f.severity === find.severity); }
  // Open and critical or high: it is in Needs you, the others are in their line.
  function fdSerious(f) { return f.status === "open" && (f.severity === "critical" || f.severity === "high"); }
  // Where its card is. One that was just decided stays where it was: see fdLetGo.
  function fdNeeds(c) { return fdSerious(c.pin || c.data); }
  // The order of the server: open first, then by severity, then by id.
  // At the same status and severity, security goes first.
  function fdRank(c) {
    var f = c.pin || c.data;
    return (f.status === "open" ? 0 : 10) + Object.keys(FD_SEV).indexOf(f.severity) + (fdKind(f) === "security" ? 0 : 0.5);
  }
  function fdBadge(map, value, cls) {
    var d = map[value] || [value, "other"];
    return el("span", { class: "badge " + d[1] + (cls || ""), text: d[0] });
  }

  function fdRenderError() {
    var e = find.error, box = $("find-banner");
    // A rejected key is said once, under the header (roNote). There is nothing to retry.
    if (!e || e.status === 403) {
      var had = box.contains(document.activeElement);
      box.hidden = true;
      $("find-err-title").textContent = ""; $("find-err-text").textContent = "";
      find.retried = "";
      if (had) $("needs-h").focus();
      return;
    }
    var said = serverText(e, find.data ? "Could not refresh the findings." : "Could not load the findings."), title = said.title, text = said.text;
    if (find.data) text += " The findings shown may be out of date.";
    if (find.retried) text += " Tried again at " + find.retried + ".";
    box.hidden = false;
    // Only touched when it changes, so that a failing auto-refresh does not repeat itself.
    if ($("find-err-title").textContent !== title || $("find-err-text").getAttribute("data-raw") !== text) {
      $("find-err-title").textContent = title;
      pjRich($("find-err-text"), text).setAttribute("data-raw", text);
      fdSay(title + " " + text.split("`").join(""), true);
    }
  }

  // No write is possible while one runs, after the key was rejected, or for a finding that is gone.
  function fdBlocked(c) { return c.busy || find.rejected || c.gone; }
  function fdLock(c) {
    var set = function (b, off) { if (off) b.setAttribute("aria-disabled", "true"); else b.removeAttribute("aria-disabled"); };
    var blocked = fdBlocked(c), asks = c.data.status === "accepted" || c.data.status === "false_positive";
    ["fixed", "verified", "open", "accepted", "false_positive", "remove"].forEach(function (k) { set(c.btn[k], blocked); });
    set(c.btn.copy, c.busy);
    if (c.subBtns) { set(c.subBtns[0], blocked); set(c.subBtns[1], c.busy); }
    // The reason form has the one primary button while it is open.
    c.btn.copy.className = c.btn.verified.className = c.form ? "" : "primary";
    ["open", "accepted", "false_positive", "remove"].forEach(function (k) {
      if (k === "open" && !asks) c.btn[k].removeAttribute("aria-expanded");
      else c.btn[k].setAttribute("aria-expanded", c.openBy === k ? "true" : "false");
    });
  }

  // The answer to a write: the list is older than it until the next load.
  function fdWrite(c, method, body, done, failed) {
    if (c.busy) return;
    c.busy = true; c.err.textContent = ""; find.epoch++;
    c.copied.textContent = "Saving\u2026";
    fdLock(c);
    var settled = function () { c.busy = false; find.epoch++; find.sig = ""; c.copied.textContent = ""; fdLock(c); };
    agApi(method, "/api/findings/" + c.id, body).then(function (row) {
      settled();
      done(row);
    }, function (e) {
      settled();
      var text = e.status === 409 ? "This finding changed since you read it. It has been reloaded: read it again, then try again." : pjWriteError(e);
      if (e.status === 403) {
        text = "The editing key was rejected. Copy your text first, then use Open in the crew panel (SYSTEM section), or run crew server open.";
        find.rejected = true; find.error = e; roNote(); fdRender();
      }
      failed(text);
      fdSay(fdName(c.data) + ": " + text, true);
      if (e.status === 409 || e.status === 404) fdLoad();
    });
  }

  function fdSetStatus(c, status, reason) {
    if (fdBlocked(c)) return;
    var before = c.data, form = c.form, body = { rev: c.data.rev, status: status };
    if (reason !== undefined) body.reason = reason;
    fdWrite(c, "PUT", body, function (row) {
      var act = document.activeElement, here = !act || act === document.body || c.node.contains(act);
      c.data = row; c.shownRev = row.rev;
      // Stays where it is until a filter changes or the user leaves; a serious one that is open again needs the user at once.
      c.kept = true; c.pin = fdSerious(row) ? null : c.pin || before;
      if (find.data) find.data.findings = find.data.findings.map(function (x) { return x.id === row.id ? row : x; });
      // A reason still being typed for another action is not thrown away.
      if (c.form === form && c.form && (reason !== undefined || !c.form.reason.value.trim())) fdCloseSub(c, null);
      else if (c.confirm) fdCloseSub(c, null);
      else fdRender();
      act = document.activeElement;
      if (here && (!act || act === document.body || act.hidden || !c.node.contains(act))) c.row.focus();
      fdSay(fdName(row) + ": " + ((FD_STATUS[row.status] || [row.status])[0]) + ".");
    }, function (text) { c.err.textContent = "Not saved: " + text; });
  }

  function fdCloseSub(c, back) {
    c.form = null; c.confirm = null; c.openBy = null; c.subBtns = null;
    if (!c.gone) c.err.textContent = "";
    c.kept = true; // the focus returns to this row: a filter must not take it away here
    clear(c.sub);
    c.sub.hidden = true;
    fdRender();
    if (back) (back.hidden ? c.row : back).focus();
  }
  function fdOpenSub(c, node) {
    c.form = null; c.confirm = null; c.openBy = null; c.subBtns = null;
    if (!c.gone) c.err.textContent = "";
    clear(c.sub);
    c.sub.appendChild(node);
    c.sub.hidden = false;
  }

  function fdReasonForm(c, status) {
    if (fdBlocked(c)) return;
    var name = fdName(c.data);
    // Already open: what was typed stays, only the question changes.
    if (c.form) {
      c.form.ask(status);
      return c.form.reason.focus();
    }
    var key = "find-why-" + c.id, want = status;
    var reason = el("textarea", { id: key, rows: "3", maxlength: "400", required: "", "aria-describedby": key + "-num" });
    var num = el("span", { class: "r-num", id: key + "-num" });
    var label = el("label", { for: key });
    var err = el("p", { class: "find-err", role: "alert" });
    var save = el("button", { type: "submit", class: "primary" });
    var cancel = el("button", { type: "button", text: "Cancel", "aria-label": "Cancel the reason for " + name });
    var node = el("form", { novalidate: "" }, el("div", { class: "a-field r-field" }, label, reason, num), el("div", { class: "a-row" }, save, cancel), err);
    var ask = function (s) {
      want = s;
      label.textContent = FD_ASK[s];
      node.setAttribute("aria-label", FD_ASK[s] + " " + name);
      save.textContent = s === "accepted" ? "Accept risk" : "Mark false positive";
      save.setAttribute("aria-label", save.textContent + " for " + name);
      c.openBy = s;
      fdLock(c);
    };
    fdOpenSub(c, node);
    c.form = { reason: reason, ask: ask };
    c.subBtns = [save, cancel];
    ask(status);
    rlCounter(reason, num);
    reason.addEventListener("input", function () { rlCounter(reason, num); reason.removeAttribute("aria-invalid"); err.textContent = ""; });
    node.addEventListener("submit", function (e) {
      e.preventDefault();
      if (fdBlocked(c)) return;
      if (!reason.value.trim()) {
        err.textContent = "Write a reason.";
        reason.setAttribute("aria-invalid", "true");
        return reason.focus();
      }
      fdSetStatus(c, want, reason.value.trim());
    });
    cancel.addEventListener("click", function () { if (!c.busy) fdCloseSub(c, c.btn[want]); });
    reason.focus();
  }

  // An inline confirmation. o: { by, group, text, yes, yesLabel, cls, keepLabel, run }
  function fdAsk(c, o) {
    if (fdBlocked(c)) return;
    if (c.form && c.form.reason.value.trim()) {
      c.err.textContent = "Save or cancel your reason first.";
      c.form.reason.focus();
      return fdSay(c.err.textContent, true);
    }
    var note = "find-ask-" + c.id;
    var yes = el("button", { type: "button", class: o.cls, text: o.yes, "aria-label": o.yesLabel, "aria-describedby": note });
    var keep = el("button", { type: "button", text: "Keep", "aria-label": o.keepLabel, "aria-describedby": note });
    fdOpenSub(c, el("div", { role: "group", "aria-label": o.group },
      el("p", { id: note, text: o.text }),
      el("div", { class: "a-row" }, yes, keep)));
    c.confirm = { keep: keep };
    c.openBy = o.by; c.subBtns = [yes, keep];
    keep.addEventListener("click", function () { if (!c.busy) fdCloseSub(c, c.btn[o.by]); });
    yes.addEventListener("click", function () { if (!fdBlocked(c)) o.run(); });
    fdLock(c);
    keep.focus();
  }
  function fdAskRemove(c) {
    var name = fdName(c.data);
    fdAsk(c, { by: "remove", group: "Confirm removing " + name, cls: "danger", yes: "Remove", yesLabel: "Remove " + name + " for good", keepLabel: "Keep " + name,
      text: "Remove this finding for good? This cannot be undone. If it is not a real problem, False positive keeps it on record.",
      run: function () { fdWrite(c, "DELETE", { rev: c.data.rev }, function () { fdRemoved(c); }, function (text) { c.err.textContent = "Not removed: " + text; }); } });
  }
  // Reopening an accepted risk or a false positive drops the reason the user wrote.
  function fdReopen(c) {
    var name = fdName(c.data), status = c.data.status;
    if (status !== "accepted" && status !== "false_positive") return fdSetStatus(c, "open");
    fdAsk(c, { by: "open", group: "Confirm reopening " + name, cls: "", yes: "Reopen", yesLabel: "Reopen " + name + " and delete its reason", keepLabel: "Keep " + name + " as it is",
      text: "Reopen? The saved reason will be deleted.",
      run: function () { fdSetStatus(c, "open"); } });
  }
  function fdRemoved(c) {
    var needs = fdNeeds(c), next = needs ? pjNeighbor("o-F" + c.id) : "";
    var shown = Array.prototype.slice.call($("find-list").childNodes), at = shown.indexOf(c.node), near = at < 0 ? null : shown[at + 1] || shown[at - 1];
    var act = document.activeElement, here = !act || act === document.body || c.node.contains(act);
    var name = fdName(c.data);
    delete find.cards[c.id];
    if (find.data) find.data.findings = find.data.findings.filter(function (x) { return x.id !== c.id; });
    fdRender();
    var card = Object.keys(find.cards).map(function (k) { return find.cards[k]; }).filter(function (x) { return x.node === near; })[0];
    if (here && needs) pjFocus(next); else if (here) (card ? card.row : $("find-status")).focus();
    fdSay(name + " removed.");
  }

  function fdCard(id) {
    var c = { id: id, sig: "", shownRev: null, open: false, kept: false, pin: null, gone: false, busy: false, form: null, confirm: null, openBy: null, subBtns: null, btn: {} };
    var body = "find-body-" + id;
    c.row = el("button", { type: "button", class: "find-row", id: "find-row-" + id, "data-k": "o-F" + id, "aria-expanded": "false", "aria-controls": body });
    c.facts = el("dl", { class: "find-dl" });
    c.acts = el("div", { class: "find-acts" });
    c.sub = el("div", { class: "find-sub", hidden: "" });
    c.err = el("p", { class: "find-err" });
    c.copied = el("p", { class: "muted find-copied", role: "status" });
    c.body = el("div", { class: "find-body", id: body, hidden: "" }, c.facts, c.acts, c.sub, c.err, c.copied);
    c.stay = el("p", { class: "muted find-stay", hidden: "" });
    c.head = el("h3", { class: "find-h" }, c.row);
    // In Needs you, in the column where the other rows have their buttons.
    c.more = el("button", { type: "button", class: "p-sm find-more", "data-k": "d-F" + id, "aria-expanded": "false", "aria-controls": body, text: "Details" });
    c.node = el("li", { class: "find-item", "data-item": "F" + id }, el("span", { class: "n-type", text: "Finding" }), c.head, c.more, c.stay, c.body);
    var add = function (key, label, cls, fn) {
      var b = c.btn[key] = el("button", { type: "button", class: cls, text: label, "aria-label": label + " F" + id });
      b.addEventListener("click", fn);
      c.acts.appendChild(b);
    };
    add("copy", "Copy fix request", "primary", function () {
      if (c.busy) return;
      var ask = "Fix finding " + fdName(c.data) + " with the crew";
      cxCopyText(ask + "\nRepo: " + c.data.repo, c.btn.copy, c.copied,
        "Could not copy. In a chat in " + c.data.repo + ", ask: " + ask, "Copied. Paste it into a chat in that project.");
    });
    add("fixed", "Mark fixed", "", function () { fdSetStatus(c, "fixed"); });
    add("verified", "Mark verified", "", function () { fdSetStatus(c, "verified"); });
    add("open", "Reopen", "", function () { fdReopen(c); });
    add("accepted", "Accept risk", "", function () { fdReasonForm(c, "accepted"); });
    add("false_positive", "False positive", "", function () { fdReasonForm(c, "false_positive"); });
    add("remove", "Remove", "danger", function () { fdAskRemove(c); });
    [c.row, c.more].forEach(function (b) {
      b.addEventListener("click", function () {
        c.open = !c.open;
        if (c.open) c.kept = true;
        fdFill(c);
      });
    });
    // Esc closes a remove confirm, or a reason form with nothing typed.
    c.node.addEventListener("keydown", function (e) {
      if (e.key !== "Escape" || c.busy) return;
      if (c.confirm || (c.form && !c.form.reason.value.trim())) { e.preventDefault(); fdCloseSub(c, c.btn[c.openBy]); }
    });
    return c;
  }

  // Text is rebuilt only when it changes, so that a refresh keeps a selection.
  function fdFill(c) {
    var f = c.data, needs = fdNeeds(c), sig = JSON.stringify(f) + find.repo + needs;
    c.row.setAttribute("aria-expanded", c.open ? "true" : "false");
    c.row.setAttribute("tabindex", needs ? "-1" : "0"); // there Details does the same
    c.more.setAttribute("aria-expanded", c.open ? "true" : "false");
    c.more.setAttribute("aria-label", "Details of " + fdName(f) + ": " + (f.title || "(no title)"));
    c.body.hidden = !c.open;
    c.btn.copy.hidden = c.gone || f.status !== "open";
    c.btn.fixed.hidden = c.gone || f.status !== "open";
    c.btn.verified.hidden = c.gone || f.status !== "fixed";
    c.btn.open.hidden = c.gone || f.status === "open";
    c.btn.accepted.hidden = c.gone || f.status === "accepted";
    c.btn.false_positive.hidden = c.gone || f.status === "false_positive";
    c.btn.remove.hidden = c.gone;
    fdLock(c);
    if (c.shownRev && c.shownRev !== f.rev && (c.form || c.confirm) && !c.busy && !c.err.textContent) {
      c.err.textContent = "This finding changed. Read it again before you save.";
      fdSay(fdName(f) + ": " + c.err.textContent, true);
    }
    c.shownRev = f.rev;
    if (sig === c.sig) return;
    c.sig = sig;
    c.node.setAttribute("data-severity", f.severity);
    // Under the heading of the place, or under that of the line.
    c.head.setAttribute("aria-level", needs ? "3" : "4");
    c.stay.textContent = needs ? "Moves to Other findings when you leave this page." : "Stays here until you change a filter.";
    var where = f.path ? f.path + (f.line === null ? "" : ":" + f.line) : "No path";
    clear(c.row);
    // The spaces keep the parts apart in the name a screen reader reads.
    [el("span", { class: "find-chev", "aria-hidden": "true", text: "\u25B8" }),
      fdBadge(FD_SEV, f.severity, " find-sev"),
      el("span", { class: "find-id", text: fdName(f) }),
      el("span", { class: "find-title", text: f.title || "(no title)" }),
      el("span", { class: "badge other", text: FD_KIND[fdKind(f)] || fdKind(f) }),
      needs && f.status === "open" ? null : fdBadge(FD_STATUS, f.status),
      el("span", { class: "badge " + (f.reproduced ? "other" : "off"), text: f.reproduced ? "Reproduced" : "Suspected" }),
      f.reopened ? el("span", { class: "badge running", text: f.reopened > 1 ? "Reopened " + f.reopened + " times" : "Reopened" }) : null,
      el("span", { class: "find-path", text: where + (find.repo ? "" : " \u00B7 " + repoName(f.repo)) })
    ].forEach(function (n) { if (n) { c.row.appendChild(n); c.row.appendChild(document.createTextNode(" ")); } });
    clear(c.facts);
    var fact = function (label, value) {
      c.facts.appendChild(el("dt", { text: label }));
      c.facts.appendChild(el("dd", null, typeof value === "string" ? el("span", { text: value }) : value));
    };
    var steps = f.reproduction || [];
    if (f.reason) fact(f.status === "accepted" ? "Why accepted" : f.status === "false_positive" ? "Why false positive" : "Reason", f.reason);
    fact("Scenario", f.scenario || "Not given");
    fact("Steps to reproduce", steps.length ? el.apply(null, ["ol", null].concat(steps.map(function (s) { return el("li", { text: s }); }))) : "No steps recorded");
    fact("Proposed fix", f.fix || "Not given");
    // The row already names the kind: a category that only repeats it is left out.
    if (f.category !== fdKind(f)) fact("Category", f.category || "Not given");
    if (!find.repo) fact("Repo", f.repo || "Unknown");
    fact("Found by", f.found_by || "Unknown");
    var created = fmtTime(f.created);
    fact("Created", created);
    [["Updated", f.updated], ["Last seen", f.last_seen]].forEach(function (t) { if (t[1] && fmtTime(t[1]) !== created) fact(t[0], fmtTime(t[1])); });
  }

  // What is in the line, whatever its filters say.
  function fdRest() { return find.data.findings.filter(function (f) { return !fdNeeds(find.cards[f.id] || { data: f }); }); }
  function fdCount() {
    if (!agToken() || (find.rejected && !find.data)) { secCount("findings", "not shown"); return; }
    if (!find.data) return;
    var all = fdRest(), parts = Object.keys(FD_STATUS).map(function (s) {
      return [all.filter(function (f) { return f.status === s; }).length, FD_STATUS[s][0].toLowerCase()];
    }).filter(function (p) { return p[0]; });
    secCount("findings", parts.map(function (p) { return fmtNum(p[0]) + " " + p[1]; }).join(", ") || "0");
  }
  // Returns how many findings are on screen.
  function fdRender() {
    // After a rejected key the rows that were read stay, locked, with the text typed in them.
    var key = !!agToken() && !(find.rejected && !find.data);
    $("find-locked").hidden = key;
    $("find-main").hidden = !key;
    if (!key) { fdCount(); secHits("findings", 0); needsHead(); return 0; }
    fdRenderError();
    $("find-loading").hidden = !(!find.data && !find.error);
    var act = document.activeElement, list = $("find-list"), needs = $("n-findings"), present = {}, shown = [], serious = [], hits = 0, over = 0;
    var had = !!act && (list.contains(act) || needs.contains(act));
    var all = find.data ? find.data.findings : [];
    all.forEach(function (f) {
      var c = find.cards[f.id] || (find.cards[f.id] = fdCard(f.id));
      c.data = f;
      present[f.id] = true;
    });
    Object.keys(find.cards).forEach(function (k) {
      var c = find.cards[k], here = !!present[c.id];
      // Gone from the answer: kept while it is open or a reason is being typed.
      if (find.data && !here && !c.form && !c.open) return delete find.cards[k];
      if (find.data && here && c.gone) { c.gone = false; c.err.textContent = ""; }
      if (find.data && !here) {
        var first = !c.gone;
        c.gone = true;
        c.err.textContent = "This finding is not in the list any more (removed, or another repo is chosen). Copy your text if you need it.";
        if (first) fdSay(fdName(c.data) + ": " + c.err.textContent, true);
      }
      var f = c.data, found = searchFields([fdName(f), f.title, f.path, f.scenario, f.fix]), used = c.gone || c.form || c.confirm || (had && c.node.contains(act));
      if (fdNeeds(c)) {
        c.stay.hidden = fdSerious(f) || c.gone;
        if (found || used) serious.push(c);
        return;
      }
      var match = fdScopeMatch(f) && fdStatusMatch(f, find.status);
      if (!match && c.node.contains(act)) c.kept = true;
      c.stay.hidden = !(c.kept && !match && !c.gone && !c.form && !c.confirm);
      if (found && here) hits++;
      if (((match || c.kept) && found) || used) shown.push(c); else if (found) over++;
    });
    var order = function (a, b) { return fdRank(a) - fdRank(b) || a.id - b.id; };
    serious.sort(order);
    pj.need.findings = serious.map(function (c) { return "o-F" + c.id; });
    var top = needsCut("findings", serious, function (c) { return c.open || c.form || c.confirm || c.pin || c.gone || "F" + c.id === pj.hold || c.node.contains(act); });
    shown.sort(order);
    shown.forEach(function (c) { if (c.open) c.kept = true; });
    top.concat(shown).forEach(fdFill);
    var place = function (cards) { return cards.map(function (c) { return c.node; }); };
    idPlace(list, place(shown)); idPlace(needs, place(top));
    // A row that had to move lost the focus on the way.
    if (had && act !== document.activeElement && (list.contains(act) || needs.contains(act))) act.focus({ preventScroll: true });
    // A refresh that hides the focused button would drop the focus on the page.
    if (had && act.hidden) top.concat(shown).forEach(function (c) { if (c.node.contains(act)) c.row.focus(); });
    fdCount();
    if (find.data) secHits("findings", hits);
    needsHead();
    var there = (find.severity === "critical" || find.severity === "high") && (find.status === "todo" || find.status === "open");
    if (!there && document.activeElement === $("find-go")) $("find-severity").focus();
    $("find-there").hidden = !there;
    overNote("find", page.q && shown.length ? over : 0);
    if (!find.data) {
      $("find-empty").hidden = true; $("find-nomatch").hidden = true;
      return 0;
    }

    var rest = fdRest(), scope = rest.filter(fdScopeMatch);
    Array.prototype.forEach.call($("find-status").getElementsByTagName("option"), function (o) {
      var v = o.getAttribute("value");
      var label = (v === "todo" ? "Open and fixed" : v === "all" ? "All" : FD_STATUS[v][0]) + " (" + scope.filter(function (f) { return fdStatusMatch(f, v); }).length + ")";
      if (o.textContent !== label) o.textContent = label;
    });
    var none = !rest.length && !shown.length, nomatch = !!rest.length && !shown.length;
    $("find-none").textContent = all.length ? "No other findings." : find.repo ? "No findings stored for this repo." : "No findings stored yet.";
    $("find-how").hidden = !!all.length;
    $("find-empty").hidden = !none;
    if (!nomatch && $("find-nomatch").contains(document.activeElement)) $("find-status").focus();
    var todo = find.status === "todo" && !find.severity && !find.kind;
    $("find-nomatch-text").textContent = todo ? "No open or fixed findings." : "No finding matches these filters.";
    $("find-clear").textContent = todo ? "Show all" : "Clear filters";
    $("find-nomatch").hidden = !nomatch;
    return shown.length;
  }

  // Another repo: rows without typed text go, and the list loads again.
  function fdReset(repo) {
    Object.keys(find.cards).forEach(function (k) {
      var c = find.cards[k];
      c.open = false; c.kept = false; c.pin = null;
      if (!c.form) delete find.cards[k];
    });
    find.seq++; find.repo = repo; find.data = null; find.sig = ""; find.error = null; find.elsewhere = 0;
    idPlace($("find-list"), []); idPlace($("n-findings"), []);
  }
  // On a change of place, of repo and on Refresh: what was decided in Needs you goes to its line.
  function fdLetGo() {
    var any = false;
    Object.keys(find.cards).forEach(function (k) {
      var c = find.cards[k];
      if (!c.pin || !fdSerious(c.pin) || c.form || c.confirm || c.busy) return;
      c.pin = null; c.kept = c.open = false; any = true;
    });
    if (any) fdRender();
  }

  function fdLoad() {
    if (agPending) return Promise.resolve();
    var repo = page.repo;
    // Both would be refused every time: the key is read once, and a rejected one stays rejected.
    if (!agToken() || find.rejected) { fdRender(); return Promise.resolve(); }
    var seq = ++find.seq, epoch = find.epoch;
    if (!find.data) fdRender();
    return agApi("GET", "/api/findings?counts=1" + (repo ? "&project=" + encodeURIComponent(repo) : "")).then(function (d) {
      if (seq !== find.seq) return;
      // A write started or ended while this request ran: the answer may be older than it.
      if (epoch !== find.epoch) return fdLoad();
      var next = { repos: (d && d.repos) || [], findings: (d && d.findings) || [] };
      var sig = JSON.stringify(next), same = sig === find.sig && !find.error;
      find.data = next; find.sig = sig; find.error = null;
      find.elsewhere = (d && d.elsewhere && d.elsewhere.findings) || 0;
      find.repos = next.repos; // repos with findings, which the other lists may not name
      repoIndex(); repoOptions();
      stamp();
      if (!same) fdRender(); else { fdCount(); needsHead(); }
    }).catch(function (e) {
      if (seq !== find.seq) return;
      find.error = e || new Error("Unknown error");
      if (find.error.status === 403) { find.rejected = true; roNote(); }
      fdRender();
      if (find.error.status !== 403) secBad("findings");
    });
  }
  section({ name: "findings", place: "project", find: true }); // read with Needs you

  // A filter the user changes lets go of the rows that were only kept after an action or while open.
  function fdFilter(say) {
    Object.keys(find.cards).forEach(function (k) {
      var c = find.cards[k];
      if (fdNeeds(c)) return; // the filters are those of the line
      c.kept = false; c.pin = null;
      // An open row that the new filter leaves out closes.
      if (!c.form && !(fdScopeMatch(c.data) && fdStatusMatch(c.data, find.status))) c.open = false;
    });
    var n = fdRender();
    if (say && find.data) fdSay(n === 1 ? "1 finding shown." : n + " findings shown.");
  }
  $("find-kind").addEventListener("change", function () { find.kind = $("find-kind").value; fdFilter(true); });
  $("find-severity").addEventListener("change", function () { find.severity = $("find-severity").value; fdFilter(true); });
  $("find-status").addEventListener("change", function () { find.status = $("find-status").value; fdFilter(true); });
  $("find-clear").addEventListener("click", function () {
    find.status = "all"; find.severity = ""; find.kind = "";
    $("find-status").value = "all"; $("find-severity").value = ""; $("find-kind").value = "";
    fdFilter(true);
    $("find-status").focus();
  });
  $("find-over-clear").addEventListener("click", function () { $("find-clear").click(); });
  $("find-go").addEventListener("click", function () { $("needs-h").focus(); });
  $("find-retry").addEventListener("click", function () {
    var b = $("find-retry");
    if (find.retrying) return;
    find.retrying = true; find.rejected = false;
    b.textContent = "Retrying\u2026"; b.setAttribute("aria-disabled", "true");
    fdLoad().then(function () {
      find.retrying = false;
      b.textContent = "Retry"; b.removeAttribute("aria-disabled");
      if (find.error) { find.retried = new Date().toLocaleTimeString(); fdRenderError(); }
    });
  });

  // ---- Files: the images, video, audio and texts of one repo ----
  // Paths, names and texts come from the repo and are untrusted: textContent and property setters only.
  var AS_PAGE = 60, AS_FILE = "/api/assets/file/";
  var assets = { repo: "", type: "", folder: "", q: "", sort: "date", data: null, error: null, rejected: false, pages: 1, seq: 0, cards: {}, view: null, opener: null, timer: null, renew: null, peek: 0 };
  function asSrc(s) { return typeof s === "string" && s.indexOf(AS_FILE) === 0 ? s : ""; }
  function asName(path) { return String(path).split("/").pop(); }
  function asFolder(path) { var i = String(path).lastIndexOf("/"); return i < 0 ? "(root)" : String(path).slice(0, i); }
  function asRef(path) { return "@" + (/\s/.test(path) ? '"' + path + '"' : path); }
  // Only set when it changes, so that a live region does not repeat itself on auto refresh.
  function asText(id, text) { var n = $(id); if (n.textContent !== text) n.textContent = text; n.hidden = !text; }
  function asSay(text) { $(assets.view ? "as-dlg-status" : "as-status").textContent = text; }

  function asCopy(path, ref, button) {
    var text = ref ? asRef(path) : path;
    cxCopyText(text, button, $(assets.view ? "as-dlg-status" : "as-status"), "Could not copy. Copy it by hand: " + text, "Copied " + text);
  }
  function asOpenFolder(repo, path) {
    asSay("Opening the folder\u2026");
    agApi("POST", "/api/assets/folder", { repo: repo, path: path }).then(function () { asSay("Opened the folder of " + asName(path) + "."); }, function (e) {
      if (e.status === 403) { assets.rejected = true; roNote(); asRender(); }
      asSay("Could not open the folder: " + e.message);
    });
  }

  // The pages loaded so far, read again in order: "Show more" survives a refresh.
  function asPages() {
    var q = { repo: assets.repo, type: assets.type, folder: assets.folder, q: page.q || assets.q, sort: assets.sort }, items = [], seen = {}, left = assets.pages;
    function read(offset) {
      var p = new URLSearchParams();
      Object.keys(q).forEach(function (k) { if (q[k]) p.set(k, q[k]); });
      p.set("offset", offset); p.set("limit", AS_PAGE);
      return agApi("GET", "/api/assets?" + p.toString()).then(function (d) {
        var got = (d && d.items) || [];
        got.forEach(function (i) { if (i && typeof i.path === "string" && !seen["/" + i.path]) { seen["/" + i.path] = true; items.push(i); } });
        if (--left > 0 && got.length && offset + got.length < d.total) return read(offset + got.length);
        return { items: items, folders: (d && d.folders) || [], total: (d && d.total) || 0, hidden: (d && d.hidden) || 0, truncated: !!(d && d.truncated) };
      });
    }
    return read(0);
  }
  function asFetch() {
    if (!agToken() || assets.rejected || !assets.repo) { asRender(); return Promise.resolve(); }
    var seq = ++assets.seq;
    asRender();
    return asPages().then(function (d) {
      if (seq !== assets.seq) return;
      assets.data = d; assets.error = null;
      stamp();
      var failed = Object.keys(assets.cards).map(function (k) { return assets.cards[k]; }).filter(function (c) { return c.failed; });
      asRender();
      // A card that just got rebuilt loads by itself.
      failed.forEach(function (c) { if (assets.cards["/" + c.path] === c && !asPlaying(c)) c.retry(); });
    }, function (e) {
      if (seq !== assets.seq) return;
      assets.error = e || new Error("Unknown error");
      if (assets.error.status === 403) { assets.rejected = true; roNote(); }
      asRender();
    });
  }
  // "" also for a repo that the server lists no files of.
  function asRepo() { return page.repo && !repoOnly(page.repo) ? repoFolder(page.repo) : ""; }
  function asLoad() {
    assets.repo = asRepo();
    return asFetch();
  }
  function asDrop() {
    assets.seq++; assets.peek++;
    assets.repo = asRepo();
    assets.data = null; assets.error = null; assets.pages = 1; assets.folder = ""; $("as-folder").value = ""; $("as-status").textContent = "";
    asRender();
  }
  // "Search this project" takes the place of the own name filter while it has text.
  function asSearch() {
    clearTimeout(assets.timer);
    $("as-q-box").hidden = !!page.q;
    assets.seq++; assets.data = null; assets.pages = 1;
    asRender();
    if (page.q && !page.repo) return;
    if (page.q || secs.files.open) assets.timer = setTimeout(function () { if (page.ready && !page.down) asLoad(); }, page.q ? 250 : 0);
  }
  function asCount(total, newest) {
    var day = total && newest ? sxDay(newest) : "";
    secCount("files", fmtNum(total) + (day ? ", newest " + (/^(Today|Yesterday)$/.test(day) ? day.toLowerCase() : day) : ""));
  }
  // The count of the closed line. It reads the files of the repo, so it is asked for seldom.
  function asPeek() {
    var repo = page.repo, seq = ++assets.peek;
    if (!agToken() || assets.rejected) { secCount("files", "not shown"); return Promise.resolve(); }
    if (!repo || repoOnly(repo)) { secCount("files", repo ? "only " + repoOnly(repo) : "choose a repo"); return Promise.resolve(); }
    function here() { return seq === assets.peek && repo === page.repo && !secs.files.open; }
    return agApi("GET", "/api/assets?repo=" + encodeURIComponent(repoFolder(repo)) + "&sort=date&offset=0&limit=1").then(function (d) {
      if (here()) asCount((d && d.total) || 0, d && d.items && d.items[0] ? d.items[0].mtime : 0);
    }, function (e) {
      if (e.status === 403) { assets.rejected = true; roNote(); secCount("files", "not shown"); return; }
      if (here()) { if (e.code === "NO_GIT") secCount("files", "no git repository"); else secBad("files"); }
    });
  }
  function asFolders(folders) {
    var sel = $("as-folder"), list = folders.filter(Boolean);
    if (assets.folder && list.indexOf(assets.folder) < 0) list = list.concat(assets.folder);
    var sig = JSON.stringify(list);
    if (sel.getAttribute("data-sig") !== sig) {
      sel.setAttribute("data-sig", sig);
      clear(sel);
      sel.appendChild(el("option", { value: "", text: "All folders" }));
      list.forEach(function (f) { sel.appendChild(el("option", { value: f, text: f === "." ? "(root)" : f, title: f })); });
    }
    sel.value = assets.folder;
  }

  // An expired ticket makes a media element fail: the list is read once more for a new one.
  function asRenew() {
    if (!assets.renew) {
      var seq = assets.seq;
      assets.renew = asPages().then(function (d) {
        assets.renew = null;
        if (seq !== assets.seq) return;
        assets.data = d; asRender();
      }, function () { assets.renew = null; });
    }
    return assets.renew;
  }
  // Calls renewed() with a new src once; fail() when that one does not load either.
  function asWatch(media, path, renewed, fail) {
    var tried = false;
    function ok() { tried = false; }
    media.addEventListener("load", ok);
    media.addEventListener("loadedmetadata", ok);
    media.addEventListener("error", function () {
      if (tried) return fail();
      tried = true;
      asRenew().then(function () {
        var src = asSrc((asItem(path) || {}).src);
        if (src) renewed(src); else fail();
      });
    });
  }
  function asItem(path) {
    var items = assets.data ? assets.data.items : [];
    for (var i = 0; i < items.length; i++) if (items[i].path === path) return items[i];
    return null;
  }

  function asTextCard(c, box, rest) {
    var path = c.path, note = el("p", { class: "muted as-note", role: "status" }), pre = el("pre", { class: "as-pre", tabindex: "0", "aria-label": "Text of " + asName(path) });
    var name = asName(path), dot = name.lastIndexOf("."), label = el("span", { text: "Show text" });
    var button = el("button", { type: "button", class: "as-tile", "aria-expanded": "false", "aria-label": "Show text: " + name },
      el("span", { class: "as-ext", text: dot > 0 ? name.slice(dot + 1) : "txt", "aria-hidden": "true" }), label);
    pre.hidden = true; note.hidden = true;
    c.toggle = function () {
      c.open = !c.open;
      label.textContent = c.open ? "Hide text" : "Show text";
      button.setAttribute("aria-label", label.textContent + ": " + name);
      button.setAttribute("aria-expanded", c.open ? "true" : "false");
      pre.hidden = true; note.hidden = !c.open;
      if (!c.open) return;
      note.textContent = "Loading\u2026";
      agApi("GET", "/api/assets/text?repo=" + encodeURIComponent(assets.repo) + "&path=" + encodeURIComponent(path)).then(function (d) {
        if (!c.open) return;
        var text = String((d && d.text) || "");
        pre.textContent = text; pre.hidden = !text;
        note.textContent = d && d.cut ? "Cut: only the beginning of the file is shown." : text ? "" : "This file is empty.";
        note.hidden = !note.textContent;
      }, function (e) { if (c.open) note.textContent = "Could not load the text: " + e.message; });
    };
    button.addEventListener("click", function () { c.toggle(); });
    box.appendChild(button); rest.appendChild(note); rest.appendChild(pre);
  }
  function asCard(item) {
    var path = item.path, name = asName(path), src = asSrc(item.src), box = el("div", { class: "as-preview" });
    var c = { path: path, open: false, media: null, thumb: null, toggle: null, failed: false, retry: null }, rest = el("div", { class: "as-text" });
    var none = el("p", { class: "muted as-note", text: "No preview." });
    if (item.type === "text") asTextCard(c, box, rest);
    else if (!src || (item.type !== "image" && item.type !== "video" && item.type !== "audio")) box.appendChild(none);
    else {
      var media = c.media = item.type === "image" ? el("img", { alt: name, loading: "lazy", decoding: "async" })
        : el(item.type, { controls: "", preload: item.type === "video" ? "metadata" : "none", "aria-label": name });
      // A failed file leaves the message in its place, and stays hidden until a later try loads it.
      var show = function (ok) {
        c.failed = !ok;
        (c.thumb || media).hidden = !ok;
        quiet();
        none.textContent = ok ? "" : "Could not load this file.";
        none.hidden = ok;
      };
      asWatch(media, path, function (next) { media.src = next; }, function () { show(false); });
      media.addEventListener("load", function () { show(true); });
      media.addEventListener("loadedmetadata", function () { show(true); });
      c.retry = function () {
        var next = asSrc((asItem(path) || {}).src);
        if (!next) return;
        // A hidden element that loads lazily or not at all would never say that it works again.
        media.setAttribute(item.type === "image" ? "loading" : "preload", item.type === "image" ? "eager" : "metadata");
        media.src = next;
      };
      media.src = src;
      if (item.type === "image") {
        c.thumb = el("button", { type: "button", class: "as-thumb as-checker", "aria-label": "View full size: " + name }, media);
        c.thumb.addEventListener("click", function () { asShow(asItem(path) || item, c.thumb, assets.repo); });
        box.appendChild(c.thumb);
      } else box.appendChild(media);
      none.hidden = true;
      box.appendChild(none);
    }
    // The full-size view of an image has these two as well.
    function quiet() { more.forEach(function (b) { b.hidden = !!c.thumb && !c.failed; }); }
    function act(label, spoken, cls, run) {
      var b = el("button", { type: "button", class: cls, text: label, "aria-label": spoken + ": " + name });
      b.addEventListener("click", function () { run(b); });
      return b;
    }
    var more = [act("Copy path", "Copy path", "as-quiet", function (b) { asCopy(path, false, b); }),
      act("Folder", "Open folder", "as-quiet", function () { asOpenFolder(assets.repo, path); })];
    quiet();
    c.li = el("li", { class: "as-card panel" + (item.type === "image" ? "" : " as-wide") }, box,
      el("h4", { class: "as-name", text: name, title: path }),
      el("p", { class: "muted as-meta", text: [asFolder(path), fmtBytes(item.size), sxDate(item.mtime) ? sxDay(item.mtime) : ""].filter(Boolean).join(" \u00b7 ") }),
      rest,
      el("div", { class: "as-acts" },
        act("Copy @path", "Copy @path", "", function (b) { asCopy(path, true, b); }), more[0], more[1]));
    return c;
  }
  function asPlaying(c) { return !!c.media && c.media.paused === false && !c.media.ended; }
  // Taking a media element out of the page stops it, so the one that plays stays put and the others move around it.
  function asPlace(list, cards) {
    var nodes = cards.map(function (c) { return c.li; }), pin = null;
    cards.forEach(function (c) { if (!pin && asPlaying(c) && c.li.parentNode === list) pin = c.li; });
    if (pin) {
      Array.prototype.slice.call(list.childNodes).forEach(function (n) { if (nodes.indexOf(n) === -1) list.removeChild(n); });
      var at = nodes.indexOf(pin);
      for (var i = 0; i < at; i++) if (list.childNodes[i] !== nodes[i]) list.insertBefore(nodes[i], list.childNodes[i]);
      while (list.childNodes[at] !== pin) list.appendChild(list.childNodes[at]);
    }
    idPlace(list, nodes);
  }
  function asRenderList(items) {
    var list = $("as-list"), had = document.activeElement, inside = !!had && list.contains(had), next = {};
    var cards = items.map(function (item) {
      var key = "/" + item.path, sig = [item.type, item.size, item.mtime, !!asSrc(item.src)].join("|"), old = assets.cards[key];
      var c = old && (old.sig === sig || asPlaying(old)) ? old : asCard(item);
      if (c !== old) { c.sig = sig; if (old && old.open && c.toggle) c.toggle(); }
      next[key] = c;
      return c;
    });
    assets.cards = next;
    asPlace(list, cards);
    if (inside && document.activeElement !== had) {
      if (list.contains(had)) had.focus({ preventScroll: true }); else $("as-q").focus();
    }
  }
  function asRender() {
    var key = !!agToken() && !assets.rejected;
    $("as-locked").hidden = key;
    $("as-choose").hidden = !key || !!assets.repo;
    $("as-main").hidden = !key || !assets.repo;
    if (!key) { secCount("files", "not shown"); secHits("files", 0); return; }
    if (!assets.repo) {
      asRenderList([]);
      var only = repoOnly(page.repo), choose = $("as-choose");
      if (!page.repo || only) secHits("files", 0);
      if (only) {
        secCount("files", "only " + only);
        if (choose.getAttribute("data-sig") !== only) { choose.setAttribute("data-sig", only); clear(choose); choose.appendChild(el("p", { class: "muted n-state", text: repoOnlyText(only) })); }
        return;
      }
      if (page.repo) return; // not asked for yet
      secCount("files", "choose a repo");
      repoChoice($("as-choose"), "Files belong to one repo. Choose one:", function () { $("as-type").focus(); });
      return;
    }
    var e = assets.error, noGit = !!e && e.code === "NO_GIT";
    var d = noGit ? null : assets.data, failed = !!e && !noGit, filtered = !!(assets.type || assets.folder || assets.q || page.q);
    $("as-banner").hidden = !failed;
    if (!failed && (d || noGit)) secHits("files", d ? d.total : 0);
    if (failed) secBad("files"); else if (noGit) secCount("files", "no git repository");
    else if (d && !filtered && assets.sort === "date") asCount(d.total, d.items[0] && d.items[0].mtime);
    else if (d) secOk("files");
    asText("as-err-title", failed ? (d ? "Could not refresh the files." : "Could not load the files.") : "");
    asText("as-err-text", failed ? (e.status ? e.message : "The dashboard server did not answer.") + (d ? " The list below may be out of date." : "") : "");
    asText("as-nogit", noGit ? "This folder needs a git repository: files are listed from git." : "");
    asText("as-loading", !d && !e ? "Loading files\u2026" : "");
    asText("as-none", d && !d.total && !filtered ? "No images, video, audio or texts in this repo." : "");
    $("as-nomatch").hidden = !(d && !d.total && filtered);
    asText("as-truncated", d && d.truncated ? "This list is incomplete: only the first 5,000 files are listed." : "");
    asText("as-hidden", d && d.hidden ? fmtNum(d.hidden) + " not shown: possible secrets or linked files." : "");
    asText("as-count", d && d.items.length < d.total ? "Showing " + fmtNum(d.items.length) + " of " + fmtNum(d.total) : "");
    $("as-more").hidden = !(d && d.items.length < d.total);
    if (d) asFolders(d.folders);
    asRenderList(d ? d.items : []);
    if (assets.view) asNav();
  }

  // A change of filter starts at the first page again.
  function asQuery(change) {
    Object.keys(change).forEach(function (k) { assets[k] = change[k]; });
    assets.pages = 1; assets.error = null;
    return asFetch();
  }

  // Full-size dialog: the images of the list, or the one image a link asked for.
  function asImages() { return (assets.data ? assets.data.items : []).filter(function (i) { return i.type === "image" && asSrc(i.src); }); }
  function asViewIndex() {
    var images = asImages();
    for (var i = 0; i < images.length; i++) if (images[i].path === assets.view.path && assets.view.repo && sxNorm(assets.view.repo) === sxNorm(assets.repo)) return i;
    return -1;
  }
  function asDraw(item, repo) {
    var path = typeof item.path === "string" ? item.path : "", name = String(item.name || asName(path)), src = asSrc(item.src);
    assets.view = { path: path, repo: repo, name: name };
    $("as-dlg-title").textContent = name;
    $("as-dlg-status").textContent = "";
    var box = $("as-dlg-box");
    clear(box);
    if (src) {
      var img = el("img", { alt: name, class: "as-full" }), view = assets.view;
      asWatch(img, path, function (next) { if (assets.view === view) img.src = next; }, function () { if (assets.view === view) { img.hidden = true; $("as-dlg-status").textContent = "Could not load this image."; } });
      img.src = src;
      box.appendChild(img);
    } else box.appendChild(el("p", { class: "muted", text: "No preview." }));
    $("as-dlg-copy").hidden = $("as-dlg-ref").hidden = !path;
    $("as-dlg-folder").hidden = !path || !repo;
    asNav();
  }
  function asNav() {
    var i = asViewIndex(), n = asImages().length;
    ["as-prev", "as-next"].forEach(function (id, k) {
      var b = $(id);
      b.hidden = i < 0 || n < 2;
      b.setAttribute("aria-disabled", (k ? i >= n - 1 : i <= 0) ? "true" : "false");
    });
  }
  function asStep(by) {
    var i = asViewIndex(), next = i < 0 ? null : asImages()[i + by];
    if (next) asDraw(next, assets.repo);
  }
  function asShow(item, opener, repo) {
    assets.opener = { path: item.path, node: opener };
    asDraw(item, repo);
    var dlg = $("as-dialog");
    if (!dlg.open) dlg.showModal();
    $($("as-dlg-ref").hidden ? "as-close" : "as-dlg-ref").focus();
  }
  $("as-dialog").addEventListener("close", function () {
    if (!assets.view) return;
    // Back to what opened it; its card may have been rebuilt since.
    var card = assets.opener && assets.cards["/" + assets.opener.path], back = card && card.thumb && !card.failed ? card.thumb : assets.opener && assets.opener.node;
    assets.view = null;
    clear($("as-dlg-box"));
    if (back) back.focus();
  });
  $("as-dialog").addEventListener("keydown", function (e) {
    if (e.key === "ArrowLeft") asStep(-1); else if (e.key === "ArrowRight") asStep(1); else return;
    e.preventDefault();
  });
  $("as-close").addEventListener("click", function () { $("as-dialog").close(); });
  $("as-prev").addEventListener("click", function () { asStep(-1); });
  $("as-next").addEventListener("click", function () { asStep(1); });
  $("as-dlg-copy").addEventListener("click", function () { asCopy(assets.view.path, false, $("as-dlg-copy")); });
  $("as-dlg-ref").addEventListener("click", function () { asCopy(assets.view.path, true, $("as-dlg-ref")); });
  $("as-dlg-folder").addEventListener("click", function () { asOpenFolder(assets.view.repo, assets.view.path); });

  $("as-type").addEventListener("change", function () { asQuery({ type: $("as-type").value }); });
  $("as-folder").addEventListener("change", function () { asQuery({ folder: $("as-folder").value }); });
  $("as-sort").addEventListener("change", function () { asQuery({ sort: $("as-sort").value }); });
  $("as-q").addEventListener("input", function () {
    clearTimeout(assets.timer);
    assets.timer = setTimeout(function () { asQuery({ q: $("as-q").value.trim() }); }, 250);
  });
  $("as-clear").addEventListener("click", function () {
    clearTimeout(assets.timer);
    $("as-type").value = ""; $("as-folder").value = ""; $("as-q").value = "";
    $("as-q").focus();
    asQuery({ type: "", folder: "", q: "" });
  });
  $("as-more").addEventListener("click", function () { assets.pages++; asFetch(); });
  $("as-retry").addEventListener("click", function () { assets.error = null; asLoad(); });

  // A player left behind on a hidden section has no control to stop it.
  function asPause() { Object.keys(assets.cards).forEach(function (k) { var m = assets.cards[k].media; if (m && m.pause) m.pause(); }); }
  section({ name: "files", place: "project", find: true, late: true, load: asLoad, peek: asPeek, shut: asPause, drop: asDrop });

  // What a one-time link asked to see: the image at once, then the files of its repo behind it.
  function asOpenLink(open) {
    // No repo: one the page does not list, so only the image itself can be shown.
    var repo = typeof open.repo === "string" ? open.repo : "";
    pjSearch("");
    secSet(secs.files, true);
    showPlace("project");
    asShow(open, $("ln-files"), repo);
    return loadProjects().then(function (ok) {
      var key = repoKey(repo);
      // A repo that is not in the list leaves the one in the header alone.
      if (key && key !== page.repo) return setRepo(key);
      if (ok) return loadPlace(false, false);
    });
  }

  // WAI-ARIA tabs: roving tabindex, arrow keys, Home/End. Activation follows focus.
  var TABS = ["project", "chats", "crew"];
  function showPlace(name) {
    if (name !== state.tab) Object.keys(secs).forEach(function (k) { if (secs[k].place === state.tab && secs[k].shut) secs[k].shut(); });
    state.tab = name;
    TABS.forEach(function (n) {
      var on = n === name, tab = $("tab-" + n);
      tab.setAttribute("aria-selected", on ? "true" : "false");
      tab.tabIndex = on ? 0 : -1;
      $("view-" + n).hidden = !on;
    });
  }
  function selectTab(name, focus) {
    showPlace(name);
    if (focus) $("tab-" + name).focus();
    return reload();
  }
  TABS.forEach(function (n, i) {
    $("tab-" + n).addEventListener("click", function () { if (state.tab !== n) selectTab(n, false); });
    $("tab-" + n).addEventListener("keydown", function (e) {
      var j = null;
      if (e.key === "ArrowRight") j = (i + 1) % TABS.length;
      else if (e.key === "ArrowLeft") j = (i + TABS.length - 1) % TABS.length;
      else if (e.key === "Home") j = 0;
      else if (e.key === "End") j = TABS.length - 1;
      if (j === null) return;
      e.preventDefault(); selectTab(TABS[j], true);
    });
  });

  $("refresh").addEventListener("click", function () {
    page.say = true; $("updated-said").textContent = "";
    checkVersion();
    refresh().then(function () { page.say = false; });
  });
  $("auto").addEventListener("change", function (e) { setAuto(e.target.checked); });
  $("repo").addEventListener("change", function () { setRepo($("repo").value); });
  // What was read for the old time goes at once, as with another repo.
  $("since").addEventListener("change", function () {
    ["runs", "day", "models", "retries", "agents"].forEach(function (k) { secs[k].counted = null; secCount(k, ""); secs[k].drop(); });
    reload();
  });
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) return;
    checkVersion();
    if (state.timer) refresh(true);
  });
  setAuto($("auto").checked);
  // Whether the keyboard was used last. Some browsers also show the ring of what a script gives the focus after a click.
  document.addEventListener("keydown", function () { document.documentElement.setAttribute("data-keys", ""); }, true);
  document.addEventListener("pointerdown", function () { document.documentElement.removeAttribute("data-keys"); }, true);
  // A link pasted into an open tab changes only the fragment: no new page load.
  window.addEventListener("hashchange", function () { agUseCode(agTakeCode()); });
  checkVersion();
  if (!agPending) refresh(); // otherwise the redeem loads the place
})();
