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
    if (state.tab === "project") return pjLoad();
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
    if (on) state.timer = setInterval(function () { if (!document.hidden && (state.tab === "overview" || state.tab === "project")) refresh(); }, 15000);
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

  // ---- Agents tab. Agent ids, descriptions and bodies are user-controlled: textContent only.
  var ag = { items: [], loaded: false, loading: false, busy: false, editing: null, opener: null, confirmEl: null, confirmOpener: null, baseline: "" };
  var AG_ID = /^crew-[a-z0-9]+(?:-[a-z0-9]+)*$/;
  var AG_SRC = { plugin: "Plugin", user: "Custom", override: "Edited" };
  var AG_NEW_TOOLS = "Read, Grep, Glob";
  var AG_PROTECTED = "crew-builder is the only role that edits code; without it the lead cannot delegate edits. ";
  var AG_BASE_HINT = "Plugin version changed since your edit: Edit \u203A Show plugin version to compare, or Reset.";

  // The write token comes from the URL fragment (#t=<token>, opened by `crew server open`), is kept in
  // sessionStorage for this tab and removed from the address bar. The server never puts it in the page.
  var agTokenValue = (function () {
    var tok = "";
    try {
      var m = /(?:^#|&)t=([A-Za-z0-9_-]+)(?:&|$)/.exec(location.hash);
      if (m) {
        tok = m[1];
        try { sessionStorage.setItem("crew-token", tok); } catch (e) { /* storage blocked: token lasts until reload */ }
        try { history.replaceState(null, "", location.pathname + location.search); } catch (e) { /* ignore */ }
      } else {
        tok = sessionStorage.getItem("crew-token") || "";
      }
    } catch (e) { tok = ""; }
    return tok;
  })();
  function agToken() { return agTokenValue; }
  // Resolves parsed JSON; rejects with an Error that carries .status and .code from the server.
  function agApi(method, path, body) {
    var opts = { method: method, headers: { Accept: "application/json" } };
    if (method !== "GET") {
      opts.headers["Content-Type"] = "application/json";
      opts.headers["X-Crew-Token"] = agToken();
      opts.body = JSON.stringify(body || {});
    }
    return fetch(path, opts).then(function (res) {
      return res.text().then(function (t) {
        var j = null;
        try { j = t ? JSON.parse(t) : null; } catch (e) { j = null; }
        if (res.ok) return j;
        var err = new Error(res.status === 403 ? "The dashboard token was rejected. Copy your text first, then reopen the dashboard with `crew server open`."
          : (j && j.error) || ("Request failed (" + res.status + ")"));
        err.status = res.status; err.code = j && j.code;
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
  function agWarn(conflicts) {
    var box = $("a-warn"); clear(box);
    (conflicts || []).forEach(function (c) {
      var id = typeof c === "string" ? c : (c && (c.id || c.name)) || "agent";
      id = String(id).replace(/\.md$/, "").replace(/^.*[\\/]/, "");
      box.appendChild(el("p", { text: "Saved in the crew, but the Claude Code copy ~/.claude/agents/" + id + ".md was not updated because that file was edited by hand. Delete or rename it so the crew can sync it." }));
    });
  }
  function agSaved(text, r) {
    agNotice(text);
    agWarn(r && r.sync && Array.isArray(r.sync.conflicts) ? r.sync.conflicts : []);
  }
  // Error text plus an optional Retry button, inside a live region that is always present.
  function agMsgBox(box, text, retry) {
    clear(box);
    if (!text) return;
    box.appendChild(el("span", { text: text }));
    if (retry) {
      var b = el("button", { type: "button", class: "a-retry", text: "Retry" });
      b.addEventListener("click", retry);
      box.appendChild(b);
    }
  }
  function agError(text, retry) { agMsgBox($("a-error"), text, retry); }
  function agFormErr(text, retry) { agMsgBox($("a-form-err"), text, retry); }

  function agRowButtons() { return $("a-body").querySelectorAll("button[data-agent]"); }
  function agRowEl(id) {
    var rows = $("a-body").rows;
    for (var i = 0; i < rows.length; i++) if (rows[i].dataset.agent === id) return rows[i];
    return null;
  }
  // Row buttons: all locked while a change runs; the row being edited stays locked while the form is open.
  function agRowState() {
    var bs = agRowButtons();
    for (var i = 0; i < bs.length; i++) bs[i].disabled = ag.busy || !agToken() || (ag.editing !== null && ag.editing !== "" && bs[i].dataset.agent === ag.editing);
    $("a-table").setAttribute("aria-busy", ag.busy || ag.loading ? "true" : "false");
    $("a-new").disabled = ag.busy || !agToken();
  }
  function agBusy(on) { ag.busy = on; agRowState(); }

  function agLoad() {
    ag.loading = true;
    if (!ag.loaded) { $("a-state").textContent = "Loading agents\u2026"; $("a-state").hidden = false; $("a-scroll").hidden = true; }
    agRowState();
    return agApi("GET", "/api/agents").then(function (rows) {
      ag.items = Array.isArray(rows) ? rows : []; ag.loaded = true;
      agError(""); agRender();
      if (!agToken()) { var nb = $("a-status"); clear(nb); nb.appendChild(el("div", { text: "To edit agents, open the dashboard with `crew server open`." })); }
    }).catch(function (e) {
      if (!ag.loaded) $("a-state").hidden = true;
      agError("Could not load agents. " + (e && e.message ? e.message : ""), function () { agLoad(); });
    }).then(function () { ag.loading = false; agRowState(); });
  }

  function agBadge(text, cls, title) {
    var b = el("span", { class: "badge " + cls, text: text });
    if (title) b.title = title;
    return b;
  }
  function agBtn(label, id, act) {
    return el("button", { type: "button", text: label, "data-agent": id, "data-act": act, "aria-label": label + " " + id });
  }

  function agRender() {
    var body = $("a-body");
    if (ag.confirmEl && ag.confirmEl.tagName === "TR") agCloseConfirm(false);
    clear(body);
    var empty = !ag.items.length;
    $("a-state").textContent = "No agents found.";
    $("a-state").hidden = !empty; $("a-scroll").hidden = empty;
    ag.items.forEach(function (a) {
      var tr = el("tr", { "data-agent": a.id, class: a.disabled ? "a-off" : "" });
      tr.appendChild(el("th", { scope: "row" }, el("span", { class: "mono a-id", text: a.id })));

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
      tr.appendChild(el("td", null, act));

      var st = el("div", { class: "a-badges" });
      st.appendChild(agBadge(AG_SRC[a.source] || String(a.source), a.source === "override" ? "stale" : "other"));
      if (a.disabled) st.appendChild(agBadge("Disabled", "off"));
      if (a.baseChanged) st.appendChild(agBadge("Plugin updated", "running", "The plugin version changed since you edited this agent."));
      if (a.invalid) {
        st.appendChild(agBadge("Invalid", "blocked"));
        st.appendChild(el("span", { class: "reason", text: String(a.invalid) }));
      }
      tr.appendChild(el("td", null, st));

      var dc = el("td", { class: "a-desc" });
      dc.appendChild(el("span", { class: "a-desc-text", text: a.description || "", title: a.description || "" }));
      if (a.baseChanged) dc.appendChild(el("span", { class: "sub a-hint", text: AG_BASE_HINT }));
      tr.appendChild(dc);
      body.appendChild(tr);
    });
    agRowState();
  }

  // Focus the row's first usable button after a change; fall back to the status box if the row is gone.
  function agRefocus(id) {
    var bs = agRowButtons();
    for (var i = 0; i < bs.length; i++) if (bs[i].dataset.agent === id && !bs[i].disabled) { bs[i].focus(); return; }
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
      node = el("tr", { class: "a-confirm-row" }, el("td", { colspan: "4" }, box));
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
    agError(""); agNotice(""); agWarn([]);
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
    agCloseConfirm(false); agError(""); agNotice(""); agWarn([]);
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

  $("a-new").addEventListener("click", function () { agOpen(null, $("a-new")); });
  $("a-form").addEventListener("submit", agSave);
  $("a-cancel").addEventListener("click", function () { agRequestClose($("a-cancel")); });
  // Esc closes an open confirm first; otherwise it asks before closing a dirty editor (also inside the body textarea).
  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape" || state.tab !== "agents") return;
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

  // ---- Project tab: todos and memories (the rules agents follow). All of it is user text: textContent only.
  var PJ_STATUS = { open: "Open", doing: "In progress", blocked: "Blocked", done: "Done" };
  var PJ_KIND = { preference: "Preference", complaint: "Complaint", convention: "Convention", gotcha: "Gotcha" };
  var PJ_RANK = { doing: 0, open: 1, blocked: 2, done: 3 };
  // A memory with several triggers is listed once, under the first of these that it has.
  var PJ_GROUPS = [["always", "Always", "when a session opens"], ["path", "With certain files", "when the prompt names them"],
    ["topic", "On certain topics", "when the prompt mentions them"], ["role", "For certain roles", "when they are dispatched"]];
  var PJ_DAY = 86400000, PJ_IDLE_DAYS = 60, PJ_NEW_DAYS = 14;
  // pending: writes in flight, by "T<id>" / "M<id>". epoch: bumped when a write starts and ends.
  var pj = { data: null, repo: "", q: "", unused: false, open: null, doneOpen: false, side: "todos",
    seq: 0, epoch: 0, pending: {}, sig: "", toast: null, error: null, sayTimer: null };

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
  function pjMatch(text) { return !pj.q || pjPlain(text).indexOf(pjPlain(pj.q)) !== -1; }
  function pjTrigger(t) { return t.type === "always" ? "always" : ({ path: "file", topic: "topic", role: "role" }[t.type] || t.type) + ": " + t.value; }
  function pjKeywords(v) { return (Array.isArray(v) ? v : String(v || "").split(",")).filter(Boolean).join(", "); }
  function pjWhere(x) { return x.scope === "global" ? "global" : repoName(x.repo, baseCounts(pj.data.repos)); }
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
  function pjTodoOrder(a, b) {
    var x = pjTime(a.due), y = pjTime(b.due);
    return ((PJ_RANK[a.status] === undefined ? 1 : PJ_RANK[a.status]) - (PJ_RANK[b.status] === undefined ? 1 : PJ_RANK[b.status])) ||
      (x === y ? 0 : x === null ? 1 : y === null ? -1 : x - y) || b.priority - a.priority || b.id - a.id;
  }

  // ---- Project: focus ----
  function pjFind(key) {
    var list = $("p-content").querySelectorAll("[data-k]");
    for (var i = 0; i < list.length; i++) if (list[i].getAttribute("data-k") === key) return list[i];
    return null;
  }
  // Focuses the control with this key; when it is not on screen, the heading of its list.
  function pjFocus(key) {
    if (!key) return;
    var n = pjFind(key);
    if (n && n.getClientRects().length && !n.closest("details:not([open]) > ul")) { n.focus(); return; }
    var head = $(/^(rm-|ap-|rj-|o-M|h-rules)/.test(key) ? "p-h-rules" : "p-h-todos");
    if (head.getClientRects().length) head.focus(); else $("p-q").focus();
  }
  // The control to focus when the item holding `key` leaves its list: the next one, else the previous.
  function pjNeighbor(key) {
    var node = pjFind(key), fallback = /^rm-/.test(key) ? "h-rules" : "h-todos";
    if (!node) return fallback;
    var same = node.closest("[data-sec]").querySelectorAll('[data-k^="' + key.replace(/\d+$/, "") + '"]');
    var i = Array.prototype.indexOf.call(same, node), next = same[i + 1] || same[i - 1];
    return next ? next.getAttribute("data-k") : fallback;
  }

  // After approving or rejecting: the text of the next waiting row, else the column heading.
  // Not its Approve button, so that a second Enter cannot approve a rule nobody read.
  function pjNextWaiting(id) {
    var list = Array.prototype.map.call($("p-rules").querySelectorAll('[data-sec="wait"] [data-k^="o-M"]'),
      function (n) { return n.getAttribute("data-k"); });
    var i = list.indexOf("o-M" + id);
    return (i !== -1 && list[i + 1]) || "h-rules";
  }

  // ---- Project: rendering ----
  function pjOpenButton(key, text) {
    var open = pj.open === key;
    var b = el("button", { type: "button", class: "p-open", "data-k": "o-" + key, "aria-expanded": open ? "true" : "false" },
      el("span", { class: open ? "" : "p-clip", text: text }));
    b.addEventListener("click", function () { pj.open = open ? null : key; pjRender(); });
    return b;
  }
  function pjTick(t) {
    var done = t.status === "done";
    var icon = svg("svg", { viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": "2.5", "aria-hidden": "true" });
    icon.appendChild(svg("path", { d: "M3 8.5l3.2 3.2L13 4.8" }));
    var b = el("button", { type: "button", class: done ? "p-tick on" : "p-tick", "data-k": "tick-" + t.id,
      "aria-label": (done ? "Reopen" : "Mark done") + " T" + t.id + ": " + t.text });
    if (pj.pending["T" + t.id]) b.setAttribute("aria-disabled", "true");
    b.appendChild(icon);
    b.addEventListener("click", function () { pjSetStatus(t.id, t.status, done ? "open" : "done", false); });
    return b;
  }
  function pjTodoItem(t) {
    var key = "T" + t.id, sub = [];
    if (t.status === "done" && t.done_at) sub.push("Done " + pjDay(t.done_at));
    else if (t.due) sub.push("Due " + pjDay(t.due));
    sub.push("priority " + t.priority, pjWhere(t));
    var badge = t.overdue && (t.status === "doing" || t.status === "blocked")
      ? el("span", { class: "badge p-badge " + (t.status === "doing" ? "running" : "blocked"), text: PJ_STATUS[t.status] }) : el("span");
    var li = el("li", { class: "p-item" }, pjTick(t),
      el("div", null, pjOpenButton(key, t.text), el("span", { class: "sub", text: sub.join(" \u00B7 ") })), badge);
    if (pj.open === key) {
      // Buttons, not a select: on Windows the arrow keys on a closed select would save every status passed over.
      var set = el("div", { class: "p-status p-tog", role: "group", "aria-label": "Status of " + key });
      Object.keys(PJ_STATUS).forEach(function (s) {
        var b = el("button", { type: "button", class: "p-sm", "data-k": "st-" + s + "-" + t.id, "aria-pressed": s === t.status ? "true" : "false", text: PJ_STATUS[s] });
        if (pj.pending[key]) b.setAttribute("aria-disabled", "true");
        b.addEventListener("click", function () { pjSetStatus(t.id, t.status, s, false); });
        set.appendChild(b);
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
    return li;
  }
  function pjRuleItem(m) {
    var key = "M" + m.id;
    var uses = m.hits ? fmtNum(m.hits) + (m.hits === 1 ? " use" : " uses") + (m.last_used ? ", last " + pjDay(m.last_used) : "") : "never used";
    var chips = el("div", { class: "p-trigs" });
    (m.triggers || []).forEach(function (t) { chips.appendChild(el("span", { class: "p-trig", text: pjTrigger(t) })); });
    var rm = el("button", { type: "button", class: "danger p-sm", "data-k": "rm-" + m.id, "aria-label": "Remove " + key + ": " + m.rule, text: "Remove" });
    if (pj.pending[key]) rm.setAttribute("aria-disabled", "true");
    rm.addEventListener("click", function () { pjRetire(m); });
    var li = el("li", { class: "p-item p-rule" },
      el("div", null, pjOpenButton(key, m.rule),
        el("span", { class: "sub", text: (PJ_KIND[m.kind] || m.kind) + " \u00B7 importance " + m.importance + " \u00B7 " + uses }), chips),
      rm);
    if (pj.open === key) {
      li.appendChild(el("div", { class: "p-more" },
        el("p", null, el("span", { class: "muted", text: "Why: " }), el("span", { text: m.why || "No reason recorded." })),
        el("span", { class: "sub", text: key + " \u00B7 " + pjWhere(m) + (m.created ? " \u00B7 created " + pjDay(m.created) : "") })));
    }
    return li;
  }
  function pjWaitItem(m) {
    var key = "M" + m.id;
    var chips = el("div", { class: "p-trigs" });
    (m.triggers || []).forEach(function (t) { chips.appendChild(el("span", { class: "p-trig", text: pjTrigger(t) })); });
    var ok = el("button", { type: "button", class: "primary p-sm", "data-k": "ap-" + m.id, "aria-label": "Approve " + key + ": " + m.rule, text: "Approve" });
    var no = el("button", { type: "button", class: "danger p-sm", "data-k": "rj-" + m.id, "aria-label": "Reject " + key + ": " + m.rule, text: "Reject" });
    if (pj.pending[key]) { ok.setAttribute("aria-disabled", "true"); no.setAttribute("aria-disabled", "true"); }
    ok.addEventListener("click", function () { pjApprove(m); });
    no.addEventListener("click", function () { pjRetire(m, true); });
    var li = el("li", { class: "p-item p-wait" },
      el("div", { class: "p-wait-text" }, pjOpenButton(key, m.rule),
        el("span", { class: "sub", text: (PJ_KIND[m.kind] || m.kind) + " \u00B7 importance " + m.importance }),
        el("p", { class: "p-why" }, el("span", { class: "muted", text: "Why: " }), el("span", { text: m.why || "No reason recorded." })),
        chips),
      el("div", { class: "p-acts" }, ok, no));
    if (pj.open === key) {
      li.appendChild(el("div", { class: "p-more" },
        el("span", { class: "sub", text: key + " \u00B7 " + pjWhere(m) + (m.created ? " \u00B7 created " + pjDay(m.created) : "") })));
    }
    return li;
  }
  function pjList(items, fn) {
    var ul = el("ul", { class: "p-list" });
    items.forEach(function (x) { ul.appendChild(fn(x)); });
    return ul;
  }
  function pjGroup(box, title, hint, items, fn) {
    if (!items.length) return;
    box.appendChild(el("div", { class: "p-group" },
      el("div", { class: "p-group-head" }, el("h3", { text: title + " (" + items.length + ")" }), hint ? el("span", { class: "sub", text: hint }) : null),
      pjList(items, fn)));
  }
  function pjEmpty(box, text, hint) {
    var state = el("div", { class: "state" }, el("p", { text: text }));
    if (hint) state.appendChild(pjRich(el("p"), hint));
    box.appendChild(state);
  }

  function pjRenderLists() {
    var todos = pjTodoRows().filter(function (t) { return pjMatch("T" + t.id + " " + t.text + " " + pjKeywords(t.keywords)); }).sort(pjTodoOrder);
    var open = todos.filter(function (t) { return t.status !== "done"; });
    var done = todos.filter(function (t) { return t.status === "done"; })
      .sort(function (a, b) { return String(b.done_at || "").localeCompare(String(a.done_at || "")) || b.id - a.id; });
    var onTime = function (s) { return open.filter(function (t) { return !t.overdue && (t.status === s || (s === "open" && PJ_RANK[t.status] === undefined)); }); };

    var box = $("p-todos"); clear(box);
    var un = el("div", { "data-sec": "un" });
    pjGroup(un, "Overdue", "", open.filter(function (t) { return t.overdue; }), pjTodoItem);
    pjGroup(un, "In progress", "", onTime("doing"), pjTodoItem);
    pjGroup(un, "Open", "", onTime("open"), pjTodoItem);
    pjGroup(un, "Blocked", "", onTime("blocked"), pjTodoItem);
    box.appendChild(un);
    if (!open.length) {
      if (pj.q) pjEmpty(box, done.length ? "No unfinished todo matches the search." : "No todo matches the search.");
      else pjEmpty(box, "Nothing pending.", 'Add one with `crew todo add "..."`');
    }
    if (done.length) {
      var summary = el("summary", { "data-k": "det-done", text: "Done (" + done.length + "), removed after 30 days" });
      var details = el("details", { class: "p-done", "data-sec": "done" }, summary, pjList(done, pjTodoItem));
      details.open = pj.doneOpen;
      details.addEventListener("toggle", function () { if (details.isConnected) pj.doneOpen = details.open; });
      box.appendChild(details);
    }

    var found = function (m) {
      return pjMatch("M" + m.id + " " + m.rule + " " + m.why + " " + (PJ_KIND[m.kind] || m.kind) + " " + pjKeywords(m.keywords) + " " + (m.triggers || []).map(pjTrigger).join(" "));
    };
    var rules = pjMemoryRows().filter(found);
    var waiting = pjWaitingRows().filter(found).sort(function (a, b) { return b.importance - a.importance || b.id - a.id; });
    var idle = rules.filter(pjIdle);
    var shown = (pj.unused ? idle : rules).slice().sort(function (a, b) { return b.importance - a.importance || b.hits - a.hits || b.id - a.id; });
    var group = function (m) {
      for (var i = 0; i < PJ_GROUPS.length; i++) {
        if ((m.triggers || []).some(function (t) { return t.type === PJ_GROUPS[i][0]; })) return PJ_GROUPS[i][0];
      }
      return "other";
    };
    box = $("p-rules"); clear(box);
    if (!pj.unused) {
      var wait = el("div", { "data-sec": "wait" });
      pjGroup(wait, "Waiting for your approval", "agents do not follow these yet", waiting, pjWaitItem);
      box.appendChild(wait);
    }
    var sec = el("div", { "data-sec": "rules" });
    PJ_GROUPS.concat([["other", "Without a trigger", ""]]).forEach(function (g) {
      pjGroup(sec, g[1], g[2], shown.filter(function (m) { return group(m) === g[0]; }), pjRuleItem);
    });
    box.appendChild(sec);
    if (!shown.length) {
      if (pj.q) pjEmpty(box, waiting.length && !pj.unused ? "No approved rule matches the search." : "No rule matches the search.");
      else if (pj.unused) pjEmpty(box, "Every rule has been used recently, or is new.");
      else pjEmpty(box, "Agents follow no saved rule.", 'Save one with `crew memory add "..." --why "..." --kind convention --topic ...`');
    }

    $("p-unused").textContent = "Not used recently (" + idle.length + ")";
    $("p-unused").setAttribute("aria-pressed", pj.unused ? "true" : "false");
    $("p-seg-todos").textContent = "Todos (" + open.length + ")";
    $("p-seg-rules").textContent = "Rules (" + rules.length + (waiting.length ? ", " + waiting.length + " to approve" : "") + ")";
    ["todos", "rules"].forEach(function (s) { $("p-seg-" + s).setAttribute("aria-pressed", pj.side === s ? "true" : "false"); });
    $("p-two").setAttribute("data-side", pj.side);
    return { todos: todos.length, rules: shown.length, waiting: pj.unused ? 0 : waiting.length };
  }

  function pjRenderRepos() {
    var sel = $("p-repo"), repos = pj.data ? pj.data.repos.slice() : [];
    if (pj.repo && repos.indexOf(pj.repo) === -1) repos.push(pj.repo);
    var sig = JSON.stringify(repos);
    if (!pj.data || sel.getAttribute("data-sig") === sig) return;
    sel.setAttribute("data-sig", sig);
    clear(sel);
    sel.appendChild(el("option", { value: "", text: "All repos" }));
    var names = baseCounts(repos);
    repos.forEach(function (r) { sel.appendChild(el("option", { value: r, text: repoName(r, names), title: r })); });
    sel.value = pj.repo;
  }
  function pjRenderError() {
    var e = pj.error, box = $("p-banner");
    if (!e) {
      var had = box.contains(document.activeElement);
      box.hidden = true;
      $("p-err-title").textContent = ""; $("p-err-text").textContent = "";
      if (had) pjFocus("h-todos");
      return;
    }
    var title = pj.data ? "Could not refresh the project." : "Could not load the project.";
    var text = e.message;
    if (e.status === 503) {
      title = "The crew database is not available.";
      text = "The server has not opened it yet. Retry in a few seconds; if it keeps failing, run `crew server restart`.";
    } else if (e.status === 404) text = "This dashboard server is older than this page. Run `crew server restart`.";
    else if (!e.status) text = "The dashboard server did not answer. Check it with `crew server status`.";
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
  // Redraws the tab. Focus stays on the same control, or goes to `focusKey`.
  function pjRender(focusKey) {
    var act = document.activeElement;
    var key = focusKey || (act && $("p-content").contains(act) ? act.getAttribute("data-k") : null);
    $("p-notoken").hidden = !!agToken();
    pjRenderRepos();
    pjRenderError();
    $("p-loading").hidden = !(!pj.data && !pj.error);
    $("p-content").hidden = !pj.data;
    var counts = pj.data ? pjRenderLists() : null;
    pjRenderToast();
    if (key && pj.data) pjFocus(key);
    return counts;
  }

  // ---- Project: loading and writing ----
  function pjLoad() {
    var seq = ++pj.seq, epoch = pj.epoch, repo = pj.repo;
    if (!pj.data) pjRender();
    return agApi("GET", "/api/project" + (repo ? "?repo=" + encodeURIComponent(repo) : "")).then(function (d) {
      if (seq !== pj.seq) return;
      // A write started or ended while this request ran: the answer may be older than it.
      if (epoch !== pj.epoch) return pjLoad();
      var next = { repos: (d && d.repos) || [], todos: (d && d.todos) || [], memories: (d && d.memories) || [], pending: (d && d.pending) || [] };
      var sig = JSON.stringify(next), same = sig === pj.sig && !pj.error;
      pj.data = next; pj.sig = sig; pj.error = null;
      $("updated").textContent = "Updated " + new Date().toLocaleTimeString();
      if (same) return;
      pjRender();
    }).catch(function (e) {
      if (seq !== pj.seq) return;
      pj.error = e || new Error("Unknown error");
      pjRender();
    });
  }
  function pjWriteError(e) {
    if (e && e.status === 403) return "The dashboard token was rejected. Reopen the dashboard with `crew server open`.";
    if (!e || !e.status) return "The dashboard server did not answer.";
    return e.message;
  }
  // Starts a write: the change shows at once; a failure puts the item back and says why.
  function pjWrite(o) {
    var had = $("p-toast").contains(document.activeElement);
    pj.pending[o.key] = o.pending;
    pj.epoch++;
    pj.toast = null;
    if (o.before) o.before();
    var target = o.focus || (had ? "h-todos" : null);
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
      pj.toast = { failed: true, text: o.failText + " " + pjWriteError(e) };
      pjSay(pj.toast.text, true);
      // Give the focus back to the item, unless the user has moved on since.
      var act = document.activeElement, k = act && act.getAttribute("data-k");
      pjRender(o.origin && (act === document.body || act === landed || (moved && k === moved)) ? o.origin : null);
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
      focus: isUndo ? "tick-" + id : leaves ? pjNeighbor("tick-" + id) : null,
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
  function pjHere(m) { return !pj.repo || m.scope === "global" || m.repo === pj.repo; }
  // Takes a memory out of one list of the data: "memories" (approved) or "pending".
  function pjDrop(list, id) { if (pj.data) pj.data[list] = pj.data[list].filter(function (x) { return x.id !== id; }); }
  function pjApprove(m) {
    var key = "M" + m.id;
    if (pj.pending[key]) return;
    pjWrite({
      key: key, pending: { approving: true }, focus: pjNextWaiting(m.id), origin: "ap-" + m.id,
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
      key: key, pending: { retired: true }, focus: waiting ? pjNextWaiting(m.id) : pjNeighbor(from), origin: from,
      send: function () { return agApi("POST", "/api/memories/" + m.id + "/retire", {}); },
      done: function () {
        pjDrop(waiting ? "pending" : "memories", m.id);
        pj.toast = { text: "Rule " + key + (waiting ? " rejected." : " removed."), undo: function () { pjRestore(m, waiting); } };
      },
      failText: "Could not " + (waiting ? "reject " : "remove ") + key + "."
    });
  }
  function pjRestore(m, waiting) {
    var key = "M" + m.id, list = waiting ? "pending" : "memories";
    if (pj.pending[key]) return;
    var drop = function () { pjDrop(list, m.id); };
    pjWrite({
      key: key, pending: { restoring: true }, focus: (waiting ? "rj-" : "rm-") + m.id,
      before: function () { if (pj.data && pjHere(m) && !pjById(pj.data[list], m.id)) pj.data[list].push(m); },
      send: function () { return agApi("POST", "/api/memories/" + m.id + "/restore", {}); },
      done: function (row) {
        drop();
        if (pj.data && pjHere(m)) pj.data[list].push(row);
        pj.toast = { text: "Undone. Rule " + key + (waiting ? " is waiting for approval again." : " is back.") };
      },
      failed: drop,
      failText: "Could not restore " + key + "."
    });
  }

  $("p-repo").addEventListener("change", function () {
    pj.repo = $("p-repo").value;
    pj.data = null; pj.sig = ""; pj.open = null; pj.error = null;
    pjLoad();
  });
  $("p-q").addEventListener("input", function () {
    pj.q = $("p-q").value.trim();
    var c = pjRender();
    clearTimeout(pj.sayTimer);
    if (pj.q && c) pj.sayTimer = setTimeout(function () {
      pjSay("Matches: " + c.todos + " todos, " + c.rules + " rules" + (c.waiting ? ", " + c.waiting + " waiting for approval" : "") + ".");
    }, 500);
  });
  $("p-unused").addEventListener("click", function () {
    pj.unused = !pj.unused;
    var c = pjRender();
    if (c) pjSay(c.rules + " rules shown.");
  });
  ["todos", "rules"].forEach(function (s) {
    $("p-seg-" + s).addEventListener("click", function () { pj.side = s; pjRender(); });
  });
  $("p-retry").addEventListener("click", pjLoad);
  $("p-undo").addEventListener("click", function () { if (pj.toast && pj.toast.undo) pj.toast.undo(); });
  $("p-close").addEventListener("click", function () { pj.toast = null; pjRenderToast(); pjFocus("h-todos"); });

  // WAI-ARIA tabs: roving tabindex, arrow keys, Home/End. Activation follows focus.
  var TABS = ["overview", "project", "data", "sessions", "agents"];
  function selectTab(name, focus) {
    state.tab = name;
    TABS.forEach(function (n) {
      var on = n === name, tab = $("tab-" + n);
      tab.setAttribute("aria-selected", on ? "true" : "false");
      tab.tabIndex = on ? 0 : -1;
      $("view-" + n).hidden = !on;
    });
    if (focus) $("tab-" + name).focus();
    if (name === "data") { data.tables = []; loadData(); } else if (name === "sessions") loadSessions(); else if (name === "agents") agLoad(); else if (name === "project") pjLoad(); else refresh();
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
  document.addEventListener("visibilitychange", function () { if (!document.hidden && state.timer && (state.tab === "overview" || state.tab === "project")) refresh(); });
  setAuto($("auto").checked);
  refresh();
})();
