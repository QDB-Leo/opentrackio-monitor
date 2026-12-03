"use strict";
// Minimal 3D viewport (canvas 2D, no dependency): stage grid, tracked camera frustum, trail.
// OpenTrackIO convention: right-handed, Z up, camera looks along +Y, rotations intrinsic ZXY (pan, tilt, roll) in degrees.
(() => {
const O = window.OTIO;
const $ = (id) => document.getElementById(id);
const cv = $("view3d"), ctx = cv.getContext("2d");
const D2R = Math.PI / 180;
const C = {
  grid: "#1a2024", gridMajor: "#283036", x: "#eb6263", y: "#0aac23", z: "#338ced",
  cam: "#e4e8ea", frustum: "#38d39f", trail: [56, 211, 159], text: "#96a1a8", text3: "#5f6a71", parent: "#d28e05",
};
const store = O.store;
const v = Object.assign({ yaw: -125 * D2R, pitch: 28 * D2R, dist: 9, tx: 0, ty: 0, tz: 0.8, follow: false, trail: 10 }, store.get("view3d", {}));
let dirty = true, drag = null, fitPending = true;
const save = () => store.set("view3d", { yaw: v.yaw, pitch: v.pitch, dist: v.dist, tx: v.tx, ty: v.ty, tz: v.tz, follow: v.follow, trail: v.trail });

// ---------- math ----------
const mul = (A, B) => [0, 1, 2].map((i) => [0, 1, 2].map((j) => A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j]));
const mv = (A, p) => [A[0][0] * p[0] + A[0][1] * p[1] + A[0][2] * p[2], A[1][0] * p[0] + A[1][1] * p[1] + A[1][2] * p[2], A[2][0] * p[0] + A[2][1] * p[1] + A[2][2] * p[2]];
function rotZXY(pan, tilt, roll) {
  const a = pan * D2R, b = tilt * D2R, c = roll * D2R;
  const Rz = [[Math.cos(a), -Math.sin(a), 0], [Math.sin(a), Math.cos(a), 0], [0, 0, 1]];
  const Rx = [[1, 0, 0], [0, Math.cos(b), -Math.sin(b)], [0, Math.sin(b), Math.cos(b)]];
  const Ry = [[Math.cos(c), 0, Math.sin(c)], [0, 1, 0], [-Math.sin(c), 0, Math.cos(c)]];
  return mul(mul(Rz, Rx), Ry);
}
const num = (x, d = 0) => (typeof x === "number" && isFinite(x) ? x : d);
function compose(transforms) {
  if (!Array.isArray(transforms) || !transforms.length) return null;
  let R = [[1, 0, 0], [0, 1, 0], [0, 0, 1]], t = [0, 0, 0];
  const chain = [];
  for (const tr of transforms) {
    const tt = tr.translation || {}, rr = tr.rotation || {}, sc = tr.scale || {};
    let Ri = rotZXY(num(rr.pan), num(rr.tilt), num(rr.roll));
    if (tr.scale) Ri = mul(Ri, [[num(sc.x, 1), 0, 0], [0, num(sc.y, 1), 0], [0, 0, num(sc.z, 1)]]);
    const ti = [num(tt.x), num(tt.y), num(tt.z)];
    const rt = mv(R, ti);
    t = [t[0] + rt[0], t[1] + rt[1], t[2] + rt[2]];
    R = mul(R, Ri);
    chain.push({ R, t, id: tr.id || "" });
  }
  return { R, t, chain };
}

// ---------- view / projection ----------
let W = 0, H = 0, eye, fwd, right, up, focal;
function setupView() {
  const cp = Math.cos(v.pitch), sp = Math.sin(v.pitch);
  const dir = [cp * Math.cos(v.yaw), cp * Math.sin(v.yaw), sp]; // from target to eye
  eye = [v.tx + dir[0] * v.dist, v.ty + dir[1] * v.dist, v.tz + dir[2] * v.dist];
  fwd = [-dir[0], -dir[1], -dir[2]];
  right = norm(cross(fwd, [0, 0, 1]));
  if (!isFinite(right[0])) right = [1, 0, 0];
  up = cross(right, fwd);
  focal = (H / 2) / Math.tan(25 * D2R);
}
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function norm(a) { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; }
function toCam(p) { const d = [p[0] - eye[0], p[1] - eye[1], p[2] - eye[2]]; return [d[0] * right[0] + d[1] * right[1] + d[2] * right[2], d[0] * up[0] + d[1] * up[1] + d[2] * up[2], d[0] * fwd[0] + d[1] * fwd[1] + d[2] * fwd[2]]; }
const NEAR = 0.05;
function scr(c) { return [W / 2 + (c[0] / c[2]) * focal, H / 2 - (c[1] / c[2]) * focal]; }
function project(p) { const c = toCam(p); return c[2] > NEAR ? scr(c) : null; }
function line(a, b) {
  let ca = toCam(a), cb = toCam(b);
  if (ca[2] <= NEAR && cb[2] <= NEAR) return false;
  if (ca[2] <= NEAR || cb[2] <= NEAR) {
    const k = (NEAR - ca[2]) / (cb[2] - ca[2]);
    const m = [ca[0] + (cb[0] - ca[0]) * k, ca[1] + (cb[1] - ca[1]) * k, NEAR];
    if (ca[2] <= NEAR) ca = m; else cb = m;
  }
  const sa = scr(ca), sb = scr(cb);
  ctx.moveTo(sa[0], sa[1]); ctx.lineTo(sb[0], sb[1]);
  return true;
}
function stroke(color, w, fn) { ctx.strokeStyle = color; ctx.lineWidth = w; ctx.beginPath(); fn(); ctx.stroke(); }
function label(p, text, color, dx = 4, dy = -4) { const s = project(p); if (!s) return; ctx.fillStyle = color; ctx.fillText(text, s[0] + dx, s[1] + dy); }

// ---------- data ----------
function currentSample() {
  const st = O.st;
  return st.paused ? st.pinned : st.samples[st.samples.length - 1];
}
function lensInfo(e) {
  const s = e && e.s;
  const f = num(s && s.lens && s.lens.pinholeFocalLength, 0) || 35;
  const stat = (s && s.static) || O.st.static;
  const dims = stat && stat.camera && stat.camera.activeSensorPhysicalDimensions;
  const sw = num(dims && dims.width, 0) || 36, sh = num(dims && dims.height, 0) || 20.25;
  return { f, sw, sh };
}

// ---------- drawing ----------
function draw() {
  requestAnimationFrame(draw);
  if (cv.offsetParent === null) return;
  const st = O.st;
  const live = !st.paused && st.samples.length;
  if (!dirty && !live) return;
  dirty = false;
  const dpr = window.devicePixelRatio || 1;
  const r = cv.getBoundingClientRect();
  if (cv.width !== Math.round(r.width * dpr) || cv.height !== Math.round(r.height * dpr)) { cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr); }
  W = r.width; H = r.height;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.font = '11px "Cascadia Mono", Consolas, monospace';
  ctx.lineCap = "round"; ctx.lineJoin = "round";

  const e = currentSample();
  const pose = e && e.s ? compose(e.s.transforms) : null;

  // trail
  const tEnd = st.paused ? st.pauseT : Date.now();
  const t0 = tEnd - v.trail * 1000;
  const trail = [];
  if (pose) {
    const S = st.samples;
    let i = S.length - 1;
    while (i >= 0 && S[i].t >= t0) i--;
    const step = Math.max(1, Math.floor((S.length - i) / 1500));
    for (let k = i + 1; k < S.length; k += step) {
      if (S[k].t > tEnd) break;
      const c = compose(S[k].s && S[k].s.transforms);
      if (c) trail.push([S[k].t, c.t]);
    }
  }

  if (fitPending && pose) { fit(pose, trail); fitPending = false; }
  if (v.follow && pose) { v.tx = pose.t[0]; v.ty = pose.t[1]; v.tz = pose.t[2]; }
  setupView();

  // grid on Z=0, centred near target, extent scaled to distance
  const step = v.dist > 60 ? 10 : v.dist > 25 ? 5 : 1;
  const ext = Math.max(10, Math.ceil(v.dist * 1.6 / step) * step);
  const gx = Math.round(v.tx / step) * step, gy = Math.round(v.ty / step) * step;
  for (let k = -ext; k <= ext; k += step) {
    const major = Math.round((gx + k) / step) * step % (step * 5) === 0;
    stroke(major ? C.gridMajor : C.grid, 1, () => line([gx + k, gy - ext, 0], [gx + k, gy + ext, 0]));
    const majorY = Math.round((gy + k) / step) * step % (step * 5) === 0;
    stroke(majorY ? C.gridMajor : C.grid, 1, () => line([gx - ext, gy + k, 0], [gx + ext, gy + k, 0]));
  }
  // stage axes
  const al = Math.max(0.5, step);
  stroke(C.x, 2, () => line([0, 0, 0], [al, 0, 0])); label([al, 0, 0], "X", C.x);
  stroke(C.y, 2, () => line([0, 0, 0], [0, al, 0])); label([0, al, 0], "Y", C.y);
  stroke(C.z, 2, () => line([0, 0, 0], [0, 0, al])); label([0, 0, al], "Z", C.z);

  if (!pose) {
    ctx.fillStyle = C.text3; ctx.textAlign = "center";
    ctx.font = '12px "Segoe UI", system-ui, sans-serif';
    ctx.fillText(e ? "No transforms in this source" : "No source selected", W / 2, H / 2);
    ctx.textAlign = "left";
    return;
  }

  // trail: drop shadow on the floor + fading 3D path
  if (trail.length > 1) {
    stroke("rgba(56,211,159,0.12)", 1, () => { for (let k = 1; k < trail.length; k++) line([trail[k - 1][1][0], trail[k - 1][1][1], 0], [trail[k][1][0], trail[k][1][1], 0]); });
    const n = 24, [r0, g0, b0] = C.trail;
    for (let b = 0; b < n; b++) {
      const a = Math.floor((b / n) * (trail.length - 1)), z = Math.floor(((b + 1) / n) * (trail.length - 1));
      const alpha = 0.12 + 0.88 * ((b + 1) / n);
      stroke(`rgba(${r0},${g0},${b0},${alpha.toFixed(3)})`, 2, () => { for (let k = a + 1; k <= z; k++) line(trail[k - 1][1], trail[k][1]); });
    }
  }
  // vertical drop line from camera to floor
  ctx.setLineDash([3, 4]);
  stroke(C.text3, 1, () => line(pose.t, [pose.t[0], pose.t[1], 0]));
  ctx.setLineDash([]);

  // parent transforms of the chain
  for (let k = 0; k < pose.chain.length - 1; k++) {
    const c = pose.chain[k], s = 0.25;
    for (const [ax, col] of [[[s, 0, 0], C.x], [[0, s, 0], C.y], [[0, 0, s], C.z]]) {
      const d = mv(c.R, ax); stroke(col, 1.5, () => line(c.t, [c.t[0] + d[0], c.t[1] + d[1], c.t[2] + d[2]]));
    }
    label(c.t, c.id || `transforms[${k}]`, C.parent);
    const nx = k + 1 < pose.chain.length ? pose.chain[k + 1].t : pose.t;
    ctx.setLineDash([2, 3]); stroke(C.parent, 1, () => line(c.t, nx)); ctx.setLineDash([]);
  }

  // camera body + lens + frustum (local: +Y forward, +Z up, +X right).
  // Real cine-camera proportions (~20 cm body), scaled up only when the view is far so it stays visible.
  const { f, sw, sh } = lensInfo(e);
  const k = Math.max(1, v.dist / 6);
  const P = (x, y, z) => { const d = mv(pose.R, [x * k, y * k, z * k]); return [pose.t[0] + d[0], pose.t[1] + d[1], pose.t[2] + d[2]]; };
  const box = (x0, x1, y0, y1, z0, z1) => {
    const q = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]].map((a) => P(...a));
    for (const [a, b] of [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]]) line(q[a], q[b]);
  };
  const o = P(0, 0, 0);
  // frustum: depth chosen so the far rectangle stays about the body's size whatever the focal length
  let L = 0.30, hw = L * (sw / 2) / f;
  if (hw > 0.13) { L = 0.13 * f / (sw / 2); hw = 0.13; }
  const hh = L * (sh / 2) / f;
  const c1 = P(-hw, L, -hh), c2 = P(hw, L, -hh), c3 = P(hw, L, hh), c4 = P(-hw, L, hh);
  stroke(C.frustum, 1.5, () => { line(o, c1); line(o, c2); line(o, c3); line(o, c4); line(c1, c2); line(c2, c3); line(c3, c4); line(c4, c1); });
  stroke(C.frustum, 1.5, () => { const t1 = P(-hw * 0.35, L, hh * 1.12), t2 = P(hw * 0.35, L, hh * 1.12), t3 = P(0, L, hh * 1.12 + hw * 0.3); line(t1, t2); line(t2, t3); line(t3, t1); });
  stroke(C.cam, 1.5, () => {
    box(-0.055, 0.055, -0.17, 0.03, -0.065, 0.065);   // body 11 x 20 x 13 cm, sensor 3 cm behind the mount
    box(-0.04, 0.04, 0.03, 0.12, -0.04, 0.04);        // lens
    box(-0.02, 0.02, -0.12, 0.0, 0.065, 0.09);         // top handle
  });
  // local axes at sensor
  for (const [ax, col] of [[[0.1, 0, 0], C.x], [[0, 0, 0.12], C.z]]) stroke(col, 2, () => line(o, P(...ax)));
  ctx.fillStyle = C.frustum; const so = project(o); if (so) { ctx.beginPath(); ctx.arc(so[0], so[1], 3, 0, 7); ctx.fill(); }

  // HUD
  const last = pose.chain[pose.chain.length - 1];
  const tr = e.s.transforms[e.s.transforms.length - 1] || {};
  const rot = tr.rotation || {};
  const fx = (x, d = 3) => (x >= 0 ? " " : "") + x.toFixed(d);
  const lines = [
    `pos  X${fx(pose.t[0])}  Y${fx(pose.t[1])}  Z${fx(pose.t[2])} m`,
    `rot  P${fx(num(rot.pan), 2)}  T${fx(num(rot.tilt), 2)}  R${fx(num(rot.roll), 2)} °` + (pose.chain.length > 1 ? "  (local)" : ""),
    `${pose.chain.length} transform(s) · ${last.id || "—"} · f ${f.toFixed(1)} mm · trail ${trail.length} pts`,
  ];
  ctx.textAlign = "left"; ctx.textBaseline = "top";
  ctx.fillStyle = "rgba(12,15,17,0.72)"; ctx.fillRect(8, 8, 360, 52);
  lines.forEach((t, k) => { ctx.fillStyle = k < 2 ? "#e4e8ea" : C.text3; ctx.fillText(t, 14, 13 + k * 16); });
  ctx.textBaseline = "alphabetic";
}

function fit(pose, trail) {
  const pts = trail.length ? trail.map((x) => x[1]) : [pose.t];
  pts.push([0, 0, 0]);
  let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const p of pts) for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], p[k]); mx[k] = Math.max(mx[k], p[k]); }
  v.tx = (mn[0] + mx[0]) / 2; v.ty = (mn[1] + mx[1]) / 2; v.tz = (mn[2] + mx[2]) / 2;
  const rad = Math.max(1.5, Math.hypot(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]) / 2);
  v.dist = rad * 2.6; dirty = true; save();
}

// ---------- interaction ----------
cv.addEventListener("contextmenu", (ev) => ev.preventDefault());
cv.addEventListener("pointerdown", (ev) => {
  cv.setPointerCapture(ev.pointerId);
  drag = { x: ev.clientX, y: ev.clientY, pan: ev.button === 2 || ev.button === 1 || ev.shiftKey };
});
cv.addEventListener("pointermove", (ev) => {
  if (!drag) return;
  const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
  drag.x = ev.clientX; drag.y = ev.clientY;
  if (drag.pan) {
    if (v.follow) setFollow(false);
    const k = v.dist / focal;
    v.tx += (-dx * right[0] + dy * up[0]) * k; v.ty += (-dx * right[1] + dy * up[1]) * k; v.tz += (-dx * right[2] + dy * up[2]) * k;
  } else {
    v.yaw -= dx * 0.008;
    v.pitch = Math.max(-1.5, Math.min(1.5, v.pitch + dy * 0.008));
  }
  dirty = true;
});
cv.addEventListener("pointerup", () => { drag = null; save(); });
cv.addEventListener("wheel", (ev) => { ev.preventDefault(); v.dist = Math.max(0.3, Math.min(500, v.dist * Math.exp(ev.deltaY * 0.0012))); dirty = true; save(); }, { passive: false });
cv.addEventListener("dblclick", () => { fitPending = true; dirty = true; });

function setFollow(on) { v.follow = on; $("v3Follow").classList.toggle("on", on); save(); dirty = true; }
$("v3Follow").onclick = () => setFollow(!v.follow);
$("v3Fit").onclick = () => { fitPending = true; dirty = true; };
$("v3Top").onclick = () => { v.pitch = 1.5; v.yaw = -Math.PI / 2; dirty = true; save(); };
$("v3Persp").onclick = () => { v.pitch = 28 * D2R; v.yaw = -125 * D2R; dirty = true; save(); };
document.querySelectorAll("#v3Trail button").forEach((b) => {
  b.classList.toggle("on", +b.dataset.t === v.trail);
  b.onclick = () => { v.trail = +b.dataset.t; document.querySelectorAll("#v3Trail button").forEach((x) => x.classList.toggle("on", x === b)); save(); dirty = true; };
});
$("v3Follow").classList.toggle("on", v.follow);
O.onSourceChange = () => { fitPending = true; dirty = true; };
O.view3dDirty = () => { dirty = true; };
O.view3d = v;
new ResizeObserver(() => { dirty = true; }).observe(cv);
requestAnimationFrame(draw);
})();
