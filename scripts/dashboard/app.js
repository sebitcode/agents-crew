"use strict";
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var state = { tab: "overview", session: null, timer: null, running: false, pending: false, seq: 0, ingestError: false, limit: 50 };
  var STEP = 50, MAX_LIMIT = 1000;
  var RANGE = { "24h": "last 24h", "7d": "last 7 days", "30d": "last 30 days", all: "all time (max 1 year)" };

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
  function trunc(t, n) { t = String(t); return t.length > n ? t.slice(0, n - 1) + "…" : t; }
  function rangeLabel() { return RANGE[$("since").value] || RANGE["7d"]; }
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
  function snap() { return { since: sinceValue(), repo: $("repo").value }; }
  function query(extra, sn) {
    sn = sn || snap();
    var p = new URLSearchParams();
    if (sn.since) p.set("since", sn.since);
    if (sn.repo) p.set("repo", sn.repo);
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

  function renderKpis(s) {
    var known = s.cost_known_runs || 0, unknown = s.cost_unknown_runs || 0;
    var hasCost = known > 0;
    var items = [
      ["Sessions", fmtNum(s.sessions)], ["Dispatches", fmtNum(s.dispatches)], ["Done", fmtNum(s.done)],
      ["Blocked", fmtNum(s.blocked)], ["Running", fmtNum(s.running)], ["Stale", fmtNum(s.stale)], ["Not started", fmtNum(s.not_started)], ["Tokens", fmtTokens(s.tokens)],
      ["Total time", fmtDur(s.duration_ms)],
      ["Cost", hasCost ? fmtUsd(s.cost_usd) : "–", function (box) {
        if (unknown > 0) box.appendChild(el("dd", { class: "kpi-note", text: "cost known for " + known + " of " + (known + unknown) + " runs" }));
        var b = s.budget;
        if (b) {
          var w = b.warn_at || 0.8;
          if (b.daily_usd) box.appendChild(budgetBar("Today", b.today_usd || 0, b.daily_usd, w));
          if (b.session_usd) box.appendChild(budgetBar("Latest session", b.session_spent_usd || 0, b.session_usd, w));
        }
      }],
      ["Savings vs all-opus", hasCost ? fmtUsd(s.savings_usd) : "–"],
      ["Retries", fmtNum(s.retries)], ["Escalations", fmtNum(s.escalations)]
    ];
    var dl = $("kpis"); clear(dl);
    items.forEach(function (i) {
      var box = el("div", { class: i[2] ? "kpi wide" : "kpi" }, el("dt", { text: i[0] }), el("dd", { text: i[1] }));
      if (i[2]) i[2](box);
      dl.appendChild(box);
    });
  }

  function barChart(rows, key, cls, label, fmt) {
    var W = 720, H = 140, padL = 40, padB = 20, padT = 8;
    var max = Math.max.apply(null, rows.map(function (r) { return Number(r[key]) || 0; }).concat([1]));
    var s = svg("svg", { "class": "chart", viewBox: "0 0 " + W + " " + H, role: "img",
      "aria-label": label + " per day, " + rows.length + " days; values in the table below the chart." });
    var plotW = W - padL - 8, plotH = H - padB - padT;
    s.appendChild(svg("line", { x1: padL, y1: padT + plotH, x2: W - 8, y2: padT + plotH }));
    var top = svg("text", { x: padL - 4, y: padT + 8, "text-anchor": "end" }); top.textContent = fmt(max); s.appendChild(top);
    var zero = svg("text", { x: padL - 4, y: padT + plotH, "text-anchor": "end" }); zero.textContent = "0"; s.appendChild(zero);
    var slot = plotW / Math.max(rows.length, 1), bw = Math.max(2, Math.min(28, slot * 0.7));
    var every = Math.ceil(rows.length / 8);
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
  function renderDaily(rows) {
    var box = $("charts"), t = $("daily-table");
    clear(box); clear(t);
    $("h-daily").textContent = "Daily activity (" + rangeLabel() + ", local time)";
    if (!rows.length) { box.appendChild(el("p", { class: "state", text: "No daily data in the " + rangeLabel() + "." })); return; }
    box.appendChild(barChart(rows, "dispatches", "bar-d", "Dispatches", fmtNum));
    box.appendChild(barChart(rows, "tokens", "bar-t", "Tokens", fmtTokens));
    head(t, [["Day"], ["Dispatches", "num"], ["Tokens", "num"]]);
    var tb = el("tbody");
    rows.forEach(function (r) {
      tb.appendChild(el("tr", null, cell(r.day), cell(fmtNum(r.dispatches), "num"), cell(fmtNum(r.tokens), "num")));
    });
    t.appendChild(tb);
  }

  function renderRoles(rows) {
    var t = $("role-table"); clear(t);
    head(t, [["Role"], ["Runs", "num"], ["Done", "num"], ["Blocked", "num"], ["Tokens", "num"], ["Cost", "num"], ["Avg", "num"], ["Share"]]);
    var total = rows.reduce(function (a, r) { return a + (r.runs || 0); }, 0) || 1;
    var tb = el("tbody");
    rows.forEach(function (r) {
      tb.appendChild(el("tr", null, cell(r.role || "(none)"), cell(fmtNum(r.runs), "num"), cell(fmtNum(r.done), "num"),
        cell(fmtNum(r.blocked), "num"), cell(fmtTokens(r.tokens), "num"), cell(fmtUsd(r.cost_usd), "num"), cell(fmtDur(r.avg_ms), "num"), share(100 * r.runs / total)));
    });
    t.appendChild(tb);
  }
  function renderModels(rows) {
    var t = $("model-table"); clear(t);
    head(t, [["Model"], ["Runs", "num"], ["Tokens", "num"], ["Cost", "num"], ["Avg", "num"], ["Share"]]);
    var total = rows.reduce(function (a, r) { return a + (r.runs || 0); }, 0) || 1;
    var tb = el("tbody");
    rows.forEach(function (r) {
      var names = Array.isArray(r.resolved) ? r.resolved.filter(Boolean).join(", ") : "";
      var mc = el("td", null, el("span", { text: r.model }));
      if (names) mc.appendChild(el("span", { class: "sub", text: names }));
      tb.appendChild(el("tr", null, mc, cell(fmtNum(r.runs), "num"), cell(fmtTokens(r.tokens), "num"), cell(fmtUsd(r.cost_usd), "num"),
        cell(fmtDur(r.avg_ms), "num"), share(100 * r.runs / total)));
    });
    t.appendChild(tb);
  }

  function renderSessions(rows) {
    var t = $("session-table"); clear(t);
    updateMore(rows.length);
    if (!rows.length) { t.appendChild(el("caption", { text: "No sessions in this range." })); return; }
    head(t, [["Session"], ["Repo"], ["Dispatches", "num"], ["Tokens", "num"], ["Cost", "num"]]);
    var names = baseCounts(rows.map(function (r) { return r.repo; }));
    var tb = el("tbody");
    rows.forEach(function (r) {
      var btn = el("button", { type: "button", class: "link", "aria-controls": "detail",
        "aria-pressed": r.id === state.session ? "true" : "false", title: "Session " + r.id,
        "aria-label": "Show dispatches of session started " + fmtTime(r.started) + (r.first_task ? ": " + trunc(r.first_task, 60) : "") + " (" + r.id + ")",
        text: fmtTime(r.started) });
      btn.addEventListener("click", function () {
        state.session = r.id; renderSessionsSelection();
        loadDetail(snap()).catch(function (e) { showError(e && e.message ? e.message : "Unknown error"); });
      });
      var first = el("td", null, btn);
      if (r.first_task) first.appendChild(el("span", { class: "sub", title: r.first_task, text: trunc(r.first_task, 80) }));
      var tr = el("tr", r.id === state.session ? { class: "sel", "data-id": r.id } : { "data-id": r.id }, first,
        cell(repoName(r.repo, names)), cell(fmtNum(r.dispatches), "num"), cell(fmtTokens(r.tokens), "num"), cell(fmtUsd(r.cost_usd), "num"));
      tr.cells[1].title = r.repo || "";
      tb.appendChild(tr);
    });
    t.appendChild(tb);
  }
  // "Show more" raises the sessions limit by STEP, up to MAX_LIMIT.
  function updateMore(count) {
    var b = $("more"), more = count >= state.limit && state.limit < MAX_LIMIT;
    if (!more && !b.hidden && document.activeElement === b) $("session-scroll").focus();
    b.hidden = !more;
  }
  function renderSessionsSelection() {
    var rows = $("session-table").querySelectorAll("tbody tr");
    for (var i = 0; i < rows.length; i++) {
      var on = rows[i].getAttribute("data-id") === state.session;
      rows[i].className = on ? "sel" : "";
      rows[i].querySelector("button").setAttribute("aria-pressed", on ? "true" : "false");
    }
  }

  function loadDetail(sn) {
    var box = $("detail"), body = $("detail-body");
    if (!state.session) { box.hidden = true; return Promise.resolve(); }
    box.hidden = false;
    var sid = state.session;
    return get("/api/dispatches", { session: sid, limit: 200 }, sn).then(function (rows) {
      if (state.session !== sid) return;
      clear(body);
      body.appendChild(el("p", { class: "muted mono", text: "Session " + sid }));
      if (!rows.length) { body.appendChild(el("p", { class: "state", text: "No dispatches recorded for this session." })); return; }
      var t = el("table");
      head(t, [["Time"], ["Role"], ["Model"], ["Effort"], ["Status"], ["Duration", "num"], ["Tokens", "num"], ["Cost", "num"], ["Task"]]);
      var tb = el("tbody");
      rows.forEach(function (r) {
        var task = el("td", { class: "task", text: r.task || "–" });
        if (r.status === "blocked" && r.reason) task.appendChild(el("span", { class: "reason", text: "Reason: " + r.reason }));
        var time = cell(fmtTime(r.ts));
        if (r.id) time.appendChild(el("span", { class: "sub mono", title: r.id, text: "#" + shortId(r.id) }));
        var st = el("td", null, badge(r.status));
        if (r.retry_of) st.appendChild(el("span", { class: "sub", title: r.retry_of, text: "↻ retry of #" + shortId(r.retry_of) }));
        if (r.escalated) st.appendChild(el("span", { class: "sub", text: "▲ escalated" }));
        tb.appendChild(el("tr", null, time, cell(r.role || "–"), cell(r.resolved_model || r.model || "inherit"),
          cell(r.effort || "–"), st, cell(fmtDur(r.duration_ms), "num"), cell(fmtTokens(r.tokens), "num"), cell(fmtUsd(r.cost_usd), "num"), task));
      });
      t.appendChild(tb);
      body.appendChild(el("div", { class: "scroll", tabindex: "0", role: "region", "aria-label": "Session dispatches table" }, t));
    });
  }

  function stepLabel(st) {
    var n = el("span", { class: "step" }, el("span", { text: (st.model || "inherit") + "/" + (st.effort || "–") }), badge(st.status));
    if (st.cost_usd !== null && st.cost_usd !== undefined) n.appendChild(el("span", { class: "muted", text: fmtUsd(st.cost_usd) }));
    return n;
  }
  function renderChains(rows) {
    var box = $("chains"); clear(box);
    if (!rows.length) { box.appendChild(el("p", { class: "state", text: "No retry chains in this range." })); return; }
    var ol = el("ol", { class: "chains", "aria-label": "Latest retry chains" });
    rows.forEach(function (c) {
      var li = el("li", null, el("strong", { text: (c.role || "(none)") + ": " }));
      c.steps.forEach(function (st, i) {
        if (i) li.appendChild(el("span", { class: "arrow", text: " → ", "aria-label": "then" }));
        li.appendChild(stepLabel(st));
      });
      ol.appendChild(li);
    });
    box.appendChild(ol);
  }

  function showError(msg) {
    var box = $("error"); clear(box);
    if (msg) box.appendChild(el("div", { class: "banner" }, el("strong", { text: "Could not load data. " }), el("span", { text: msg })));
  }

  function loadRepos(sn) {
    var sel = $("repo"), cur = sn.repo;
    // Repo list ignores the repo filter itself so the select stays complete.
    var p = new URLSearchParams(); if (sn.since) p.set("since", sn.since);
    var q = p.toString();
    return fetch("/api/repos" + (q ? "?" + q : "")).then(function (r) { return r.ok ? r.json() : []; }).then(function (rows) {
      clear(sel);
      sel.appendChild(el("option", { value: "", text: "All repos" }));
      var found = false, names = baseCounts(rows.map(function (r) { return r.repo; }));
      rows.forEach(function (r) {
        if (!r.repo) return;
        if (r.repo === cur) found = true;
        sel.appendChild(el("option", { value: r.repo, text: repoName(r.repo, names) + " (" + r.dispatches + ")", title: r.repo }));
      });
      if (cur && !found) sel.appendChild(el("option", { value: cur, text: repoName(cur) }));
      sel.value = cur;
    }).catch(function () {});
  }

  function showStale() {
    var box = $("stale-note"); clear(box);
    if (state.ingestError) box.appendChild(el("div", { class: "banner note" }, el("strong", { text: "Data may be stale. " }),
      el("span", { text: "The latest log import failed; showing what was already indexed." })));
  }

  function refreshOnce() {
    var seq = ++state.seq, sn = snap();
    state.ingestError = false;
    return loadRepos(sn).then(function () {
      return Promise.all([get("/api/summary", null, sn), get("/api/daily", { since: dailySince(sn) }, sn), get("/api/roles", null, sn),
        get("/api/models", null, sn), get("/api/sessions", { limit: state.limit }, sn), get("/api/chains", { limit: 10 }, sn)]);
    }).then(function (r) {
      if (seq !== state.seq) return;
      showError("");
      var empty = !r[0].dispatches && !r[4].length;
      $("empty").hidden = !empty;
      $("content").hidden = empty;
      renderKpis(r[0]); renderDaily(r[1]); renderRoles(r[2]); renderModels(r[3]); renderSessions(r[4]); renderChains(r[5]);
      showStale();
      $("updated").textContent = "Updated " + new Date().toLocaleTimeString();
      return loadDetail(sn);
    }).catch(function (e) {
      if (seq === state.seq) showError(e && e.message ? e.message : "Unknown error");
    });
  }

  // Never drops a request: a call while busy sets pending, re-run once afterwards.
  function refresh() {
    if (state.tab === "data") return loadData();
    if (state.tab === "sessions") return loadSessions();
    if (state.running) { state.pending = true; return Promise.resolve(); }
    state.running = true;
    $("refresh").disabled = true;
    function loop() {
      state.pending = false;
      return refreshOnce().then(function () { if (state.pending) return loop(); });
    }
    return loop().then(function () {
      state.running = false; $("refresh").disabled = false;
    });
  }

  function setAuto(on) {
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
    if (on) state.timer = setInterval(function () { if (!document.hidden && state.tab === "overview") refresh(); }, 15000);
  }

  // ---- Data tab: read-only browser over the raw SQLite tables ----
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
      var sel = $("d-table"); clear(sel);
      list.forEach(function (t) { sel.appendChild(el("option", { value: t.name, text: t.name + " (" + fmtNum(t.rows) + ")" })); });
      if (!data.name || !list.some(function (t) { return t.name === data.name; })) data.name = list.length ? list[0].name : null;
      if (data.name) sel.value = data.name;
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
    $("d-csv").setAttribute("href", "/api/table.csv?" + dataParams({ limit: 5000, offset: page.offset }).toString());
    $("d-status").textContent = page.total ? "" : "No rows" + (data.q ? " match this search." : ".");
  }

  // Reloads the current page, keeping table, sort, search and offset. focusCol re-focuses a sort button.
  function loadData(focusCol) {
    var sn = ++data.seq;
    var chain = data.tables.length && data.name ? Promise.resolve() : loadTables();
    return chain.then(function () {
      if (!data.name) { $("d-status").textContent = "No tables yet."; clear($("data-table")); return; }
      var p = dataParams({ limit: data.limit, offset: data.offset });
      return fetchJson("/api/table?" + p.toString()).then(function (page) {
        if (sn !== data.seq) return;
        showError("");
        renderData(page);
        if (focusCol) {
          var bs = $("data-table").querySelectorAll("th button");
          for (var i = 0; i < bs.length; i++) if (bs[i].firstChild.textContent === focusCol) { bs[i].focus(); break; }
        }
        $("updated").textContent = "Updated " + new Date().toLocaleTimeString();
      });
    }).catch(function (e) {
      if (sn === data.seq) showError(e && e.message ? e.message : "Unknown error");
    });
  }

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

  // ---- Sessions tab: brotli transcript backups, read-only. Text only (textContent), never HTML. ----
  var sess = { items: [], id: null, q: "", total: 0, loaded: 0, convTotal: 0, seq: 0, listSeq: 0, timer: null };
  var PAGE = 200;

  function fmtBytes(n) {
    n = Number(n || 0);
    if (n >= 1048576) return (n / 1048576).toFixed(1) + " MB";
    if (n >= 1024) return (n / 1024).toFixed(1) + " KB";
    return n + " B";
  }
  function sizeLabel(r) {
    var ratio = r.bytes_br ? " (" + (r.bytes_raw / r.bytes_br).toFixed(1) + "\u00D7)" : "";
    return fmtBytes(r.bytes_raw) + " \u2192 " + fmtBytes(r.bytes_br) + ratio;
  }

  function renderSessList() {
    var ul = $("s-list"); clear(ul);
    sess.items.forEach(function (r) {
      var b = el("button", { type: "button", class: "sess-item", "aria-current": r.id === sess.id ? "true" : "false" },
        el("span", { class: "m", text: fmtTime(r.last_ts) + " \u00B7 " + repoName(r.cwd) }),
        el("span", { class: "t", text: r.title || "(no title)" }),
        el("span", { class: "m", text: fmtNum(r.messages) + " msgs" + (r.images ? " \u00B7 \uD83D\uDDBC " + fmtNum(r.images) : "") + " \u00B7 " + sizeLabel(r) }));
      b.addEventListener("click", function () { openSession(r); });
      ul.appendChild(el("li", null, b));
    });
    var shown = sess.items.length;
    $("s-count").textContent = !sess.total ? (sess.q ? "No session matches this search." : "No backups yet. They are written at the end of each chat.")
      : shown < sess.total ? "Showing " + fmtNum(shown) + " of " + fmtNum(sess.total) + ". Narrow the search to see others."
      : fmtNum(sess.total) + (sess.total === 1 ? " session" : " sessions");
  }

  function loadSessions() {
    var seq = ++sess.listSeq;
    var p = new URLSearchParams(); p.set("limit", String(PAGE)); if (sess.q) p.set("q", sess.q);
    return fetchJson("/api/backups?" + p.toString()).then(function (page) {
      if (seq !== sess.listSeq) return;
      showError("");
      sess.items = page.items; sess.total = page.total;
      renderSessList();
      $("updated").textContent = "Updated " + new Date().toLocaleTimeString();
    }).catch(function (e) {
      if (seq === sess.listSeq) showError(e && e.message ? e.message : "Unknown error");
    });
  }

  var KIND_LABEL = { tool_use: "Tool use", tool_result: "Tool result", thinking: "Thinking" };
  var ROLE_LABEL = { user: "User", assistant: "Assistant", system: "System", tool: "Tool" };
  function imageNode(e) {
    var kb = e.bytes >= 1024 * 1024 ? (e.bytes / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(e.bytes / 1024)) + " KB";
    var type = String(e.media_type || "").replace(/^image\//, "") || "image";
    var alt = "Pasted image (" + type + ", " + kb + ")";
    var url = "/api/backup/image?id=" + encodeURIComponent(sess.id) + "&ref=" + encodeURIComponent(e.ref);
    var img = el("img", { src: url, alt: alt, loading: "lazy", decoding: "async" });
    var a = el("a", { href: url, target: "_blank", rel: "noopener", title: "Open the full image in a new tab" }, img);
    return [a, el("span", { class: "cap", text: alt })];
  }
  function renderEntry(e) {
    if (e.kind === "image") {
      var parts = imageNode(e);
      if (e.role === "tool") {
        var isum = el("summary", null, el("span", { text: "Image in tool result" }), el("span", { text: " \u00B7 " + fmtTime(e.ts) }));
        return el("details", { class: "msg tool image" }, isum, parts[0], parts[1]);
      }
      var irole = el("div", { class: "role" }, el("span", { text: ROLE_LABEL[e.role] || e.role }), el("span", { class: "when", text: fmtTime(e.ts) }));
      return el("article", { class: "msg image " + e.role }, irole, parts[0], parts[1]);
    }
    var when = el("span", { class: "when", text: fmtTime(e.ts) });
    var cut = e.truncated ? el("span", { class: "cut", text: "Shown truncated at 20 KB. Download the JSONL for the full text." }) : null;
    var pre = el("pre", { text: e.text || "(no text recorded)" });
    if (e.kind === "tool_use" || e.kind === "tool_result" || e.kind === "thinking") {
      var label = KIND_LABEL[e.kind];
      var sum = el("summary", null, el("span", { text: label }), e.name ? el("span", { text: ": " }) : null, e.name ? el("span", { class: "name", text: e.name }) : null, el("span", { text: " \u00B7 " + fmtTime(e.ts) }));
      return el("details", { class: "msg " + (e.kind === "thinking" ? "thinking" : "tool") }, sum, pre, cut);
    }
    var role = el("div", { class: "role" }, el("span", { text: ROLE_LABEL[e.role] || e.role }), when);
    return el("article", { class: "msg " + e.role }, role, pre, cut);
  }

  // Category filter: chips toggle categories, the server filters (kinds=), so paging stays exact.
  var CATS = [["user", "User"], ["assistant", "Assistant"], ["thinking", "Thinking"], ["tool_use", "Tool calls"], ["tool_result", "Tool results"], ["images", "Images"], ["system", "System"]];
  var PRESETS = [["All", CATS.map(function (c) { return c[0]; })], ["Only user", ["user"]], ["Conversation", ["user", "assistant"]], ["Tools", ["tool_use", "tool_result"]]];
  var catOn = {};
  try {
    var saved = JSON.parse(localStorage.getItem("crew-sess-kinds") || "null");
    CATS.forEach(function (c) { catOn[c[0]] = Array.isArray(saved) ? saved.indexOf(c[0]) >= 0 : true; });
  } catch (err) { CATS.forEach(function (c) { catOn[c[0]] = true; }); }
  function activeKinds() { return CATS.map(function (c) { return c[0]; }).filter(function (k) { return catOn[k]; }); }
  function setKinds(list) {
    CATS.forEach(function (c) { catOn[c[0]] = list.indexOf(c[0]) >= 0; });
    try { localStorage.setItem("crew-sess-kinds", JSON.stringify(activeKinds())); } catch (err) { /* private mode */ }
    renderChips(sess.counts);
    if (sess.id) loadConversation(false);
  }
  function renderChips(counts) {
    sess.counts = counts || sess.counts || {};
    $("s-filter").hidden = !sess.id;
    var on = activeKinds().join(",");
    var pr = $("s-presets"), ch = $("s-chips");
    var pf = document.activeElement && document.activeElement.getAttribute("data-k");
    clear(pr); clear(ch);
    PRESETS.forEach(function (p) {
      var b = el("button", { type: "button", text: p[0], "data-k": "p:" + p[0], "aria-pressed": p[1].join(",") === on ? "true" : "false" });
      b.addEventListener("click", function () { setKinds(p[1]); });
      pr.appendChild(b);
    });
    CATS.forEach(function (c) {
      var n = sess.counts[c[0]] || 0;
      var b = el("button", { type: "button", "data-k": c[0], "aria-pressed": catOn[c[0]] ? "true" : "false", text: (catOn[c[0]] ? "\u2713 " : "") + c[1] + " " + fmtNum(n) });
      b.addEventListener("click", function () { catOn[c[0]] = !catOn[c[0]]; setKinds(activeKinds()); });
      ch.appendChild(b);
    });
    if (pf) { var again = $("s-filter").querySelector('[data-k="' + pf + '"]'); if (again) again.focus(); }
  }

  function loadConversation(append) {
    var seq = ++sess.seq, id = sess.id;
    if (!append) { sess.last = null; sess.loaded = 0; clear($("s-log")); $("s-more").hidden = true; }
    $("s-status").textContent = "Loading\u2026";
    var p = new URLSearchParams(); p.set("id", id); p.set("offset", String(sess.loaded)); p.set("limit", String(PAGE));
    var kinds = activeKinds(); if (kinds.length < CATS.length) p.set("kinds", kinds.join(","));
    if (!kinds.length) { clear($("s-log")); $("s-more").hidden = true; $("s-status").textContent = "All categories are hidden. Turn one on above."; return Promise.resolve(); }
    return fetchJson("/api/backup?" + p.toString()).then(function (page) {
      if (seq !== sess.seq) return;
      var log = $("s-log");
      page.entries.forEach(function (e) {
        // An image from a tool result goes inside that result's collapsed <details>.
        if (e.kind === "image" && e.role === "tool" && sess.last && sess.last.i === e.i) {
          var ip = imageNode(e); sess.last.node.appendChild(ip[0]); sess.last.node.appendChild(ip[1]); return;
        }
        var node = renderEntry(e);
        sess.last = e.kind === "tool_result" ? { i: e.i, node: node } : null;
        log.appendChild(node);
      });
      sess.loaded += page.entries.length; sess.convTotal = page.total;
      renderChips(page.counts);
      $("s-more").hidden = sess.loaded >= page.total;
      $("s-status").textContent = page.total ? "Showing " + fmtNum(sess.loaded) + " of " + fmtNum(page.total) + " entries." + (page.all > page.total ? " " + fmtNum(page.all - page.total) + " hidden." : "") : (page.all ? "Nothing in the selected categories. " + fmtNum(page.all) + " hidden." : "No readable entries in this transcript.");
    }).catch(function (e) {
      if (seq === sess.seq) $("s-status").textContent = "Could not load this session. " + (e && e.message ? e.message : "");
    });
  }

  function openSession(r) {
    sess.id = r.id;
    renderSessList();
    $("s-title").textContent = r.title || "(no title)";
    $("s-meta").textContent = repoName(r.cwd) + " \u00B7 " + fmtTime(r.first_ts) + " to " + fmtTime(r.last_ts) + " \u00B7 " + fmtNum(r.messages) + " messages \u00B7 " + sizeLabel(r);
    var dl = $("s-dl"); dl.hidden = false; dl.setAttribute("href", "/api/backup.jsonl?id=" + encodeURIComponent(r.id));
    sess.counts = {};
    $("s-title").focus();
    return loadConversation(false);
  }

  $("s-more").addEventListener("click", function () { if (sess.id) loadConversation(true); });
  $("s-q").addEventListener("input", function (e) {
    clearTimeout(sess.timer);
    var v = e.target.value;
    sess.timer = setTimeout(function () { sess.q = v.trim(); loadSessions(); }, 300);
  });

  // WAI-ARIA tabs: roving tabindex, arrow keys, Home/End. Activation follows focus.
  var TABS = ["overview", "data", "sessions"];
  function selectTab(name, focus) {
    state.tab = name;
    TABS.forEach(function (n) {
      var on = n === name, tab = $("tab-" + n);
      tab.setAttribute("aria-selected", on ? "true" : "false");
      tab.tabIndex = on ? 0 : -1;
      $("view-" + n).hidden = !on;
    });
    if (focus) $("tab-" + name).focus();
    if (name === "data") { data.tables = []; loadData(); } else if (name === "sessions") loadSessions(); else refresh();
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

  $("refresh").addEventListener("click", refresh);
  $("auto").addEventListener("change", function (e) { setAuto(e.target.checked); });
  $("repo").addEventListener("change", function () { state.session = null; state.limit = STEP; refresh(); });
  $("since").addEventListener("change", function () { state.session = null; state.limit = STEP; refresh(); });
  $("more").addEventListener("click", function () { state.limit = Math.min(MAX_LIMIT, state.limit + STEP); refresh(); });
  document.addEventListener("visibilitychange", function () { if (!document.hidden && state.timer && state.tab === "overview") refresh(); });
  setAuto($("auto").checked);
  refresh();
})();
