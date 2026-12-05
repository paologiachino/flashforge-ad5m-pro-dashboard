import * as THREE from "three";
import { OrbitControls } from "/vendor/OrbitControls.js";
import { STLLoader } from "/vendor/STLLoader.js";

const $ = (s) => document.querySelector(s);
const fields = {};
for (const el of document.querySelectorAll("[data-field]")) fields[el.dataset.field] = el;

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function srgb(c) { return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }
function rgb(r, g, b) { return [srgb(r), srgb(g), srgb(b)]; }

const TYPE_RGB = {
  1: rgb(0.95, 0.46, 0.30), 2: rgb(0.98, 0.64, 0.42), 3: rgb(0.70, 0.32, 0.18),
  4: rgb(0.82, 0.58, 0.38), 5: rgb(0.96, 0.78, 0.62), 6: rgb(0.62, 0.28, 0.16),
  7: rgb(0.48, 0.22, 0.14), 8: rgb(0.72, 0.42, 0.55), 9: rgb(0.85, 0.55, 0.28),
  10: rgb(0.45, 0.52, 0.38), 11: rgb(0.40, 0.36, 0.32),
};

function decodeToolpath(u8) {
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (String.fromCharCode(u8[0], u8[1], u8[2], u8[3]) !== "FFTP") throw new Error("bad toolpath");
  const n = view.getUint16(6, true);
  const color = [view.getFloat32(8, true), view.getFloat32(12, true), view.getFloat32(16, true)];
  const maxZ = view.getFloat32(20, true);
  const totalVertices = view.getUint32(24, true);
  const layers = [];
  let typeOff = 64 + n * 12 + totalVertices * 12;
  const prefix = [0];
  for (let i = 0; i < n; i++) {
    const off = 64 + i * 12;
    const z = view.getFloat32(off, true);
    const vertexCount = view.getUint32(off + 4, true);
    const posOff = view.getUint32(off + 8, true);
    const positions = new Float32Array(u8.buffer, u8.byteOffset + posOff, vertexCount * 3);
    const types = u8.subarray(typeOff, typeOff + vertexCount);
    typeOff += vertexCount;
    layers.push({ z, vertexCount, positions, types });
    prefix.push(prefix[i] + vertexCount);
  }
  return { meta: { layerCount: n, maxZ, totalVertices, color }, layers, prefix };
}

function fmtDuration(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

function fmtWhen(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(+d)) return "—";
  const diff = (Date.now() - d) / 1000;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 604800) return `${Math.floor(diff / 86400)}d ago`;
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "2-digit" });
}

const fmtG = (g) => (g == null ? "—" : `${Number(g).toFixed(Number(g) < 10 ? 2 : 0)} g`);

// Filament priced off the spool cost the server was configured with.
function fmtCost(grams) {
  const f = state.filament;
  if (grams == null || !f?.perGram) return "—";
  return `${f.currency}${(Number(grams) * f.perGram).toFixed(2)}`;
}
const gAndCost = (g) => (g == null ? "" : `${fmtG(g)} · ${fmtCost(g)}`);
const fmtBytes = (n) => (n > 1e6 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);

// A 27 MB toolpath takes real seconds to arrive, so report progress instead of
// leaving the stage blank.
async function fetchBuffer(url, onProgress) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const total = Number(r.headers.get("content-length")) || 0;
  if (!r.body || !onProgress) return r.arrayBuffer();
  const reader = r.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onProgress(got, total);
  }
  const out = new Uint8Array(got);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out.buffer;
}
const pctOf = (v) => {
  if (v == null || Number.isNaN(Number(v))) return 0;
  const n = Number(v);
  return n <= 1.5 ? n * 100 : n;
};

/* --- 3D stage ---------------------------------------------------------- */

class PrintScene {
  constructor(canvas) {
    this.canvas = canvas;
    this.shown = 0;
    this.target = 0;
    this.loadedJob = "";
    this.model = null;
    this.ghostAmount = 0;
    this.mode = "print";

    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.setClearColor(0x090a0c, 1);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(42, 1, 0.5, 2000);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(90, -170, 120);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.06;
    this.controls.target.set(0, 0, 8);
    this.controls.autoRotate = true;
    this.controls.autoRotateSpeed = 0.55;
    this.controls.minPolarAngle = 0.06;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.05;
    this.controls.minDistance = 40;
    this.controls.maxDistance = 420;
    this.clock = new THREE.Clock();

    this.scene.add(new THREE.AmbientLight(0xffffff, 0.45));
    const key = new THREE.DirectionalLight(0xffe0c0, 1.1);
    key.position.set(80, -40, 160);
    this.scene.add(key);
    const fill = new THREE.DirectionalLight(0x6ea3c8, 0.25);
    fill.position.set(-120, 80, 40);
    this.scene.add(fill);

    this.scene.add(this.#bed(), this.#grid(), this.#volume());

    this.print = new THREE.LineSegments(new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ vertexColors: true }));
    this.ghost = new THREE.LineSegments(new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0, depthWrite: false }));
    this.ghost.visible = false;
    this.hot = new THREE.LineSegments(new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ vertexColors: true }));
    this.print.renderOrder = 2;
    this.hot.renderOrder = 3;
    this.ghost.renderOrder = 1;
    this.scene.add(this.print, this.ghost, this.hot);

    this.reviewMesh = new THREE.Mesh(new THREE.BufferGeometry(),
      new THREE.MeshStandardMaterial({ color: 0xe07a45, roughness: 0.48, metalness: 0.12 }));
    this.reviewMesh.visible = false;
    this.scene.add(this.reviewMesh);

    this.ro = new ResizeObserver(() => this.#resize());
    this.ro.observe(canvas.parentElement);
    this.#resize();
    this.renderer.setAnimationLoop(() => this.#tick());
  }

  #bed() {
    const g = new THREE.Group();
    const plate = new THREE.Mesh(new THREE.BoxGeometry(220, 220, 1.6),
      new THREE.MeshStandardMaterial({ color: 0x1b1612, roughness: 0.72, metalness: 0.18 }));
    plate.position.z = -0.85;
    g.add(plate);
    const rim = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(220, 220, 1.6)),
      new THREE.LineBasicMaterial({ color: 0x4a3a30 }));
    rim.position.z = -0.85;
    g.add(rim);
    return g;
  }

  #grid() {
    const pts = [];
    for (let i = -100; i <= 100; i += 10) {
      if (Math.abs(i) === 100) continue;
      pts.push(-100, i, 0.05, 100, i, 0.05);
      pts.push(i, -100, 0.05, i, 100, 0.05);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
    return new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: 0x2a241c }));
  }

  #volume() {
    const m = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(220, 220, 220)),
      new THREE.LineBasicMaterial({ color: 0x1c2228 }));
    m.position.z = 110;
    return m;
  }

  #resize() {
    const wrap = this.canvas.parentElement;
    const w = wrap.clientWidth || 1;
    const h = wrap.clientHeight || 1;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }

  async loadJob(name) {
    if (!name) return;
    if (name === this.loadedJob && this.model) return;
    if (this._inflight === name) return this._loadP;
    this._inflight = name;
    this._loadP = this.#fetchJob(name);
    try { await this._loadP; }
    finally { if (this._inflight === name) this._inflight = ""; }
  }

  async #fetchJob(name) {
    let buf;
    try {
      buf = await fetchBuffer(
        `/api/model?name=${encodeURIComponent(name)}`,
        (got, total) => showLoading("slicing preview", total
          ? `${fmtBytes(got)} of ${fmtBytes(total)}`
          : fmtBytes(got)),
      );
    } catch {
      hideLoading();
      this.model = null;
      this.loadedJob = "";
      this.print.geometry = new THREE.BufferGeometry();
      this.ghost.geometry = new THREE.BufferGeometry();
      this.hot.geometry = new THREE.BufferGeometry();
      throw new Error("no local gcode");
    }
    showLoading("building toolpath", name);
    // Let the overlay paint before the synchronous decode locks the thread.
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    this.model = decodeToolpath(new Uint8Array(buf));
    this.loadedJob = name;
    this.#buildGeometry();
    this.shown = 0;
    this.#frameModel();
    hideLoading();
  }

  #frameModel() {
    const pos = this.print.geometry.getAttribute("position");
    if (!pos || !pos.count) return;
    this.#frameBox(new THREE.Box3().setFromBufferAttribute(pos));
  }

  #frameBox(box) {
    if (!box) return;
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const radius = Math.max(size.x, size.y, size.z, 20);
    this.controls.target.copy(center);
    this.camera.position.set(
      center.x + radius * 0.85,
      center.y - radius * 1.7,
      center.z + radius * 1.2,
    );
    this.controls.update();
  }

  #buildGeometry() {
    const { layers, prefix, meta } = this.model;
    const pos = new Float32Array(meta.totalVertices * 3);
    const col = new Float32Array(meta.totalVertices * 3);
    let o = 0;
    for (const L of layers) {
      pos.set(L.positions, o * 3);
      for (let i = 0; i < L.vertexCount; i++) {
        const c = TYPE_RGB[L.types[i]] || TYPE_RGB[1];
        col[(o + i) * 3] = c[0];
        col[(o + i) * 3 + 1] = c[1];
        col[(o + i) * 3 + 2] = c[2];
      }
      o += L.vertexCount;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
    this.print.geometry.dispose();
    this.ghost.geometry.dispose();
    this.print.geometry = geo;
    const ghostGeo = new THREE.BufferGeometry();
    ghostGeo.setAttribute("position", geo.getAttribute("position"));
    ghostGeo.setAttribute("color", geo.getAttribute("color"));
    this.ghost.geometry = ghostGeo;
    this.print.userData.prefix = prefix;
  }

  setGhost(pct) {
    this.ghostAmount = Math.max(0, Math.min(1, Number(pct) / 100));
    this.ghost.material.opacity = this.ghostAmount;
    if (this.model) this.#applyShown(this.shown);
  }

  setMode(mode) {
    this.mode = mode === "review" ? "review" : "print";
    this.#applyMode();
  }

  async loadStl(url, label = "") {
    const buf = await fetchBuffer(url, (got, total) => showLoading("loading model", total
      ? `${fmtBytes(got)} of ${fmtBytes(total)}`
      : fmtBytes(got)));
    showLoading("building mesh", label);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const geo = new STLLoader().parse(buf);
    geo.computeVertexNormals();
    geo.computeBoundingBox();
    const b = geo.boundingBox;
    geo.translate(-(b.min.x + b.max.x) / 2, -(b.min.y + b.max.y) / 2, -b.min.z);
    geo.computeBoundingBox();
    this.reviewMesh.geometry.dispose();
    this.reviewMesh.geometry = geo;
    this.#frameBox(geo.boundingBox);
    this.#applyMode();
    hideLoading();
    const s = geo.boundingBox.getSize(new THREE.Vector3());
    return { x: s.x, y: s.y, z: s.z };
  }

  clearStl() {
    this.reviewMesh.geometry.dispose();
    this.reviewMesh.geometry = new THREE.BufferGeometry();
    this.reviewMesh.visible = false;
  }

  frameCurrent() {
    if (this.mode === "review") {
      const pos = this.reviewMesh.geometry.getAttribute("position");
      if (!pos?.count) return;
      this.reviewMesh.geometry.computeBoundingBox();
      this.#frameBox(this.reviewMesh.geometry.boundingBox);
      return;
    }
    this.#frameModel();
  }

  #applyMode() {
    const review = this.mode === "review";
    this.print.visible = !review;
    this.ghost.visible = !review && this.ghost.visible;
    this.hot.visible = !review && this.hot.visible;
    this.reviewMesh.visible = review && Boolean(this.reviewMesh.geometry.getAttribute("position")?.count);
  }

  setTargetLayer(layer) {
    if (!this.model) return;
    this.target = Math.max(0, Math.min(Number(layer) || 0, this.model.meta.layerCount));
  }

  #tick() {
    const dt = Math.min(0.05, this.clock.getDelta());
    if (this.model) {
      const gap = this.target - this.shown;
      if (Math.abs(gap) < 0.01) this.shown = this.target;
      else {
        const speed = Math.abs(gap) > 2 ? Math.abs(gap) / 3.2 : 1.4;
        this.shown += Math.sign(gap) * Math.min(Math.abs(gap), speed * dt);
      }
      this.#applyShown(this.shown);
    }
    this.controls.update();
    this.#applyMode();
    this.renderer.render(this.scene, this.camera);
  }

  #applyShown(layerFloat) {
    const prefix = this.print.userData.prefix;
    if (!prefix) return;
    const maxL = prefix.length - 1;
    const L = Math.max(0, Math.min(layerFloat, maxL));
    const i = Math.floor(L);
    const frac = L - i;
    const next = prefix[Math.min(i + 1, maxL)] ?? prefix[i];
    let verts = prefix[i] + Math.floor(frac * (next - prefix[i]));
    verts &= ~1;
    this.print.geometry.setDrawRange(0, verts);

    let rest = prefix[maxL] - verts;
    if (rest < 0) rest = 0;
    rest &= ~1;
    this.ghost.geometry.setDrawRange(verts, rest);
    this.ghost.visible = this.ghostAmount > 0.004 && rest > 0;
    this.ghost.material.opacity = this.ghostAmount;

    const hotIndex = Math.max(0, Math.min(Math.ceil(this.target) - 1, maxL - 1));
    this.#paintHot(hotIndex, this.target >= 1 && Math.abs(this.shown - this.target) < 0.8);
  }

  #paintHot(index, on) {
    if (!on || !this.model || index < 0) { this.hot.visible = false; return; }
    const L = this.model.layers[index];
    if (!L) { this.hot.visible = false; return; }
    if (this.hot.userData.index === index) { this.hot.visible = true; return; }
    const col = new Float32Array(L.vertexCount * 3);
    const c = rgb(1, 0.93, 0.78);
    for (let i = 0; i < L.vertexCount; i++) {
      col[i * 3] = c[0]; col[i * 3 + 1] = c[1]; col[i * 3 + 2] = c[2];
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(L.positions), 3));
    geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
    this.hot.geometry.dispose();
    this.hot.geometry = geo;
    this.hot.userData.index = index;
    this.hot.visible = true;
  }
}

/* --- state ------------------------------------------------------------- */

const loadingEl = $("#loading");
const loadingText = $("#loading-text");
const loadingSub = $("#loading-sub");

function showLoading(text = "loading model", sub = "") {
  loadingText.textContent = text;
  loadingSub.textContent = sub;
  loadingEl.hidden = false;
}

function hideLoading() {
  loadingEl.hidden = true;
}

const scene = new PrintScene($("#view"));
const note = $("#stage-note");
const rail = $("#progress-rail");
const stateEl = $(".state");
const modesEl = $("#modes");

const state = {
  view: "print",
  status: { online: false, detail: null },
  queue: [],
  pendingReviews: [],
  project: null,     // open project detail
  item: null,        // item under review
  search: "",
  tag: "",
  live: localStorage.getItem("autoRefresh") !== "0",
  pollMs: 2000,
  filament: { spoolGrams: 1100, spoolCost: 20, currency: "$", perGram: 20 / 1100 },
};

async function api(path, opts = {}) {
  const r = await fetch(path, {
    method: opts.method || "GET",
    headers: opts.body ? { "Content-Type": "application/json" } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  if (!r.ok) throw new Error(data?.error || `HTTP ${r.status}`);
  return data;
}

/* --- prompt sheet ------------------------------------------------------ */

const sheet = $("#sheet");
let sheetResolve = null;

function ask(title, placeholder = "", initial = "") {
  $("#sheet-title").textContent = title;
  const input = $("#sheet-input");
  input.placeholder = placeholder;
  input.value = initial;
  sheet.hidden = false;
  input.focus();
  return new Promise((res) => { sheetResolve = res; });
}

function closeSheet(value) {
  sheet.hidden = true;
  const r = sheetResolve;
  sheetResolve = null;
  if (r) r(value);
}

$("#sheet-cancel").addEventListener("click", () => closeSheet(null));
$("#sheet-ok").addEventListener("click", () => closeSheet($("#sheet-input").value.trim()));
sheet.addEventListener("click", (e) => { if (e.target === sheet) closeSheet(null); });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !sheet.hidden) closeSheet(null);
});

/* --- view routing ------------------------------------------------------ */

function setView(view) {
  const changed = view !== state.view;
  state.view = view;
  document.body.dataset.view = view;
  // On a phone the page scrolls, so a new view would otherwise open part-way down.
  if (changed) window.scrollTo(0, 0);
  const navView = view === "review" ? "projects" : view;
  for (const b of modesEl.querySelectorAll("button")) {
    b.classList.toggle("on", b.dataset.view === navView);
  }
  scene.setMode(view === "review" ? "review" : "print");
  scene.frameCurrent();
  render();
}

for (const b of modesEl.querySelectorAll("button")) {
  b.addEventListener("click", () => {
    if (b.dataset.view === "projects") { state.project = null; state.item = null; }
    setView(b.dataset.view);
    if (b.dataset.view === "history") loadHistory();
    if (b.dataset.view === "settings") loadSettings();
  });
}

/* --- auto refresh ------------------------------------------------------ */

const liveToggle = $("#live-toggle");
const refreshNote = $("#refresh-note");

function paintRefresh() {
  liveToggle.setAttribute("aria-checked", state.live ? "true" : "false");
  refreshNote.textContent = state.live
    ? `polling every ${Math.round(state.pollMs / 1000)}s`
    : `paused — ${state.status.ts ? `read ${fmtWhen(new Date(state.status.ts).toISOString())}` : "no reading yet"}`;
}

liveToggle.addEventListener("click", () => {
  state.live = !state.live;
  localStorage.setItem("autoRefresh", state.live ? "1" : "0");
  paintRefresh();
  connectLive();          // reconnect so the server learns this viewer's choice
  if (state.live) refreshNow();
});

async function refreshNow() {
  const btn = $("#refresh-now");
  btn.disabled = true;
  btn.textContent = "…";
  try { applyState(await api("/api/refresh", { method: "POST" })); }
  catch (e) { setNote(String(e.message)); }
  finally { btn.disabled = false; btn.textContent = "Refresh"; }
}
$("#refresh-now").addEventListener("click", refreshNow);

/* --- camera ------------------------------------------------------------ */

// Off by default and never remembered: the stream costs the printer and the
// Wi-Fi something for as long as it is open, so it only runs when asked for.
const camToggle = $("#camera-toggle");
const camFrame = $("#camera-frame");
const camImg = $("#camera-img");
const camNote = $("#camera-note");
let camOn = false;
let camRetry = null;

function camConnect() {
  clearTimeout(camRetry);
  camNote.textContent = "connecting…";
  camImg.src = `/api/camera/stream?t=${Date.now()}`;
}

function camDisconnect() {
  clearTimeout(camRetry);
  // Swapping src is what makes Safari actually close an MJPEG request.
  camImg.src = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
}

function setCamera(on) {
  camOn = on;
  camFrame.hidden = !on;
  camToggle.textContent = on ? "Hide camera" : "Show camera";
  camToggle.setAttribute("aria-expanded", on ? "true" : "false");
  if (on) camConnect(); else camDisconnect();
}

camToggle.addEventListener("click", () => setCamera(!camOn));
camImg.addEventListener("load", () => {
  if (camOn && camImg.src.includes("/api/camera/")) camNote.textContent = "live";
});
camImg.addEventListener("error", () => {
  if (!camOn || !camImg.src.includes("/api/camera/")) return;
  camNote.textContent = "camera unreachable, retrying…";
  camRetry = setTimeout(camConnect, 5000);
});

$("#camera-full").addEventListener("click", () => {
  const full = camImg.requestFullscreen || camImg.webkitRequestFullscreen;
  // iPhone Safari has no fullscreen for images, so open the stream on its own.
  if (full) full.call(camImg); else window.open("/api/camera/stream", "_blank", "noopener");
});

// A hidden tab keeps nothing open.
document.addEventListener("visibilitychange", () => {
  if (!camOn) return;
  if (document.hidden) camDisconnect(); else camConnect();
});

/* --- settings ---------------------------------------------------------- */

const settingsForm = $("#settings-form");
const settingsStatus = $("#settings-status");

function settingsSay(text, tone = "") {
  settingsStatus.textContent = text;
  settingsStatus.dataset.tone = tone;
}

function settingsBody() {
  const f = settingsForm.elements;
  return {
    ip: f.ip.value.trim(),
    serial: f.serial.value.trim(),
    checkCode: f.checkCode.value.trim(),
    model: f.model.value,
    camera: f.camera.checked,
    cameraUrl: f.cameraUrl.value.trim(),
  };
}

function fillSettings(s) {
  const f = settingsForm.elements;
  f.ip.value = s.ip || "";
  f.serial.value = s.serial || "";
  f.checkCode.value = "";
  f.checkCode.placeholder = s.checkCodeSet ? "saved — leave empty to keep it" : "from the printer screen";
  f.checkCode.required = !s.checkCodeSet;
  $("#settings-model").innerHTML = s.models
    .map((m) => `<option value="${esc(m)}">${m ? esc(m) : "Detect automatically"}</option>`).join("");
  f.model.value = s.model || "";
  $("#settings-detected").textContent = s.detectedModel ? `Printer reports: ${s.detectedModel}` : "";
  f.camera.checked = s.camera;
  f.cameraUrl.placeholder = s.cameraUrlInUse || "http://<printer-ip>:8080/?action=stream";
  f.cameraUrl.value = s.cameraUrl || "";
  $("#settings-camera-note").textContent = "Leave empty to use the address the printer reports.";
  $("#settings-file").textContent = s.file ? `Saved to ${s.file} (readable only by your user).` : "";

  const banner = $("#settings-banner");
  const notes = [];
  if (!s.canEdit) notes.push("Settings can only be changed from a browser on the computer that runs the dashboard.");
  if (s.envLocked.length) notes.push(`Set by environment variables, so changes here are ignored: ${s.envLocked.join(", ")}.`);
  if (!s.configured && s.canEdit) notes.push("No printer configured yet. Fill in the fields below, test, then save.");
  banner.hidden = !notes.length;
  banner.textContent = notes.join(" ");
  for (const el of settingsForm.querySelectorAll("input, select, button")) el.disabled = !s.canEdit;
}

async function loadSettings() {
  try { fillSettings(await api("/api/settings")); settingsSay(""); }
  catch (e) { settingsSay(String(e.message), "bad"); }
}

async function withBusy(btn, label, fn) {
  const was = btn.textContent;
  btn.disabled = true;
  btn.textContent = label;
  try { await fn(); } finally { btn.disabled = false; btn.textContent = was; }
}

$("#settings-test").addEventListener("click", (e) => withBusy(e.currentTarget, "Testing…", async () => {
  settingsSay("contacting the printer…");
  try {
    const r = await api("/api/settings/test", { method: "POST", body: settingsBody() });
    if (r.ok) settingsSay(`Connected: ${r.model}, firmware ${r.firmware}, ${r.status}${r.camera ? ", camera found" : ""}.`, "ok");
    else settingsSay(`Could not connect: ${r.error}`, "bad");
  } catch (err) { settingsSay(String(err.message), "bad"); }
}));

$("#settings-discover").addEventListener("click", (e) => withBusy(e.currentTarget, "…", async () => {
  const out = $("#settings-found");
  out.textContent = "scanning the local network (about 10 s)…";
  try {
    const r = await api("/api/settings/discover", { method: "POST" });
    if (!r.found.length) { out.textContent = `Nothing answered on port 8898 in ${r.scanned.join(", ")}. Is LAN mode on?`; return; }
    out.innerHTML = `Found: ${r.found.map((ip) => `<button type="button" class="linkish" data-ip="${esc(ip)}">${esc(ip)}</button>`).join(" ")}`;
    for (const b of out.querySelectorAll("[data-ip]")) {
      b.addEventListener("click", () => { settingsForm.elements.ip.value = b.dataset.ip; });
    }
    if (r.found.length === 1) settingsForm.elements.ip.value = r.found[0];
  } catch (err) { out.textContent = String(err.message); }
}));

settingsForm.addEventListener("submit", (e) => {
  e.preventDefault();
  withBusy($("#settings-save"), "Saving…", async () => {
    try {
      fillSettings(await api("/api/settings", { method: "POST", body: settingsBody() }));
      settingsSay("Saved. The dashboard now uses these settings.", "ok");
    } catch (err) { settingsSay(String(err.message), "bad"); }
  });
});

/* --- filament change --------------------------------------------------- */
//
// One button per step; the server re-checks every step against the printer
// (idle, nozzle hot enough). While the panel is open the nozzle is read every
// two seconds over the G-code port.

const fil = { info: null, timer: null, busy: false, filled: false };
const filWizard = $("#fil-wizard");
const filOpenBtn = $("#fil-open");
const filFrom = $("#fil-from");
const filTo = $("#fil-to");

function filSay(text, tone = "") {
  const el = $("#fil-msg");
  el.textContent = text;
  el.dataset.tone = tone;
}

function paintLoaded(m) {
  $("#fil-loaded").innerHTML = m
    ? `<span class="fil-swatch" style="background:${esc(m.color || "transparent")}"></span>loaded: ${esc(m.type)}${m.name ? ` · ${esc(m.name)}` : ""}`
    : "loaded: not recorded";
}

const PRINTING = ["printing", "pause", "paused", "pausing", "busy"];

function paintFilament() {
  const info = fil.info;
  if (!info) return;
  paintLoaded(info.loaded);
  const types = Object.keys(info.temps);
  if (!fil.filled) {
    const opts = types.map((t) => `<option value="${esc(t)}">${esc(t)} · ${info.temps[t]}°</option>`).join("");
    filFrom.innerHTML = opts;
    filTo.innerHTML = opts;
    filFrom.value = info.loaded?.type || "PLA";
    filTo.value = types.find((t) => t !== filFrom.value) || "PLA";
    fil.filled = true;
  }
  const ch = info.change;
  if (ch) { filFrom.value = ch.from; filTo.value = ch.to; }
  filFrom.disabled = filTo.disabled = Boolean(ch);

  const r = info.reading;
  const temp = ch ? ch.temp : Math.max(info.temps[filFrom.value] || 0, info.temps[filTo.value] || 0);
  const hot = Boolean(ch && r && r.nozzle >= ch.temp - info.slack);
  const tempEl = $("#fil-temp");
  tempEl.textContent = r && r.nozzle != null
    ? `nozzle ${r.nozzle.toFixed(0)}° → ${Number(r.target || 0).toFixed(0)}°${r.machine && r.machine !== "READY" ? ` · ${r.machine}` : ""}`
    : "nozzle —";
  tempEl.dataset.hot = r && r.nozzle > 50 ? "1" : "";
  $("#fil-heat-note").textContent = ch
    ? (hot ? `at temperature for ${ch.from} → ${ch.to}` : `heating to ${ch.temp}° for ${ch.from} → ${ch.to}…`)
    : `heats the nozzle to ${temp}°, the bed stays off`;

  const printing = PRINTING.includes(state.status?.detail?.status) || (r && r.machine && r.machine !== "READY");
  const can = info.canControl && !fil.busy && !printing;
  const btn = (s) => filWizard.querySelector(`[data-fil="${s}"]`);
  btn("heat").disabled = !can;
  for (const s of ["unload", "load", "purge"]) btn(s).disabled = !can || !hot;
  btn("finish").disabled = !can || !ch;
  btn("record").disabled = !info.canControl || fil.busy || Boolean(ch);
  btn("cancel").disabled = fil.busy || !ch;
  btn("finish").classList.toggle("go", Boolean(ch && ["load", "purge"].includes(ch.step)));

  if (!info.canControl) filSay("Filament change works only from the computer running the dashboard (config.json: allowRemoteSettings).", "bad");
  else if (printing && !fil.busy) filSay("A print is running or paused: filament change is locked.", "bad");
}

async function filRefresh(withReading) {
  try {
    fil.info = await api(withReading ? "/api/filament/reading" : "/api/filament");
  } catch (e) {
    if (withReading && !fil.busy) filSay(String(e.message), "bad");
    if (!fil.info) return;
  }
  paintFilament();
}

function filPoll(on) {
  clearInterval(fil.timer);
  fil.timer = on ? setInterval(() => { if (!document.hidden) filRefresh(true); }, 2000) : null;
}

filOpenBtn.addEventListener("click", async () => {
  const open = filWizard.hidden;
  filWizard.hidden = !open;
  filOpenBtn.setAttribute("aria-expanded", String(open));
  filOpenBtn.textContent = open ? "Close" : "Change filament";
  filPoll(open);
  if (open) { filSay(""); await filRefresh(true); }
});

for (const sel of [filFrom, filTo]) sel.addEventListener("change", paintFilament);

const FIL_CONFIRM = {
  heat: (t) => `Heat the nozzle to ${t} °C now? The bed stays off. Stay near the printer.`,
  unload: () => "Unload: the extruder will push 8 mm, then pull the filament back about 85 mm. Go?",
  load: () => "Load: is the new filament pushed into the extruder until it stops? The extruder will feed about 90 mm and purge it through the nozzle.",
  record: () => `Save ${filTo.value} as the loaded filament without moving the printer?`,
};

const FIL_DONE = {
  heat: (i) => `Heating to ${i.change.temp}°. Unload unlocks at ${i.change.temp - i.slack}°.`,
  unload: () => "Unloading. When the extruder stops, press the lever and pull the old filament out.",
  load: () => "Loading: the new plastic should come out of the nozzle in a few seconds.",
  purge: () => "Purging 20 mm.",
  finish: (i) => `Done: ${i.loaded.type} loaded, heater off. Slicing now defaults to ${i.loaded.type}.`,
  cancel: () => "Cancelled, heater off.",
  record: (i) => `Saved: ${i.loaded.type} loaded.`,
};

filWizard.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-fil]");
  if (!b || b.disabled) return;
  const step = b.dataset.fil;
  const temp = Math.max(fil.info.temps[filFrom.value], fil.info.temps[filTo.value]);
  if (FIL_CONFIRM[step] && !confirm(FIL_CONFIRM[step](temp))) return;
  fil.busy = true;
  paintFilament();
  filSay("sending…");
  const body = { step, from: filFrom.value, to: filTo.value };
  if (step === "finish" || step === "record") {
    body.type = filTo.value;
    body.name = $("#fil-name").value.trim();
    body.color = $("#fil-color").value;
  }
  try {
    fil.info = await api("/api/filament", { method: "POST", body });
    filSay(FIL_DONE[step](fil.info), "ok");
    if (step === "finish" || step === "record") $("#fil-name").value = "";
  } catch (err) {
    filSay(String(err.message), "bad");
  } finally {
    fil.busy = false;
    paintFilament();
  }
});

filRefresh(false);

/* --- status ------------------------------------------------------------ */

function setNote(text) {
  if (!text) { note.hidden = true; return; }
  note.hidden = false;
  note.textContent = text;
}

const setField = (k, v) => { if (fields[k]) fields[k].textContent = v; };

function applyState(msg) {
  if (!msg) return;
  state.status = msg;
  state.queue = msg.queue || [];
  state.pendingReviews = msg.pendingReviews || [];
  if (msg.pollMs) state.pollMs = msg.pollMs;
  if (msg.filament?.perGram) state.filament = msg.filament;

  const d = msg.detail || {};
  const online = Boolean(msg.online);

  if (msg.model) {
    $("#model-name").textContent = msg.model;
    document.title = `${msg.model} · dashboard`;
  }
  const camBlock = $("#camera-block");
  if (msg.camera === false && !camBlock.hidden) { setCamera(false); camBlock.hidden = true; }
  else if (msg.camera !== false) camBlock.hidden = false;
  const status = online ? (d.status || "unknown") : (msg.ts ? "offline" : "not polled");
  stateEl.dataset.state = status;
  stateEl.dataset.stale = msg.stale && !state.live ? "1" : "";
  setField("status", status);

  setField("identity", online
    ? `${d.ipAddr || ""} · fw ${d.firmwareVersion || "?"}`
    : (msg.error || "printer not read yet"));

  const job = d.printFileName || "";
  setField("job", job || "no job");

  const layer = Number(d.printLayer) || 0;
  const layers = Number(d.targetPrintLayer) || 0;
  setField("layer", layer || "—");
  setField("layers", layers || "—");

  const pct = pctOf(d.printProgress);
  setField("pct", job ? `${pct.toFixed(1)}%` : "—");
  rail.style.width = job ? `${Math.min(100, pct)}%` : "0";

  setField("elapsed", job ? fmtDuration(d.printDuration) : "—");
  setField("remaining", job ? fmtDuration(d.estimatedTime) : "—");

  const noz = d.rightTemp ?? d.leftTemp;
  const nozT = d.rightTargetTemp ?? d.leftTargetTemp;
  setField("noz", noz != null ? `${Number(noz).toFixed(1)}°` : "—");
  setField("nozTarget", nozT != null ? `${Number(nozT).toFixed(0)}°` : "—");
  setField("bed", d.platTemp != null ? `${Number(d.platTemp).toFixed(1)}°` : "—");
  setField("bedTarget", d.platTargetTemp != null ? `${Number(d.platTargetTemp).toFixed(0)}°` : "—");
  $("#noz-bar").style.width = `${Math.min(100, (Number(noz) || 0) / 280 * 100)}%`;
  $("#bed-bar").style.width = `${Math.min(100, (Number(d.platTemp) || 0) / 110 * 100)}%`;

  setField("filament", d.rightFilamentType || d.leftFilamentType || "—");
  setField("speed", d.currentPrintSpeed ? `${d.currentPrintSpeed} mm/s (${d.printSpeedAdjust}%)` : "—");
  setField("fan", d.coolingFanSpeed != null ? `${d.coolingFanSpeed}%` : "—");
  setField("zoff", d.zAxisCompensation != null ? `${Number(d.zAxisCompensation).toFixed(3)} mm` : "—");
  setField("nozzleModel", d.nozzleModel || "—");
  setField("fw", d.firmwareVersion || "—");
  setField("disk", d.remainingDiskSpace != null ? `${Number(d.remainingDiskSpace).toFixed(1)} GB` : "—");

  const printing = ["printing", "pause", "paused"].includes(status);

  if (state.view === "print") {
    if (msg.configured === false) setNote("no printer configured — open Settings");
    else if (!online && msg.ts) setNote("printer offline");
    else if (!msg.ts) setNote("auto refresh is off — tap Refresh for a reading");
    else if (printing && layer === 0) setNote("levelling / heating — plastic has not started");
    else setNote("");

    if (job) {
      if (job !== scene.loadedJob && !scene.model) showLoading("slicing preview", job);
      scene.loadJob(job)
        .then(() => scene.setTargetLayer(printing ? layer : scene.model?.meta.layerCount || 0))
        .catch(() => {
          hideLoading();
          setNote("no local g-code for this job — status only");
        });
    }
  }

  const badge = state.pendingReviews.length;
  modesEl.querySelector("[data-view='projects']").dataset.badge = badge ? String(badge) : "";
  const ready = state.queue.filter((q) => q.state === "waiting" || q.state === "ready").length;
  modesEl.querySelector("[data-view='queue']").dataset.badge = ready ? String(ready) : "";

  if (filWizard.hidden && "loadedFilament" in msg) paintLoaded(msg.loadedFilament);
  if (!filWizard.hidden) paintFilament();

  paintRefresh();
  paintUpNext();
  render();
}

function paintUpNext() {
  const el = $("#up-next");
  const next = state.queue.find((q) => q.state === "ready") ||
    state.queue.find((q) => q.state === "waiting");
  if (!next || state.view !== "print") { el.hidden = true; return; }
  const d = state.status.detail || {};
  const busy = state.status.online && ["printing", "pause", "paused"].includes(String(d.status || "").toLowerCase());
  el.hidden = false;
  el.innerHTML = `
    <div class="k">up next</div>
    <div class="next-name">${esc(next.item_name)}</div>
    <div class="tiny mono">${esc(next.project_name)} · ${next.state}</div>
    ${next.state !== "waiting"
      ? `<div class="tiny">released — waiting for the agent to slice and send it</div>`
      : busy
        ? `<div class="tiny">waiting for the current print to finish</div>`
        : `<button type="button" class="ghost-btn" data-release="${next.id}">Bed clear — release</button>`}
  `;
}

/* --- rendering --------------------------------------------------------- */

function render() {
  if (state.view === "projects") renderProjects();
  if (state.view === "queue") renderQueue();
  if (state.view === "review") renderReviewBar();
}

let projectCache = { projects: [], tags: [] };

async function loadProjects() {
  const q = new URLSearchParams();
  if (state.search) q.set("q", state.search);
  if (state.tag) q.set("tag", state.tag);
  projectCache = await api(`/api/projects?${q}`);
  renderProjects(true);
}

async function renderProjects(force = false) {
  const body = $("#projects-body");
  // Status updates re-render this view every few seconds; never do it under
  // someone who is typing a tag.
  const typing = document.activeElement;
  if (!force && typing && body.contains(typing) && typing.matches("input, textarea")) return;

  if (pendingImport) return renderImportPreview(body);
  if (state.project) return renderProjectDetail(body);

  $("#tag-row").innerHTML = projectCache.tags
    .map((t) => `<button type="button" class="tag ${state.tag === t.name ? "on" : ""}" data-tag="${esc(t.name)}">${esc(t.name)}</button>`)
    .join("");

  const notice = projectEdit.notice ? `<p class="notice" role="status">${esc(projectEdit.notice)}</p>` : "";
  if (!projectCache.projects.length) {
    body.innerHTML = `${notice}<p class="empty">${state.search || state.tag
      ? "Nothing matches." : "No projects yet. The agent creates one when it starts a design."}</p>`;
    return;
  }

  body.innerHTML = `${notice}<div class="cards">${projectCache.projects.map((p) => `
    <article class="card" data-project="${esc(p.slug)}">
      <div class="card-head">
        <span class="card-name">${esc(p.name)}</span>
        ${p.pending_count ? `<span class="pill" data-status="pending">${p.pending_count} to review</span>` : ""}
      </div>
      <div class="card-sub">${p.item_count} item${p.item_count === 1 ? "" : "s"} · ${p.approved_count} approved · ${fmtWhen(p.updated_at)}</div>
      ${p.notes ? `<div class="card-notes">${esc(p.notes)}</div>` : ""}
      ${p.tags.length ? `<div class="tag-row">${p.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</div>` : ""}
    </article>`).join("")}</div>`;
}

/* --- export / import / MakerWorld -------------------------------------- */

// The chosen archive stays in memory between the preview and the real import.
let pendingImport = null;

async function postZip(file, params) {
  const r = await fetch(`/api/import?${new URLSearchParams({ ...params, name: file.name })}`, {
    method: "POST",
    headers: { "Content-Type": "application/zip" },
    body: file,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

function renderImportPreview(body) {
  const { file, plan, result } = pendingImport;
  const rows = (result || plan).projects.map((p) => {
    const what = result
      ? (p.imported ? (p.action === "copy" ? `imported as ${p.slug}` : "imported") : p.action === "failed" ? `failed: ${p.error}` : "skipped (already here)")
      : (p.action === "new" ? "new" : "already here");
    return `<div class="row"><div class="row-main"><div class="row-name">${esc(p.name)}</div>
      <div class="row-sub">${p.items} item${p.items === 1 ? "" : "s"} · ${p.files} file${p.files === 1 ? "" : "s"} · ${fmtBytes(p.bytes)}</div></div>
      <span class="pill" data-status="${p.action === "new" || p.imported ? "approved" : p.action === "failed" ? "rejected" : "pending"}">${esc(what)}</span></div>`;
  }).join("");
  const existing = plan.projects.filter((p) => p.action !== "new").length;
  body.innerHTML = `
    <div class="detail-title">${result ? "Import finished" : "Import preview"}</div>
    <p class="tiny">${esc(file.name)} · ${esc(plan.format)}${plan.exportedAt ? ` · exported ${esc(fmtWhen(plan.exportedAt))}` : ""}</p>
    <div class="rows">${rows}</div>
    <div class="project-actions">
      ${result ? `<button type="button" class="go" data-import-cancel>Done</button>` : `
        <button type="button" class="ghost-btn" data-import-cancel>Cancel</button>
        ${existing ? `<button type="button" class="ghost-btn" data-import-mode="copy">Import all (copy ${existing} existing)</button>` : ""}
        <button type="button" class="go" data-import-mode="skip">${existing ? "Import new only" : "Import"}</button>`}
    </div>
    <p class="tiny">Nothing already here is ever overwritten: existing projects are skipped, or imported again under a new name.</p>`;
}

async function runImport(mode) {
  const { file } = pendingImport;
  const body = $("#projects-body");
  for (const b of body.querySelectorAll("button")) b.disabled = true;
  try {
    pendingImport.result = await postZip(file, { mode });
    await loadProjects();
  } catch (err) { setNote(String(err.message)); pendingImport = null; await loadProjects(); }
}

$("#import-btn").addEventListener("click", () => $("#import-file").click());
$("#import-file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  state.project = null;
  $("#projects-body").innerHTML = `<p class="empty">Reading ${esc(file.name)}…</p>`;
  try {
    pendingImport = { file, plan: await postZip(file, { dryRun: "1" }) };
  } catch (err) {
    pendingImport = null;
    $("#projects-body").innerHTML = `<p class="empty">Import failed: ${esc(err.message)}</p>`;
    return;
  }
  renderProjects(true);
});

// Kept outside the DOM: the project view re-renders on every status update.
const mwState = { busy: "", slug: "", note: "" };

async function downloadMakerworld(_btn, slug) {
  if (mwState.busy) return;
  Object.assign(mwState, { busy: slug, slug, note: "Rendering previews and packing files…" });
  renderProjects(true);
  try {
    const r = await fetch(`/api/projects/${encodeURIComponent(slug)}/makerworld`);
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      mwState.note = d.error || `HTTP ${r.status}`;
      return;
    }
    const name = (r.headers.get("Content-Disposition") || "").match(/filename="([^"]+)"/)?.[1] || `makerworld-${slug}.zip`;
    const url = URL.createObjectURL(await r.blob());
    const a = Object.assign(document.createElement("a"), { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    const warnings = decodeURIComponent(r.headers.get("X-Warnings") || "");
    mwState.note = `Saved ${name}. Open it, follow UPLOAD.md and upload on makerworld.com while signed in.` +
      (warnings ? ` Check: ${warnings}` : "");
  } catch (err) {
    mwState.note = String(err.message || err);
  } finally {
    mwState.busy = "";
    renderProjects(true);
  }
}

/* --- project tags, description and images ------------------------------ */

const projectEdit = { error: "", uploading: "", notice: "" };

async function reloadProject() {
  state.project = await api(`/api/projects/${encodeURIComponent(state.project.slug)}`);
  renderProjects(true);
}

async function saveProject(patch) {
  projectEdit.error = "";
  try {
    await api(`/api/projects/${state.project.id}`, { method: "PATCH", body: patch });
  } catch (err) { projectEdit.error = String(err.message); }
  await reloadProject();
}

async function uploadImages(files) {
  const slug = state.project.slug;
  const list = [...files];
  projectEdit.error = "";
  try {
    for (const [i, f] of list.entries()) {
      projectEdit.uploading = `Uploading ${i + 1} of ${list.length}…`;
      renderProjects(true);
      const r = await fetch(`/api/projects/${encodeURIComponent(slug)}/images?${new URLSearchParams({ name: f.name })}`, {
        method: "POST",
        headers: { "Content-Type": f.type || "application/octet-stream" },
        body: f,
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(`${f.name}: ${d.error || `HTTP ${r.status}`}`);
      }
    }
  } catch (err) { projectEdit.error = String(err.message); }
  projectEdit.uploading = "";
  await reloadProject();
}

const imageInput = Object.assign(document.createElement("input"), {
  type: "file", multiple: true, accept: "image/jpeg,image/png,image/webp,image/gif", hidden: true,
});
document.body.append(imageInput);
imageInput.addEventListener("change", () => {
  const files = imageInput.files;
  if (files.length) uploadImages(files).finally(() => { imageInput.value = ""; });
});

document.addEventListener("submit", (e) => {
  const form = e.target.closest("[data-tag-form]");
  if (!form) return;
  e.preventDefault();
  const added = form.elements.tag.value.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (!added.length) return;
  form.elements.tag.value = "";
  form.elements.tag.blur();
  saveProject({ tags: [...state.project.tags, ...added] })
    .then(() => $("[data-tag-form] input")?.focus());
});

async function projectEditClick(t) {
  const p = state.project;
  const imgUrl = (id) => `/api/projects/${encodeURIComponent(p.slug)}/images/${id}`;
  if (t.dataset.tagRemove !== undefined) return saveProject({ tags: p.tags.filter((x) => x !== t.dataset.tagRemove) });
  if (t.dataset.deleteProject !== undefined) {
    const typed = await ask(
      `Delete "${p.name}"? Type ${p.slug} to confirm`,
      p.slug,
    );
    if (typed === null) return;
    if (typed.trim() !== p.slug) { projectEdit.error = `Not deleted: you typed "${typed.trim()}", not ${p.slug}.`; return renderProjects(true); }
    try {
      const out = await api(`/api/projects/${encodeURIComponent(p.slug)}?confirm=${encodeURIComponent(p.slug)}`, { method: "DELETE" });
      projectEdit.error = "";
      projectEdit.notice = `Deleted "${out.name}" (folder ${out.folder}). A backup ZIP is kept for ${out.keepDays} days next to the dashboard database: ${out.backup}. Import it to restore.`;
      state.project = null;
      return loadProjects();
    } catch (err) {
      projectEdit.error = `Not deleted: ${err.message}`;
      return renderProjects(true);
    }
  }
  if (t.dataset.editName !== undefined) {
    const name = await ask("Project title", "e.g. Shoe horn with hook", p.name);
    const clean = (name || "").replace(/\s+/g, " ").trim();
    if (clean && clean !== p.name) return saveProject({ name: clean });
    return;
  }
  if (t.dataset.editNotes !== undefined) {
    const notes = await ask("Project description", "what it is, what it is for, how it fits", p.notes || "");
    if (notes !== null) return saveProject({ notes });
    return;
  }
  if (t.dataset.imageAdd !== undefined) { if (!projectEdit.uploading) imageInput.click(); return; }
  if (t.dataset.imageDelete) {
    const img = p.images.find((i) => i.id === Number(t.dataset.imageDelete));
    if (!confirm(`Delete ${img?.file || "this image"}? The file is removed from the project folder.`)) return;
    await api(imgUrl(t.dataset.imageDelete), { method: "DELETE" });
    return reloadProject();
  }
  if (t.dataset.imageCaption) {
    const img = p.images.find((i) => i.id === Number(t.dataset.imageCaption));
    const caption = await ask("Image caption", "e.g. printed in PETG, 0.2 mm layers", img?.caption || "");
    if (caption === null) return;
    await api(imgUrl(t.dataset.imageCaption), { method: "PATCH", body: { caption } });
    return reloadProject();
  }
  const ids = p.images.map((i) => i.id);
  if (t.dataset.imageCover) {
    const id = Number(t.dataset.imageCover);
    await api(`/api/projects/${encodeURIComponent(p.slug)}/images/order`, { method: "POST", body: { ids: [id, ...ids.filter((x) => x !== id)] } });
    return reloadProject();
  }
  if (t.dataset.imageMove) {
    const id = Number(t.dataset.imageMove);
    const i = ids.indexOf(id);
    const j = i + Number(t.dataset.dir);
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    await api(`/api/projects/${encodeURIComponent(p.slug)}/images/order`, { method: "POST", body: { ids } });
    return reloadProject();
  }
}

async function openProject(slug) {
  projectEdit.notice = "";
  projectEdit.error = "";
  state.project = await api(`/api/projects/${encodeURIComponent(slug)}`);
  state.item = null;
  setView("projects");
}

function renderProjectDetail(body) {
  const p = state.project;
  const queuedIds = new Set(state.queue.map((q) => q.item_id));
  body.innerHTML = `
    <button type="button" class="back-link" data-back="projects">← all projects</button>
    <div class="detail-head" style="margin-top:14px">
      <div>
        <div class="title-row">
          <div class="detail-title">${esc(p.name)}</div>
          <button type="button" class="ghost-btn" data-edit-name>Rename</button>
        </div>
        <div class="detail-dir">${esc(p.dir)}</div>
      </div>
    </div>
    ${p.notes ? `<p class="card-notes" style="margin-top:10px">${esc(p.notes)}</p>` : ""}

    <div class="section-title"><span class="k">tags</span></div>
    <div class="tag-editor">
      ${p.tags.map((t) => `<span class="tag removable">${esc(t)}<button type="button" class="tag-x" data-tag-remove="${esc(t)}" aria-label="Remove tag ${esc(t)}">×</button></span>`).join("")}
      <form class="tag-add" data-tag-form>
        <input type="text" name="tag" placeholder="add tag" maxlength="40" autocomplete="off" aria-label="New tag">
        <button type="submit" class="ghost-btn">Add</button>
      </form>
      <button type="button" class="ghost-btn" data-edit-notes>Edit description</button>
    </div>
    ${projectEdit.error ? `<p class="tiny bad">${esc(projectEdit.error)}</p>` : ""}

    <div class="section-title"><span class="k">images</span>
      <button type="button" class="ghost-btn" data-image-add>${projectEdit.uploading ? esc(projectEdit.uploading) : "Add images…"}</button>
    </div>
    ${p.images?.length ? `<div class="gallery">${p.images.map((img, i) => `
      <figure class="shot">
        <a href="${esc(img.url)}" target="_blank" rel="noopener"><img src="${esc(img.url)}" alt="${esc(img.caption || img.file)}" loading="lazy"></a>
        ${i === 0 ? `<span class="cover-badge">cover</span>` : ""}
        <figcaption>${esc(img.caption || img.file)}</figcaption>
        <div class="shot-actions">
          <button type="button" data-image-move="${img.id}" data-dir="-1" ${i === 0 ? "disabled" : ""} aria-label="Move earlier">◀</button>
          <button type="button" data-image-move="${img.id}" data-dir="1" ${i === p.images.length - 1 ? "disabled" : ""} aria-label="Move later">▶</button>
          ${i ? `<button type="button" data-image-cover="${img.id}">Cover</button>` : ""}
          <button type="button" data-image-caption="${img.id}">Caption</button>
          <button type="button" data-image-delete="${img.id}">Delete</button>
        </div>
      </figure>`).join("")}</div>`
    : `<p class="empty">No images yet. Add photos of the printed part: they go into exports and the MakerWorld package, the first one as cover.</p>`}
    <div class="project-actions">
      <a class="ghost-btn" href="/api/export?projects=${encodeURIComponent(p.slug)}" download>Export</a>
      <button type="button" class="ghost-btn" data-makerworld="${esc(p.slug)}" ${mwState.busy === p.slug ? "disabled" : ""}>${mwState.busy === p.slug ? "Preparing…" : "MakerWorld package"}</button>
      <a class="ghost-btn" href="https://makerworld.com/" target="_blank" rel="noopener noreferrer">Open MakerWorld ↗</a>
      <button type="button" class="ghost-btn danger" data-delete-project>Delete project</button>
    </div>
    ${mwState.slug === p.slug && mwState.note ? `<p class="tiny" id="makerworld-note">${esc(mwState.note)}</p>` : ""}

    <div class="section-title"><span class="k">items</span></div>
    ${p.items.length ? `<div class="rows">${p.items.map((it) => {
      const r = it.revision;
      const bits = [
        r ? `v${r.rev}` : "no file",
        r?.layer_count ? `${r.layer_count} layers` : "",
        r?.est_seconds ? fmtDuration(r.est_seconds) : "",
        gAndCost(r?.filament_g),
      ].filter(Boolean);
      return `
      <div class="row" data-item="${it.id}">
        <div class="row-main">
          <div class="row-name">${esc(it.name)}</div>
          <div class="row-sub">${bits.join(" · ")}</div>
        </div>
        <span class="pill" data-status="${esc(it.status)}">${esc(it.status)}</span>
        <div class="row-actions">
          ${r?.stl_path ? `<button type="button" data-review="${it.id}">Review</button>` : ""}
          ${it.status === "approved" && !queuedIds.has(it.id)
            ? `<button type="button" data-enqueue="${it.id}">Queue</button>` : ""}
        </div>
      </div>`;
    }).join("")}</div>` : `<p class="empty">No items yet.</p>`}

    <div class="section-title"><span class="k">recent prints</span></div>
    ${p.prints.length ? `<div class="rows">${p.prints.map((pr) => `
      <div class="row">
        <div class="row-main">
          <div class="row-name">${esc(pr.item_name || pr.gcode_name)}</div>
          <div class="row-sub">${fmtWhen(pr.started_at)} · ${fmtDuration(pr.actual_seconds || 0)} · ${gAndCost(pr.filament_g) || '—'}</div>
        </div>
        <span class="pill" data-status="${esc(pr.result)}">${esc(pr.result)}</span>
        <div class="row-actions"></div>
      </div>`).join("")}</div>` : `<p class="empty">Nothing printed yet.</p>`}
  `;
}

async function openItem(id) {
  showLoading("loading model", "");
  let it;
  try { it = await api(`/api/items/${id}`); }
  catch (e) { hideLoading(); throw e; }
  state.item = it;
  setView("review");
  scene.clearStl();
  const rev = it.revision;
  if (rev?.stl_path) {
    try {
      state.item.size = await scene.loadStl(`/api/revisions/${rev.id}/stl`, it.name);
    } catch {
      hideLoading();
      setNote("could not load that STL");
    }
  } else {
    hideLoading();
    setNote("this item has no STL to show");
  }
  renderReviewBar();
}

function renderReviewBar() {
  const it = state.item;
  const bar = $("#review-bar");
  const back = $("#review-back");
  const facts = $("#review-facts");
  if (!it) { bar.hidden = true; back.hidden = true; facts.hidden = true; return; }
  bar.hidden = false;
  back.hidden = false;

  $("#review-where").textContent = it.projectName || "project";
  $("#review-name").textContent = it.name;

  const decided = it.status === "approved" || it.status === "rejected";
  $("#review-approve").textContent = it.status === "approved" ? "Approved" : "Approve";
  $("#review-approve").disabled = it.status === "approved";
  $("#review-reject").disabled = decided && it.status === "rejected";

  // The numbers live in the rail — the sidebar on a desktop, the bottom bar on
  // a phone — where they have room to be read.
  const r = it.revision;
  const s = it.size;
  const row = (k, v, cls = "") => (v ? `<div><span class="k">${k}</span><span class="${cls}">${v}</span></div>` : "");
  const sliced = Boolean(r?.est_seconds || r?.filament_g);
  const rows = [
    sliced
      ? `<div class="headline-row"><span class="k">print time</span>
           <span class="headline">${fmtDuration(r.est_seconds)}</span></div>
         <div class="headline-row"><span class="k">filament</span>
           <span class="headline">${fmtG(r.filament_g)}<span class="cost"> · ${fmtCost(r.filament_g)}</span></span></div>`
      : `<div class="unsliced">Not sliced yet — time, filament and cost appear once it is.</div>`,
    row("size", s ? `${s.x.toFixed(0)} × ${s.y.toFixed(0)} × ${s.z.toFixed(0)} mm` : ""),
    row("layers", r?.layer_count ? String(r.layer_count) : ""),
    row("material", r?.filament_type || ""),
    row("revision", r ? `v${r.rev}` : ""),
    r && isHttpUrl(r.source_url)
      ? `<div><span class="k">source</span><a href="${esc(r.source_url)}" target="_blank" rel="noopener">Open in Sketch</a></div>`
      : "",
    row("status", it.status),
  ].filter(Boolean).join("");

  const notes = (it.notes || []).slice(0, 3);
  facts.innerHTML = rows + (notes.length
    ? `<div class="notes">${notes.map((n) => `
        <div class="note-item">
          <div class="note-body">${esc(n.body)}</div>
          <div class="note-when">${fmtWhen(n.created_at)}</div>
        </div>`).join("")}</div>`
    : "");
  facts.hidden = false;
}

function isHttpUrl(v) {
  try { const u = new URL(String(v)); return u.protocol === "http:" || u.protocol === "https:"; }
  catch { return false; }
}

async function decide(action) {
  const it = state.item;
  if (!it?.revision) return;
  let note = "";
  if (action === "reject") {
    note = await ask("What should change?", "too tall, wall too thin, …");
    if (note === null) return;
  }
  const updated = await api(`/api/items/${it.id}/decide`, {
    method: "POST",
    body: { action, revisionId: it.revision.id, note },
  });
  state.item = { ...updated, size: state.item.size };
  renderReviewBar();
  if (action === "approve") {
    setNote("approved — the agent can slice and queue it");
    setTimeout(() => { if (state.view === "review") setNote(""); }, 3000);
  }
}

$("#review-approve").addEventListener("click", () => decide("approve"));
$("#review-reject").addEventListener("click", () => decide("reject"));
$("#review-note-btn").addEventListener("click", async () => {
  const body = await ask("Note", "anything worth remembering about this part");
  if (!body) return;
  state.item = { ...await api(`/api/items/${state.item.id}/notes`, { method: "POST", body: { body } }), size: state.item.size };
  renderReviewBar();
});
$("#review-back").addEventListener("click", () => {
  state.item = null;
  scene.clearStl();
  setNote("");
  setView("projects");
});

/* --- queue ------------------------------------------------------------- */

function renderQueue() {
  const body = $("#queue-body");
  const q = state.queue;
  const printing = q.find((e) => e.state === "printing");
  const ready = q.find((e) => e.state === "ready");
  const nextWaiting = q.find((e) => e.state === "waiting");

  // The machine can be busy with a job that never came from this queue.
  const d = state.status.detail || {};
  const busy = state.status.online && ["printing", "pause", "paused"].includes(String(d.status || "").toLowerCase());

  let gate = "";
  if (printing || (busy && !ready)) {
    const what = printing ? printing.item_name : (d.printFileName || "a job");
    gate = `<div class="gate">
      <div class="gate-copy">
        <div class="gate-title">${esc(what)} is printing</div>
        <div class="gate-sub">The queue stays put until this finishes and you clear the plate.${
          printing ? "" : " This job was not started from the queue."}</div>
      </div>
    </div>`;
  } else if (ready) {
    gate = `<div class="gate">
      <div class="gate-copy">
        <div class="gate-title">${esc(ready.item_name)} is released</div>
        <div class="gate-sub">Waiting for the agent to slice and send it to the printer.</div>
      </div>
    </div>`;
  } else if (nextWaiting) {
    const blocked = nextWaiting.decision !== "approved";
    gate = `<div class="gate">
      <div class="gate-copy">
        <div class="gate-title">Next up: ${esc(nextWaiting.item_name)}</div>
        <div class="gate-sub">${blocked
          ? "This item has not been approved yet. Review it first."
          : "Peel the last part off, clean the plate and glue it. Then release."}</div>
      </div>
      <button type="button" class="go" data-release="${nextWaiting.id}" ${blocked ? "disabled" : ""}>
        Bed clear — release
      </button>
    </div>`;
  }

  body.innerHTML = gate + (q.length ? `<div class="rows">${q.map((e, i) => `
    <div class="row queue-row" data-state="${esc(e.state)}">
      <div class="queue-pos">${i + 1}</div>
      <div class="row-main">
        <div class="row-name">${esc(e.item_name)}</div>
        <div class="row-sub">${esc(e.project_name)}${e.rev ? ` · v${e.rev}` : ""}${
          e.est_seconds ? ` · ${fmtDuration(e.est_seconds)}` : ""}${
          e.filament_g ? ` · ${gAndCost(e.filament_g)}` : ""}${
          e.decision !== "approved" ? " · not approved" : ""}</div>
      </div>
      <span class="pill" data-status="${esc(e.state)}">${esc(e.state)}</span>
      <div class="row-actions">
        ${i > 0 ? `<button type="button" data-up="${e.id}">↑</button>` : ""}
        <button type="button" data-remove="${e.id}">Remove</button>
      </div>
    </div>`).join("")}</div>`
    : `<p class="empty">Queue is empty. Approve an item and add it from its project.</p>`);
}

async function releaseNext(id) {
  try {
    const out = await api("/api/queue/release", { method: "POST", body: { id: Number(id) } });
    state.queue = out.queue;
    render();
    paintUpNext();
  } catch (e) {
    alert(e.message);
  }
}

/* --- history ----------------------------------------------------------- */

async function loadHistory() {
  const { prints, stats } = await api("/api/prints?limit=200");
  const t = stats.totals || {};
  $("#stat-row").innerHTML = `
    <div class="stat"><div class="k">prints</div><div class="v">${t.prints || 0}</div></div>
    <div class="stat"><div class="k">completed</div><div class="v">${t.completed || 0}</div></div>
    <div class="stat"><div class="k">failed</div><div class="v">${t.failed || 0}</div></div>
    <div class="stat"><div class="k">filament</div><div class="v">${
      t.filament_g ? `${(t.filament_g / 1000).toFixed(2)} kg` : "—"}</div></div>
    <div class="stat"><div class="k">spent</div><div class="v cost">${
      t.filament_g ? fmtCost(t.filament_g) : "—"}</div></div>
    <div class="stat"><div class="k">machine time</div><div class="v">${
      t.seconds ? `${(t.seconds / 3600).toFixed(1)} h` : "—"}</div></div>`;

  $("#history-body").innerHTML = prints.length ? `<div class="rows">${prints.map((p) => `
    <div class="row">
      <div class="row-main">
        <div class="row-name">${esc(p.item_name || p.gcode_name)}</div>
        <div class="row-sub">${esc(p.project_name || "unfiled")} · ${fmtWhen(p.started_at)}${
          p.actual_seconds ? ` · ${fmtDuration(p.actual_seconds)}` : ""}${
          p.filament_g ? ` · ${gAndCost(p.filament_g)}` : ""}${
          p.last_layer && p.layers ? ` · layer ${p.last_layer}/${p.layers}` : ""}${
          p.outcome ? ` · ${esc(p.outcome)}` : ""}</div>
      </div>
      <span class="pill" data-status="${esc(p.result)}">${esc(p.result)}</span>
      <div class="row-actions">
        ${p.result !== "running" && !p.outcome
          ? `<button type="button" data-outcome="${p.id}">How did it go?</button>` : ""}
      </div>
    </div>`).join("")}</div>` : `<p class="empty">No prints recorded yet.</p>`;
}

/* --- delegated clicks -------------------------------------------------- */

document.addEventListener("click", async (e) => {
  const t = e.target.closest("[data-project],[data-back],[data-item],[data-review],[data-enqueue],[data-release],[data-remove],[data-up],[data-tag],[data-outcome],[data-makerworld],[data-import-mode],[data-import-cancel],[data-tag-remove],[data-edit-name],[data-edit-notes],[data-delete-project],[data-image-add],[data-image-delete],[data-image-caption],[data-image-cover],[data-image-move]");
  if (!t || t.disabled) return;

  try {
    if (t.matches("[data-tag-remove],[data-edit-name],[data-edit-notes],[data-delete-project],[data-image-add],[data-image-delete],[data-image-caption],[data-image-cover],[data-image-move]")) {
      return await projectEditClick(t);
    }
    if (t.dataset.makerworld) return downloadMakerworld(t, t.dataset.makerworld);
    if (t.dataset.importMode) return runImport(t.dataset.importMode);
    if (t.dataset.importCancel !== undefined) { pendingImport = null; return renderProjects(true); }
    if (t.dataset.tag !== undefined) {
      state.tag = state.tag === t.dataset.tag ? "" : t.dataset.tag;
      return loadProjects();
    }
    if (t.dataset.back) { state.project = null; return renderProjects(true); }
    if (t.dataset.review) return openItem(Number(t.dataset.review));
    if (t.dataset.enqueue) {
      await api("/api/queue", { method: "POST", body: { item: Number(t.dataset.enqueue) } });
      state.project = await api(`/api/projects/${encodeURIComponent(state.project.slug)}`);
      return renderProjects(true);
    }
    if (t.dataset.release) return releaseNext(t.dataset.release);
    if (t.dataset.remove) {
      const out = await api(`/api/queue/${t.dataset.remove}`, { method: "DELETE" });
      state.queue = out.queue;
      return render();
    }
    if (t.dataset.up) {
      const ids = state.queue.map((q) => q.id);
      const i = ids.indexOf(Number(t.dataset.up));
      if (i > 0) {
        [ids[i - 1], ids[i]] = [ids[i], ids[i - 1]];
        const out = await api("/api/queue/reorder", { method: "POST", body: { ids } });
        state.queue = out.queue;
      }
      return render();
    }
    if (t.dataset.outcome) {
      const how = await ask("How did it go?", "good / stringing / warped / failed — plus anything useful");
      if (!how) return;
      await api(`/api/prints/${t.dataset.outcome}/outcome`, {
        method: "POST",
        body: { outcome: how.split(/[\s,]/)[0].toLowerCase(), note: how },
      });
      return loadHistory();
    }
    if (t.dataset.project) return openProject(t.dataset.project);
    if (t.dataset.item) return openItem(Number(t.dataset.item));
  } catch (err) {
    alert(err.message);
  }
});

let searchTimer = null;
$("#project-search").addEventListener("input", (e) => {
  state.search = e.target.value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadProjects, 180);
});

/* --- live connection --------------------------------------------------- */

let es = null;

function connectLive() {
  if (es) { es.close(); es = null; }
  if (document.hidden) return;
  es = new EventSource(`/api/events?live=${state.live ? 1 : 0}`);
  es.onmessage = (ev) => {
    try { applyState(JSON.parse(ev.data)); }
    catch { /* ignore malformed */ }
  };
  es.onerror = () => { setField("status", "dashboard reconnecting"); };
}

function disconnectLive() {
  if (!es) return;
  es.close();
  es = null;
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) disconnectLive();
  else connectLive();
});
window.addEventListener("pagehide", disconnectLive);

/* --- ghost slider ------------------------------------------------------ */

const ghost = $("#ghost");
const ghostVal = $("#ghost-val");
function onGhost() {
  ghostVal.textContent = `${ghost.value}%`;
  scene.setGhost(ghost.value);
}
ghost.addEventListener("input", () => { scene.controls.enabled = false; onGhost(); });
ghost.addEventListener("pointerdown", () => { scene.controls.enabled = false; });
ghost.addEventListener("pointerup", () => { scene.controls.enabled = true; });
ghost.addEventListener("pointercancel", () => { scene.controls.enabled = true; });
ghost.addEventListener("change", () => { scene.controls.enabled = true; onGhost(); });

/* --- boot -------------------------------------------------------------- */

paintRefresh();
setView("print");
connectLive();
loadProjects();
api("/api/status").then(applyState).catch(() => {});
