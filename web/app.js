"use strict";
(() => {
const $ = (id) => document.getElementById(id);
const SERIES = ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"];
const KEEP_MS = 120000;

const UNITS = {
  "lens.focusDistance": "m", "lens.pinholeFocalLength": "mm", "lens.entrancePupilOffset": "m",
  "static.camera.activeSensorPhysicalDimensions.width": "mm", "static.camera.activeSensorPhysicalDimensions.height": "mm",
  "packet.dt": "ms", "packet.size": "o",
};
const unitFor = (p) => UNITS[p] || (/\.translation\.[xyz]$/.test(p) ? "m" : /\.rotation\.(pan|tilt|roll)$/.test(p) ? "°" : "");

const store = {
  get(k, d) { try { const v = localStorage.getItem("otio." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("otio." + k, JSON.stringify(v)); } catch {} },
};

const st = {
  sources: [], listener: null, selKey: store.get("sel", null), es: null,
  samples: [], static: null, paused: false, pauseT: 0, pinned: null,
  graphed: new Map(store.get("graphed", []).map((p, i) => [p, i % SERIES.length])),
  win: store.get("win", 10), mode: store.get("mode", "lanes"), view: "tree",
  recording: null, halfRate: new Map(), filter: "", collapsed: new Set(store.get("collapsed", ["static"])),
  shape: "", rowEls: new Map(), prevVals: new Map(), hoverX: null, dirty: true,
};

// ---------- helpers ----------
function fmtNum(v) {
  if (typeof v !== "number") return String(v);
  if (Number.isInteger(v)) return String(v);
  const a = Math.abs(v);
  if (a !== 0 && (a < 1e-4 || a >= 1e7)) return v.toExponential(4);
  return v.toFixed(a >= 1000 ? 2 : a >= 10 ? 4 : 6).replace(/0+$/, "").replace(/\.$/, ".0");
}
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
function toast(msg) { const t = $("toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove("show"), 2000); }
function download(name, text, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
function stamp(d = new Date()) {
  const p = (n, l = 2) => String(n).padStart(l, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}_${p(d.getMilliseconds(), 3)}`;
}
function safeName(s) { return (s || "source").replace(/[^\w.-]+/g, "_").slice(0, 40); }

// value at path for a history entry {t, m, s}
function getPath(e, path) {
  if (!e) return undefined;
  let o, parts;
  if (path.startsWith("packet.")) { o = e.m; parts = path.slice(7).split("."); }
  else if (path.startsWith("static.") && !(e.s && e.s.static)) { o = st.static; parts = path.slice(7).split("."); }
  else { o = e.s; parts = path.split("."); }
  for (const p of parts) {
    if (o == null) return undefined;
    const m = /^(.*)\[(\d+)\]$/.exec(p);
    if (m) { o = m[1] ? o[m[1]] : o; o = o == null ? undefined : o[+m[2]]; }
    else o = o[p];
  }
  return o;
}
function numeric(v) { return typeof v === "number" ? v : typeof v === "boolean" ? (v ? 1 : 0) : NaN; }

// ---------- sources ----------
// Packet rate vs timing.sampleRate declared by the source.
function rateWarning(s) {
  if (!s.alive || !s.declaredRate || s.uptimeMs < 2500 || !s.rate) return null;
  const r = s.rate / s.declaredRate;
  if (r > 0.85 && r < 1.15) return null;
  const d = fmtNum(+s.declaredRate.toFixed(3)), m = s.rate.toFixed(1);
  const kind = Math.abs(r - 0.5) < 0.08 ? "half rate" : Math.abs(r - 2) < 0.15 ? "double rate" : r < 1 ? "low rate" : "high rate";
  return { short: `${kind} ${m}/${d} Hz`, long: `${kind}: receiving ${m} Hz but the source declares timing.sampleRate = ${d} Hz` };
}

// Fields that only change every 2nd (3rd…) packet while moving, e.g. lens data at 25 Hz in a 50 Hz stream.
const RATE_SKIP = /^(packet\.|timing\.|static\.|protocol|sampleId|sourceId|sourceNumber|relatedSampleIds)/;
function analyzeFieldRates() {
  const res = new Map();
  const S = st.samples, src = st.sources.find((x) => x.key === st.selKey);
  if (st.paused || S.length < 30 || !src || !src.alive) { if (!st.paused) st.halfRate = res; return; }
  const last = S[S.length - 1], from = last.t - 4000;
  let i0 = S.length - 1; while (i0 > 0 && S[i0 - 1].t >= from) i0--;
  const win = S.slice(i0);
  if (win.length < 30) { st.halfRate = res; return; }
  const paths = flatten(last.s, "", []).filter(([p, v]) => typeof v === "number" && !RATE_SKIP.test(p)).map(([p]) => p);
  for (const p of paths) {
    const vals = win.map((e) => getPath(e, p));
    const ch = []; const deltas = [];
    for (let i = 1; i < vals.length; i++) {
      const c = typeof vals[i] === "number" && typeof vals[i - 1] === "number" && vals[i] !== vals[i - 1];
      ch.push(c); if (c) deltas.push(Math.abs(vals[i] - vals[i - 1]));
    }
    const ones = deltas.length;
    if (ones < 8) continue;
    // integer fields creeping by one count per change are quantization, not a rate problem
    if (vals.every((x) => Number.isInteger(x)) && deltas.filter((d) => d === 1).length / ones > 0.8) continue;
    let adj = 0; for (let i = 1; i < ch.length; i++) if (ch[i] && ch[i - 1]) adj++;
    if (adj / ones > 0.2) continue;
    const runs = []; let run = -1;
    for (const c of ch) { if (c) { if (run > 0 && run <= 4) runs.push(run); run = 0; } else if (run >= 0) run++; }
    if (runs.length < 6) continue;
    runs.sort((a, b) => a - b);
    const m = runs[runs.length >> 1];
    if (m < 1 || runs.filter((r) => r === m).length / runs.length < 0.7) continue;
    res.set(p, { div: m + 1, eff: src.rate / (m + 1) });
  }
  st.halfRate = res;
  paintRateBadges();
}
function rateBadge(p, compact) {
  const h = st.halfRate.get(p); if (!h) return "";
  const src = st.sources.find((x) => x.key === st.selKey);
  const tip = `Only changes every ${h.div} packets: ~${h.eff.toFixed(1)} Hz in a ${src ? src.rate.toFixed(1) : "?"} Hz stream`;
  if (compact) return `<span class="hr icon" title="${tip}"><svg viewBox="0 0 12 12" width="9" height="9" aria-hidden="true"><path d="M6 1.2 11 10.5H1z" fill="currentColor"/><path d="M6 4.6v2.7M6 8.6v.1" stroke="#1c2328" stroke-width="1.3" stroke-linecap="round"/></svg></span>`;
  return `<span class="hr" title="${tip}"><svg viewBox="0 0 12 12" width="9" height="9" aria-hidden="true"><path d="M6 1.2 11 10.5H1z" fill="currentColor"/><path d="M6 4.6v2.7M6 8.6v.1" stroke="#1c2328" stroke-width="1.3" stroke-linecap="round"/></svg>${Math.round(h.eff)} Hz</span>`;
}
function paintRateBadges() {
  for (const [p, r] of st.rowEls) { const b = rateBadge(p); if (r.hr._b !== b) { r.hr.innerHTML = b; r.hr._b = b; } }
}

function srcLabel(s) { return s.name || (s.sourceNumber ? `Source #${s.sourceNumber}` : s.ip); }

function renderSources() {
  const list = $("srcList");
  const keys = new Set(st.sources.map((s) => s.key));
  for (const li of [...list.children]) if (!keys.has(li.dataset.key)) li.remove();
  st.sources.forEach((s, i) => {
    let li = list.querySelector(`li[data-key="${CSS.escape(s.key)}"]`);
    if (!li) {
      li = document.createElement("li"); li.className = "src"; li.dataset.key = s.key;
      li.addEventListener("click", () => select(s.key));
    }
    if (list.children[i] !== li) list.insertBefore(li, list.children[i] || null);
    const bad = [];
    if (s.checksumErrors) bad.push(`checksum ${s.checksumErrors}`);
    if (s.parseErrors) bad.push(`decode ${s.parseErrors}`);
    if (s.seqGaps) bad.push(`seq lost ${s.seqGaps}`);
    if (s.sourceNumber && (s.sourceNumber > 200)) bad.push(`#${s.sourceNumber} reserved`);
    const rw = rateWarning(s); if (rw) bad.push(rw.short);
    if (s.key === st.selKey && st.halfRate.size) bad.push(`${st.halfRate.size} field(s) at reduced rate`);
    const ok = [];
    ok.push(s.encoding || "?");
    if (!s.hasHeader) ok.push("no header");
    if (s.proto) ok.push("v" + s.proto);
    if (s.duplicates) ok.push(`duplicates ${s.duplicates}`);
    const html = `<span class="dot ${s.alive ? "ok" : ""}" title="${s.alive ? "Active" : "Silent"}"></span>
      <span class="name">${esc(srcLabel(s))}</span>
      <span class="rate">${s.alive ? s.rate.toFixed(1) + " Hz" : ageText(s.ageMs)}</span>
      <span class="sub">${s.sourceNumber ? `<span class="num">#${s.sourceNumber}</span>` : ""}<span>${esc(s.ip)}:${s.port}</span></span>
      <span class="badges">${ok.map((b) => `<span class="badge">${esc(b)}</span>`).join("")}${bad.map((b) => `<span class="badge bad">${esc(b)}</span>`).join("")}</span>`;
    if (li._html !== html) { li.innerHTML = html; li._html = html; }
    li.classList.toggle("sel", s.key === st.selKey);
    li.classList.toggle("stale", !s.alive);
  });
  $("srcCount").textContent = st.sources.length;
  $("srcEmpty").hidden = st.sources.length > 0;
}
function ageText(ms) { const s = ms / 1000; return s < 60 ? `${s.toFixed(0)} s ago` : `${(s / 60).toFixed(0)} min ago`; }

function renderListener() {
  const l = st.listener; if (!l) return;
  const dot = $("listenDot");
  dot.className = "dot " + (l.error ? "err" : "ok");
  const g = l.groups ? `239.135.1.{${l.groups}}` : "unicast";
  $("listenText").textContent = l.error ? l.error : `UDP :${l.port} · ${g} · ${l.interfaces ? l.interfaces.length : 0} interface(s)`;
  $("emptyHint").textContent = l.error ? l.error : `Multicast 239.135.1.${l.groups || "–"} and unicast on port ${l.port}. Nothing coming in? Check Windows Firewall (public/private network) and the network adapter.`;
  const stray = $("stray");
  if (l.stray) { stray.hidden = false; stray.textContent = `${l.stray} unrecognised packet(s) — ${l.lastStray}`; } else stray.hidden = true;
}

function connectSources() {
  const es = new EventSource("/api/sources");
  es.onmessage = (ev) => {
    const d = JSON.parse(ev.data);
    st.sources = d.sources; st.listener = d.listener;
    renderSources(); renderListener();
    if (st.selKey && !st.es && st.sources.some((s) => s.key === st.selKey)) select(st.selKey, true);
    if (!st.selKey && st.sources.length === 1) select(st.sources[0].key);
    renderSrcInfo();
  };
  es.onerror = () => { $("listenDot").className = "dot err"; $("listenText").textContent = "App disconnected"; };
}

function select(key, quiet) {
  if (st.es) { st.es.close(); st.es = null; }
  if (key !== st.selKey) { st.samples = []; st.static = null; st.shape = ""; st.pinned = null; st.halfRate = new Map(); if (window.OTIO.onSourceChange) window.OTIO.onSourceChange(); }
  st.selKey = key; store.set("sel", key);
  renderSources();
  const es = new EventSource("/api/stream?key=" + encodeURIComponent(key));
  st.es = es;
  es.addEventListener("history", (ev) => {
    const h = JSON.parse(ev.data);
    st.static = h.static || st.static;
    st.samples = h.samples || [];
    st.dirty = true; scheduleInspector(true);
  });
  es.onmessage = (ev) => {
    const lines = ev.data;
    const e = JSON.parse(lines);
    if (e.s && e.s.static) st.static = e.s.static;
    st.samples.push(e);
    if (st.recording && st.recording.key === st.selKey) { st.recording.lines.push(JSON.stringify({ receivedAt: e.t, packet: e.m, sample: e.s })); }
    const cut = e.t - KEEP_MS;
    let i = 0; while (i < st.samples.length && st.samples[i].t < cut) i++;
    if (i > 200) st.samples.splice(0, i);
    st.dirty = true; scheduleInspector();
  };
  es.onerror = () => { if (es.readyState === 2) { st.es = null; } };
  $("inspPlaceholder").hidden = true; $("inspContent").hidden = false;
  if (!quiet) scheduleInspector(true);
}

// ---------- inspector ----------
function current() {
  if (st.paused) return st.pinned;
  return st.samples[st.samples.length - 1] || null;
}

function flatten(obj, prefix, out) {
  if (Array.isArray(obj)) {
    const allNum = obj.length <= 16 && obj.every((x) => typeof x === "number");
    obj.forEach((v, i) => flatten(v, `${prefix}[${i}]`, out));
    if (!obj.length) out.push([prefix, "[]"]);
    return out;
  }
  if (obj && typeof obj === "object") {
    const ks = Object.keys(obj);
    if (!ks.length) out.push([prefix, "{}"]);
    for (const k of ks) flatten(obj[k], prefix ? `${prefix}.${k}` : k, out);
    return out;
  }
  out.push([prefix, obj]);
  return out;
}

const SECTION_ORDER = ["packet", "tracker", "timing", "lens", "transforms", "static", "globalStage", "custom", "protocol", "identifiers"];
const SECTION_NOTES = { static: "(last received)", packet: "(UDP header)" };
function sectionOf(path) {
  const top = path.split(/[.[]/)[0];
  if (["sampleId", "sourceId", "sourceNumber", "relatedSampleIds"].includes(top)) return "identifiers";
  return top;
}

function buildRows(e) {
  const rows = [];
  flatten(e.m, "packet", rows);
  const s = { ...e.s };
  if (!s.static && st.static) s.static = st.static;
  flatten(s, "", rows);
  return rows.filter(([p]) => p !== "packet.hdr");
}

let inspPending = false, inspForce = false, lastInsp = 0;
function scheduleInspector(force) {
  if (force) inspForce = true;
  if (inspPending) return;
  inspPending = true;
  const wait = Math.max(0, 66 - (performance.now() - lastInsp));
  setTimeout(() => requestAnimationFrame(() => { inspPending = false; lastInsp = performance.now(); renderInspector(inspForce); inspForce = false; }), wait);
}

function transformLabel(path, s) {
  const m = /^transforms\[(\d+)\]/.exec(path);
  if (!m || !s || !s.transforms) return "";
  const t = s.transforms[+m[1]];
  return t && t.id ? t.id : "";
}

function renderInspector(force) {
  const e = current();
  renderSrcInfo();
  if (!e) { $("tree").innerHTML = `<div class="placeholder">No sample received yet.</div>`; st.shape = ""; $("lensCard").innerHTML = ""; quick.built = false; return; }
  renderLensCard(e);
  if (st.view === "json") {
    const out = { ...e.s };
    if (!out.static && st.static) out.static = st.static;
    $("jsonView").textContent = JSON.stringify(out, null, 2);
    return;
  }
  const rows = buildRows(e);
  const f = st.filter.toLowerCase();
  const vis = f ? rows.filter(([p]) => p.toLowerCase().includes(f)) : rows;
  const shape = vis.map((r) => r[0]).join("|") + "#" + f;
  if (force || shape !== st.shape) buildTree(vis, e);
  st.shape = shape;
  for (const [p, v] of vis) {
    const r = st.rowEls.get(p); if (!r) continue;
    const prev = st.prevVals.get(p);
    if (prev !== v) {
      r.v.innerHTML = valHTML(p, v);
      r.el.className = rowClass(p, v);
      if (prev !== undefined && !st.paused) { r.el.classList.add("flash"); }
      st.prevVals.set(p, v);
    }
  }
}

function valHTML(p, v) {
  if (v === null) return `null`;
  if (typeof v === "string") return esc(v);
  if (typeof v === "boolean") return String(v);
  if (typeof v === "number") { const u = unitFor(p); return esc(fmtNum(v)) + (u ? `<span class="u">${u}</span>` : ""); }
  return esc(v);
}
function rowClass(p, v) {
  const isNum = typeof v === "number" || typeof v === "boolean";
  let c = "row";
  if (isNum) c += " num";
  if (st.graphed.has(p)) c += " on";
  return c;
}
function valClass(v) { return v === null ? "nul" : typeof v === "string" ? "str" : typeof v === "boolean" ? "bool" : ""; }

function buildTree(rows, e) {
  const tree = $("tree");
  tree.innerHTML = "";
  st.rowEls.clear(); st.prevVals.clear();
  const groups = new Map();
  for (const r of rows) { const s = sectionOf(r[0]); if (!groups.has(s)) groups.set(s, []); groups.get(s).push(r); }
  const order = [...groups.keys()].sort((a, b) => {
    const ia = SECTION_ORDER.indexOf(a), ib = SECTION_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
  });
  const frag = document.createDocumentFragment();
  for (const sec of order) {
    const div = document.createElement("div");
    div.className = "sec" + (st.collapsed.has(sec) && !st.filter ? " closed" : "");
    const note = SECTION_NOTES[sec] && (sec !== "static" || !(e.s && e.s.static)) ? `<span class="note">${SECTION_NOTES[sec]}</span>` : "";
    div.innerHTML = `<div class="sh"><svg class="chev" viewBox="0 0 10 10" width="9" height="9"><path d="M2 3.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>${esc(sec)} <span class="note">${groups.get(sec).length}</span>${note}</div><div class="rows"></div>`;
    div.firstChild.addEventListener("click", () => {
      div.classList.toggle("closed");
      if (div.classList.contains("closed")) st.collapsed.add(sec); else st.collapsed.delete(sec);
      store.set("collapsed", [...st.collapsed]);
    });
    const rowsEl = div.lastChild;
    for (const [p, v] of groups.get(sec)) {
      const el = document.createElement("div");
      el.className = rowClass(p, v);
      const rel = sec === "identifiers" ? p : p.slice(sec.length).replace(/^\./, "");
      const tl = transformLabel(p, e.s);
      const keyHTML = esc(rel || p).replace(/(\[\d+\])/g, '<span class="dim">$1</span>') + (tl ? ` <span class="dim">· ${esc(tl)}</span>` : "");
      el.innerHTML = `<span class="g"></span><span class="k" title="${esc(p)}">${keyHTML}</span><span class="hrw"></span><span class="v ${valClass(v)}"></span>`;
      el.addEventListener("click", () => { if (el.classList.contains("num")) toggleGraph(p); });
      el.addEventListener("animationend", () => el.classList.remove("flash"));
      rowsEl.appendChild(el);
      st.rowEls.set(p, { el, v: el.lastChild, g: el.firstChild, hr: el.children[2] });
    }
    frag.appendChild(div);
  }
  tree.appendChild(frag);
  paintSwatches(); paintRateBadges();
}

function paintSwatches() {
  for (const [p, r] of st.rowEls) {
    const slot = st.graphed.get(p);
    r.g.style.background = slot == null ? "" : SERIES[slot];
    r.el.classList.toggle("on", slot != null);
  }
}

// Quick panel: FIZ (3x3) + camera transform (2x3). Built once, then updated in place so hover
// and clicks are never interrupted by re-rendering.
const LENS_ROWS = [
  ["Physical", [["lens.focusDistance", "focusDistance"], ["lens.fStop", "fStop", "lens.tStop"], ["lens.pinholeFocalLength", "pinholeFocalLength"]]],
  ["Normalized", [["lens.encoders.focus", "encoders.focus"], ["lens.encoders.iris", "encoders.iris"], ["lens.encoders.zoom", "encoders.zoom"]]],
  ["Raw", [["lens.rawEncoders.focus", "rawEncoders.focus"], ["lens.rawEncoders.iris", "rawEncoders.iris"], ["lens.rawEncoders.zoom", "rawEncoders.zoom"]]],
];
const XF_ROWS = [
  ["Position", [["translation.x", "x"], ["translation.y", "y"], ["translation.z", "z"]]],
  ["Rotation", [["rotation.pan", "pan"], ["rotation.tilt", "tilt"], ["rotation.roll", "roll"]]],
];
const quick = { cells: [], built: false, xfTitle: null };

function buildQuickPanel() {
  const card = $("lensCard");
  quick.cells = [];
  const row = (lbl, defs, group) => {
    const tr = document.createElement("tr");
    const rowCells = [];
    tr.innerHTML = `<td class="lbl"><button class="rowbtn" title="Plot / remove the whole line">${lbl}</button></td>`;
    tr.querySelector(".rowbtn")._cells = rowCells;
    for (const d of defs) {
      const td = document.createElement("td");
      const b = document.createElement("button");
      b.className = "cell";
      b.innerHTML = `<span class="v"></span><span class="k"></span>`;
      td.appendChild(b); tr.appendChild(td);
      const c = { b, v: b.firstChild, k: b.lastChild, def: d, group, html: null, cls: null, p: null };
      quick.cells.push(c); rowCells.push(c);
    }
    return tr;
  };
  const t1 = document.createElement("table");
  t1.innerHTML = `<colgroup><col style="width:86px"><col><col><col></colgroup><tr><th class="lensh">Lens</th><th>Focus</th><th>Iris</th><th>Zoom</th></tr>`;
  for (const [lbl, defs] of LENS_ROWS) t1.appendChild(row(lbl, defs, "lens"));
  const t2 = document.createElement("table");
  t2.className = "xf";
  t2.innerHTML = `<colgroup><col style="width:86px"><col><col><col></colgroup><tr><th colspan="4" class="xfh"></th></tr>`;
  for (const [lbl, defs] of XF_ROWS) t2.appendChild(row(lbl, defs, "xf"));
  card.replaceChildren(t2, t1);
  quick.xfTitle = t2.querySelector(".xfh");
  quick.built = true;
}

function renderLensCard(e) {
  if (!quick.built) buildQuickPanel();
  const tr = e && e.s && Array.isArray(e.s.transforms) ? e.s.transforms : [];
  const xi = tr.length - 1;
  const xt = `Camera transform${xi >= 0 ? ` <span class="dim">transforms[${xi}]${tr[xi] && tr[xi].id ? " · " + esc(tr[xi].id) : ""}${tr.length > 1 ? " · local to its parent" : ""}</span>` : ` <span class="dim">— none in this source</span>`}`;
  if (quick.xfTitle._h !== xt) { quick.xfTitle.innerHTML = xt; quick.xfTitle._h = xt; }
  for (const c of quick.cells) {
    const [p0, k0, alt] = c.def;
    let p, k = k0, v;
    if (c.group === "xf") { p = xi >= 0 ? `transforms[${xi}].${p0}` : null; v = p ? getPath(e, p) : undefined; }
    else {
      p = p0; v = getPath(e, p);
      if (v === undefined && alt) { p = alt; k = alt.slice(5); v = getPath(e, p); }
    }
    const absent = v === undefined || v === null || typeof v === "object";
    const slot = absent ? null : st.graphed.get(p);
    const zero = c.group === "lens" && typeof v === "number" && v === 0;
    const cls = "cell" + (absent ? " absent" : "") + (slot != null ? " on" : "") + (zero ? " zero" : "");
    if (c.cls !== cls) { c.b.className = cls; c.cls = cls; c.b.disabled = absent; }
    if (c.p !== p) { c.b.dataset.p = p || ""; c.p = p; c.b.title = p ? `Click to plot ${p}` : ""; }
    c.b.style.setProperty("--sc", slot != null ? SERIES[slot] : "transparent");
    const html = absent ? "missing"
      : (slot != null ? `<span class="sw" style="background:${SERIES[slot]}"></span>` : "") + `<span class="vt">${valHTML(p, v)}</span>` + rateBadge(p, true);
    if (c.html !== html) { c.v.innerHTML = html; c.html = html; }
    if (c.k._t !== k) { c.k.textContent = k; c.k._t = k; }
  }
}
$("lensCard").addEventListener("click", (ev) => {
  const rb = ev.target.closest("button.rowbtn");
  if (rb) {
    const paths = rb._cells.filter((c) => !c.b.disabled && c.p).map((c) => c.p);
    if (paths.length) toggleMany(paths);
    return;
  }
  const b = ev.target.closest("button.cell");
  if (b && !b.disabled && b.dataset.p) toggleGraph(b.dataset.p);
});

function renderSrcInfo() {
  const s = st.sources.find((x) => x.key === st.selKey);
  const el = $("srcInfo");
  if (!s) { el.innerHTML = ""; el._built = false; return; }
  if (!el._built) {
    el.innerHTML = `<div class="sihead"><h3></h3><button class="reset" data-reset title="Clear this source's counters and errors">Clear errors</button></div><dl class="kv"></dl>`;
    el._built = true; el._html = "";
  }
  const errs = s.checksumErrors + s.parseErrors;
  const rw = rateWarning(s);
  el.querySelector("h3").textContent = srcLabel(s);
  el.querySelector("[data-reset]").disabled = !(errs || s.seqGaps || s.duplicates || s.lastError);
  const html = `
    <dt>Sender</dt><dd>${esc(s.ip)}:${s.port}</dd><dt>Source #</dt><dd>${s.sourceNumber || "—"}</dd>
    <dt title="Measured / declared (timing.sampleRate)">Rate</dt><dd class="${rw ? "bad" : ""}" title="${rw ? esc(rw.long) : ""}">${s.rate.toFixed(2)}${s.declaredRate ? `<span class="dim"> / ${fmtNum(+s.declaredRate.toFixed(3))}</span>` : ""} Hz</dd><dt>Δt / jitter</dt><dd>${s.dtMs.toFixed(2)} / ${s.jitterMs.toFixed(2)} ms</dd>
    <dt>Packets</dt><dd>${s.packets}</dd><dt>Errors</dt><dd class="${errs || s.seqGaps ? "bad" : ""}">${errs} err · ${s.seqGaps} lost</dd>
    <dt>sourceId</dt><dd title="${esc(s.sourceId)}" style="grid-column: 2 / 5">${esc(s.sourceId || "—")}</dd>
    ${rw ? `<dt>Rate warning</dt><dd class="bad" style="grid-column: 2 / 5" title="${esc(rw.long)}">${esc(rw.long)}</dd>` : ""}
    ${st.halfRate.size ? `<dt>Reduced rate</dt><dd class="warn" style="grid-column: 2 / 5; white-space: normal" title="Fields that only change every N packets while moving">${(() => { const g = new Map(); for (const [p, h] of st.halfRate) { const k = Math.round(h.eff); if (!g.has(k)) g.set(k, []); g.get(k).push(p); }
      return [...g].map(([hz, ps]) => `<b>~${hz} Hz</b> <span class="dim">—</span> ${ps.map(esc).join(", ")}`).join("<br>"); })()}</dd>` : ""}
    ${s.lastError ? `<dt>Last error</dt><dd class="bad" style="grid-column: 2 / 5">${esc(s.lastError)}</dd>` : ""}`;
  if (el._html !== html) { el.querySelector("dl").innerHTML = html; el._html = html; }
}

// ---------- graph ----------
function toggleGraph(p) {
  if (st.graphed.has(p)) st.graphed.delete(p);
  else {
    const used = new Set(st.graphed.values());
    const slot = pickSlot(p, used);
    if (st.graphed.size >= SERIES.length) { toast(`${SERIES.length} values maximum in the graph`); return; }
    st.graphed.set(p, slot);
  }
  store.set("graphed", [...st.graphed.keys()]);
  paintSwatches(); renderLensCard(current() || {}); st.dirty = true; updateGraphHead();
}
// Axis colours like a standard gizmo: X red, Y green, Z blue (pan turns around Z, tilt around X, roll around Y).
const AXIS_SLOT = { x: 7, y: 5, z: 0, tilt: 7, roll: 5, pan: 0 };
function pickSlot(p, used) {
  const m = /^transforms\[\d+\]\.(?:translation|rotation)\.(\w+)$/.exec(p);
  const pref = m ? AXIS_SLOT[m[1]] : undefined;
  if (pref != null && !used.has(pref)) return pref;
  const order = [1, 2, 3, 4, 6, 0, 5, 7]; // keep red/green/blue for axes when possible
  for (const k of order) if (!used.has(k)) return k;
  return 0;
}
// Whole line: if every value of the line is already plotted, remove them all; otherwise add the missing ones.
function toggleMany(paths) {
  const allOn = paths.every((p) => st.graphed.has(p));
  if (allOn) paths.forEach((p) => st.graphed.delete(p));
  else {
    const todo = paths.filter((p) => !st.graphed.has(p));
    if (st.graphed.size + todo.length > SERIES.length) { toast(`${SERIES.length} values maximum in the graph`); return; }
    for (const p of todo) {
      const used = new Set(st.graphed.values());
      const slot = pickSlot(p, used);
      st.graphed.set(p, slot);
    }
  }
  store.set("graphed", [...st.graphed.keys()]);
  paintSwatches(); renderLensCard(current() || {}); st.dirty = true; updateGraphHead();
}
function updateGraphHead() {
  $("graphCount").textContent = st.graphed.size;
  $("graphPlaceholder").hidden = st.graphed.size > 0;
}

const cv = $("chart"), ctx = cv.getContext("2d");
function resize() {
  const r = cv.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  cv.width = Math.max(1, Math.round(r.width * dpr)); cv.height = Math.max(1, Math.round(r.height * dpr));
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); st.dirty = true;
}
new ResizeObserver(resize).observe($("graphBody"));

function niceTicks(lo, hi, n) {
  const span = hi - lo; if (!(span > 0)) return [lo];
  const step0 = span / n, mag = Math.pow(10, Math.floor(Math.log10(step0)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= n) || mag * 10;
  const out = []; for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-12; v += step) out.push(+v.toPrecision(12));
  return out;
}
function seriesData(path, t0, t1) {
  const pts = [];
  const S = st.samples;
  // binary search start
  let lo = 0, hi = S.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (S[m].t < t0) lo = m + 1; else hi = m; }
  for (let i = Math.max(0, lo - 1); i < S.length; i++) {
    const e = S[i]; if (e.t > t1) break;
    const v = numeric(getPath(e, path));
    pts.push([e.t, v]);
  }
  return pts;
}
function extent(pts) {
  let lo = Infinity, hi = -Infinity;
  for (const [, v] of pts) if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
  if (lo === Infinity) return [0, 1];
  if (lo === hi) { const d = Math.abs(lo) * 0.01 || 0.5; return [lo - d, hi + d]; }
  const pad = (hi - lo) * 0.08; return [lo - pad, hi + pad];
}

const CH = { bg: "#0c0f11", grid: "#1b2125", axis: "#2d353b", text: "#96a1a8", text3: "#5f6a71", textP: "#e4e8ea", cross: "#5f6a71" };
const FONT = '11px "Cascadia Mono", Consolas, monospace';
const LEFT = 64, RIGHT = 14, XAXIS = 22;

function draw() {
  requestAnimationFrame(draw);
  const live = !st.paused && st.samples.length;
  if (!st.dirty && !live) return;
  st.dirty = false;
  const W = cv.clientWidth, H = cv.clientHeight;
  ctx.clearRect(0, 0, W, H);
  if (!st.graphed.size) return;
  const tEnd = st.paused ? st.pauseT : Date.now();
  const winMs = st.win * 1000, t0 = tEnd - winMs;
  const plotW = W - LEFT - RIGHT;
  const xOf = (t) => LEFT + ((t - t0) / winMs) * plotW;
  const paths = [...st.graphed.keys()];
  const data = paths.map((p) => seriesData(p, t0, tEnd));
  const hoverT = st.hoverX != null && st.hoverX >= LEFT ? t0 + ((st.hoverX - LEFT) / plotW) * winMs : null;

  const lanes = st.mode === "lanes" ? paths.map((p, i) => [i]) : [paths.map((_, i) => i)];
  const top = 8, avail = H - top - XAXIS;
  const laneH = avail / lanes.length;

  // x grid (shared)
  const secStep = st.win <= 5 ? 1 : st.win <= 10 ? 2 : st.win <= 30 ? 5 : 10;
  ctx.font = FONT; ctx.textBaseline = "middle";
  for (let s = 0; s <= st.win; s += secStep) {
    const x = xOf(tEnd - s * 1000);
    ctx.strokeStyle = CH.grid; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, top); ctx.lineTo(Math.round(x) + 0.5, H - XAXIS); ctx.stroke();
    ctx.fillStyle = CH.text3; ctx.textAlign = s === 0 ? "right" : "center";
    ctx.fillText(s === 0 ? "now" : `−${s} s`, x, H - XAXIS / 2);
  }

  lanes.forEach((idxs, li) => {
    const y0 = top + li * laneH, y1 = y0 + laneH;
    const headH = st.mode === "lanes" ? 22 : 8 + 18 * Math.ceil(idxs.length / 2);
    const py0 = y0 + headH, py1 = y1 - 8;
    let lo = Infinity, hi = -Infinity;
    for (const i of idxs) { const [a, b] = extent(data[i]); lo = Math.min(lo, a); hi = Math.max(hi, b); }
    const yOf = (v) => py1 - ((v - lo) / (hi - lo)) * (py1 - py0);
    // lane separator
    if (li > 0) { ctx.strokeStyle = CH.axis; ctx.beginPath(); ctx.moveTo(0, Math.round(y0) + 0.5); ctx.lineTo(W, Math.round(y0) + 0.5); ctx.stroke(); }
    // y grid + labels
    const nT = Math.max(2, Math.min(5, Math.floor((py1 - py0) / 28)));
    ctx.textAlign = "right";
    for (const v of niceTicks(lo, hi, nT)) {
      const y = Math.round(yOf(v)) + 0.5;
      if (y < py0 - 2 || y > py1 + 2) continue;
      ctx.strokeStyle = CH.grid; ctx.beginPath(); ctx.moveTo(LEFT, y); ctx.lineTo(W - RIGHT, y); ctx.stroke();
      ctx.fillStyle = CH.text3; ctx.fillText(fmtNum(v), LEFT - 8, y);
    }
    // series
    ctx.save(); ctx.beginPath(); ctx.rect(LEFT, py0 - 2, plotW, py1 - py0 + 4); ctx.clip();
    for (const i of idxs) {
      const pts = data[i]; const col = SERIES[st.graphed.get(paths[i])];
      ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.lineJoin = "round"; ctx.lineCap = "round";
      ctx.beginPath(); let pen = false;
      for (const [t, v] of pts) {
        if (!Number.isFinite(v)) { pen = false; continue; }
        const x = xOf(t), y = yOf(v);
        if (pen) ctx.lineTo(x, y); else { ctx.moveTo(x, y); pen = true; }
      }
      ctx.stroke();
      if (pts.length && pts.length < plotW / 6) {
        ctx.fillStyle = col;
        for (const [t, v] of pts) if (Number.isFinite(v)) { ctx.beginPath(); ctx.arc(xOf(t), yOf(v), 2, 0, 7); ctx.fill(); }
      }
    }
    ctx.restore();
    // series with no data in window
    for (const i of idxs) if (st.mode === "lanes" && !data[i].some((q) => Number.isFinite(q[1]))) {
      ctx.fillStyle = CH.text3; ctx.textAlign = "center"; ctx.font = '12px "Segoe UI", system-ui, sans-serif';
      ctx.fillText("not in this source", LEFT + plotW / 2, (py0 + py1) / 2); ctx.font = FONT;
    }
    // hover markers
    const hv = {};
    if (hoverT != null) {
      for (const i of idxs) {
        const pts = data[i]; let best = null, bd = Infinity;
        for (const p of pts) { const d = Math.abs(p[0] - hoverT); if (d < bd) { bd = d; best = p; } }
        if (best && Number.isFinite(best[1])) {
          hv[i] = best;
          const col = SERIES[st.graphed.get(paths[i])];
          ctx.fillStyle = CH.bg; ctx.beginPath(); ctx.arc(xOf(best[0]), yOf(best[1]), 6, 0, 7); ctx.fill();
          ctx.fillStyle = col; ctx.beginPath(); ctx.arc(xOf(best[0]), yOf(best[1]), 4, 0, 7); ctx.fill();
        }
      }
    }
    // header: swatch, name, value
    ctx.textBaseline = "middle";
    idxs.forEach((i, k) => {
      const p = paths[i], col = SERIES[st.graphed.get(p)];
      const pts = data[i];
      let val, when = "";
      if (hv[i]) { val = hv[i][1]; when = `  @ ${((hv[i][0] - tEnd) / 1000).toFixed(3)} s`; }
      else { const last = [...pts].reverse().find((q) => Number.isFinite(q[1])); val = last ? last[1] : undefined; }
      const colW = st.mode === "lanes" ? plotW : plotW / 2;
      const x = LEFT + (st.mode === "lanes" ? 0 : (k % 2) * colW);
      const y = y0 + 12 + (st.mode === "lanes" ? 0 : Math.floor(k / 2) * 18);
      ctx.fillStyle = col; roundRect(x, y - 5, 10, 10, 3); ctx.fill();
      ctx.textAlign = "left"; ctx.fillStyle = CH.text; ctx.font = FONT;
      ctx.fillText(p, x + 16, y);
      const nameW = ctx.measureText(p).width;
      const u = unitFor(p);
      ctx.fillStyle = CH.textP; ctx.font = '600 12px "Cascadia Mono", Consolas, monospace';
      const vt = val === undefined ? "—" : fmtNum(val) + (u ? " " + u : "");
      ctx.fillText(vt, x + 16 + nameW + 12, y);
      const vw = ctx.measureText(vt).width;
      ctx.font = FONT; ctx.fillStyle = CH.text3;
      if (when) ctx.fillText(when, x + 16 + nameW + 12 + vw, y);
      else if (st.mode === "lanes" && pts.length) {
        let mn = Infinity, mx = -Infinity; for (const [, v] of pts) if (Number.isFinite(v)) { mn = Math.min(mn, v); mx = Math.max(mx, v); }
        if (mn !== Infinity) { ctx.textAlign = "right"; ctx.fillText(`min ${fmtNum(mn)}  max ${fmtNum(mx)}  Δ ${fmtNum(+(mx - mn).toPrecision(6))}`, W - RIGHT, y); }
      }
    });
  });
  // crosshair
  if (hoverT != null) {
    const x = Math.round(st.hoverX) + 0.5;
    ctx.strokeStyle = CH.cross; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, H - XAXIS); ctx.stroke(); ctx.setLineDash([]);
  }
}
function roundRect(x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }

cv.addEventListener("mousemove", (ev) => { const r = cv.getBoundingClientRect(); st.hoverX = ev.clientX - r.left; st.dirty = true; });
cv.addEventListener("mouseleave", () => { st.hoverX = null; st.dirty = true; });

// ---------- controls ----------
function setPaused(p) {
  st.paused = p;
  if (p) { st.pinned = st.samples[st.samples.length - 1] || null; st.pauseT = Date.now(); }
  document.body.classList.toggle("paused", p);
  const b = $("pauseBtn"); b.classList.toggle("on", p);
  b.querySelector("span").textContent = p ? "Resume" : "Pause";
  b.querySelector("svg").innerHTML = p ? '<path d="M4 2.5v11l9.5-5.5z" fill="currentColor"/>' : '<rect x="3" y="2" width="3.5" height="12" rx="1" fill="currentColor"/><rect x="9.5" y="2" width="3.5" height="12" rx="1" fill="currentColor"/>';
  st.dirty = true; scheduleInspector(true);
}
function selSrc() { return st.sources.find((s) => s.key === st.selKey); }
function captureObj() {
  const e = current(); if (!e) return null;
  const s = selSrc() || {};
  return { capturedAt: new Date().toISOString(), receivedAt: new Date(e.t).toISOString(),
    source: { ip: s.ip, port: s.port, sourceNumber: s.sourceNumber, sourceId: s.sourceId, name: s.name },
    packet: e.m, sample: e.s, lastStatic: e.s && e.s.static ? undefined : st.static };
}
function capture() {
  const o = captureObj(); if (!o) { toast("No sample to capture"); return; }
  download(`otio_${safeName(srcLabel(selSrc() || {}))}_seq${o.packet.seq}_${stamp()}.json`, JSON.stringify(o, null, 2), "application/json");
  toast("Frame captured");
}
async function copy() {
  const o = captureObj(); if (!o) return;
  try { await navigator.clipboard.writeText(JSON.stringify(o.sample, null, 2)); toast("JSON copied"); } catch { toast("Copy failed"); }
}
function toggleRec() {
  const b = $("recBtn");
  if (st.recording) {
    const r = st.recording; st.recording = null;
    b.classList.remove("on"); $("recText").textContent = "Record"; clearInterval(r.timer);
    if (r.lines.length) download(`otio_${safeName(r.name)}_${stamp(r.start)}.jsonl`, r.lines.join("\n") + "\n", "application/x-ndjson");
    toast(`${r.lines.length} samples recorded`);
    return;
  }
  if (!st.selKey) { toast("Select a source"); return; }
  st.recording = { key: st.selKey, name: srcLabel(selSrc() || {}), start: new Date(), lines: [] };
  b.classList.add("on");
  const upd = () => { if (st.recording) $("recText").textContent = `${st.recording.lines.length} · ${((Date.now() - st.recording.start) / 1000).toFixed(0)} s`; };
  upd(); st.recording.timer = setInterval(upd, 250);
}

$("pauseBtn").onclick = () => setPaused(!st.paused);
$("captureBtn").onclick = capture;
$("copyBtn").onclick = copy;
$("recBtn").onclick = toggleRec;
$("clearBtn").onclick = () => fetch("/api/clear", { method: "POST" });
$("resetAllBtn").onclick = () => fetch("/api/reset", { method: "POST" }).then(() => toast("Counters cleared"));
$("srcInfo").addEventListener("click", (ev) => {
  if (ev.target.closest("[data-reset]") && st.selKey) fetch("/api/reset?key=" + encodeURIComponent(st.selKey), { method: "POST" }).then(() => toast("Source counters cleared"));
});

// 3D view: splitter + fold
(() => {
  const col = $("rightCol"), sp = $("splitter");
  const h = store.get("h3d", null); if (h) col.style.setProperty("--h3d", h + "px");
  if (store.get("fold3d", false)) col.classList.add("folded");
  $("v3Fold").onclick = () => { col.classList.toggle("folded"); store.set("fold3d", col.classList.contains("folded")); st.dirty = true; };
  sp.addEventListener("pointerdown", (ev) => {
    sp.setPointerCapture(ev.pointerId); sp.classList.add("drag");
    const top = col.getBoundingClientRect().top, max = col.clientHeight - 120;
    const move = (e) => { const v = Math.max(120, Math.min(max, e.clientY - top)); col.style.setProperty("--h3d", v + "px"); store.set("h3d", v); st.dirty = true; };
    const up = () => { sp.classList.remove("drag"); sp.removeEventListener("pointermove", move); sp.removeEventListener("pointerup", up); };
    sp.addEventListener("pointermove", move); sp.addEventListener("pointerup", up);
  });
})();
$("graphClear").onclick = () => { st.graphed.clear(); store.set("graphed", []); paintSwatches(); renderLensCard(current() || {}); updateGraphHead(); st.dirty = true; };
$("filter").oninput = (ev) => { st.filter = ev.target.value; scheduleInspector(true); };

document.querySelectorAll("[data-view]").forEach((b) => b.onclick = () => {
  st.view = b.dataset.view;
  document.querySelectorAll("[data-view]").forEach((x) => x.classList.toggle("on", x === b));
  $("tree").hidden = st.view !== "tree"; $("filter").hidden = st.view !== "tree"; $("jsonView").hidden = st.view !== "json";
  scheduleInspector(true);
});
function segInit(id, attr, key, onSet) {
  document.querySelectorAll(`#${id} button`).forEach((b) => {
    b.classList.toggle("on", String(st[key]) === b.dataset[attr]);
    b.onclick = () => {
      st[key] = attr === "win" ? +b.dataset[attr] : b.dataset[attr]; store.set(key, st[key]);
      document.querySelectorAll(`#${id} button`).forEach((x) => x.classList.toggle("on", x === b));
      st.dirty = true; onSet && onSet();
    };
  });
}
segInit("winSeg", "win", "win");
segInit("modeSeg", "mode", "mode");

document.addEventListener("keydown", (ev) => {
  if (ev.target.tagName === "INPUT") return;
  if (ev.code === "Space") { ev.preventDefault(); setPaused(!st.paused); }
  else if (ev.key === "c" || ev.key === "C") capture();
  else if (ev.key === "r" || ev.key === "R") toggleRec();
});

// settings
const settings = $("settings");
$("listenBtn").onclick = () => {
  const l = st.listener || { port: 55555, groups: "1-200", interfaces: [] };
  $("cfgPort").value = l.port; $("cfgGroups").value = l.groups;
  $("cfgIfaces").innerHTML = `<div>${l.joined || 0} multicast membership(s)${l.joinErrors ? `, ${l.joinErrors} failed` : ""}</div>` + (l.interfaces || []).map((i) => `<div>• ${esc(i)}</div>`).join("");
  settings.hidden = false; $("cfgPort").focus();
};
$("cfgCancel").onclick = () => settings.hidden = true;
settings.addEventListener("click", (ev) => { if (ev.target === settings) settings.hidden = true; });
$("settingsForm").onsubmit = async (ev) => {
  ev.preventDefault();
  const r = await fetch("/api/config", { method: "POST", body: JSON.stringify({ port: +$("cfgPort").value, groups: $("cfgGroups").value.trim() }) });
  if (r.ok) { settings.hidden = true; toast("Listener restarted"); if (st.es) { st.es.close(); st.es = null; } st.samples = []; }
  else toast(await r.text());
};

{ const ks = [...st.graphed.keys()]; st.graphed.clear(); for (const k of ks) st.graphed.set(k, pickSlot(k, new Set(st.graphed.values()))); }
window.OTIO = { st, store, getPath };
setInterval(() => { analyzeFieldRates(); renderLensCard(current() || {}); }, 500);
updateGraphHead();
connectSources();
requestAnimationFrame(draw);
})();
