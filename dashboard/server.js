#!/usr/bin/env node
// Flashforge Adventurer 5M / 5M Pro dashboard: projects, review queue, print
// history, live camera and printer settings.
//
// The printer is read (/detail, plus its camera while someone is watching).
// The one thing the dashboard drives is a filament change (heat, unload, load,
// purge), refused while a job is running or paused. Nothing here starts,
// pauses, cancels or uploads a job — the agent does that through the openscad
// MCP server once the user has released a queue entry here.

import http from "node:http";
import {
  readFileSync, existsSync, statSync, readdirSync, watch,
  mkdirSync, copyFileSync, writeFileSync, chmodSync, rmSync,
} from "node:fs";
import { createConnection } from "node:net";
import { join, dirname, basename, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { networkInterfaces, homedir } from "node:os";
import { timingSafeEqual } from "node:crypto";
import { parseGcode, encodeToolpath, gcodeStats } from "./gcode-parse.js";
import {
  GCODE_PORT, CHANGE_TEMPS, TEMP_SLACK, sendGcode, stepGcode, changeTemp,
  parseM105, parseM119, readLoaded, writeLoaded, checkLoaded,
} from "./filament.js";

// node:sqlite landed in Node 22. Say so plainly rather than dying inside the
// module loader with ERR_UNKNOWN_BUILTIN_MODULE.
if (Number(process.versions.node.split(".")[0]) < 22) {
  console.error(
    `This dashboard needs Node 22 or newer for node:sqlite. Running ${process.version} ` +
    `from ${process.execPath}.\nInstall a newer Node, or point run-dashboard.cmd at one.`,
  );
  process.exit(1);
}
const { openDb, slugify, now } = await import("./db.js");
const { exportProjects, importProjects, makerworldPackage } = await import("./projects-io.js");

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(ROOT, "public");
const PORT_PRINTER = 8898;

const fileCfg = existsSync(join(ROOT, "config.json"))
  ? JSON.parse(readFileSync(join(ROOT, "config.json"), "utf8").replace(/^﻿/, ""))
  : {};

// The printer login lives in printer.json, never in the repo. Settings saves
// back to whichever file was loaded, or to ~/.print3d/printer.json when there
// is none yet - the same places the openscad MCP server reads.
const PRINTER_DEFAULT_FILE = process.env.PRINTER_CONFIG || join(homedir(), ".print3d", "printer.json");
let printerFile = null;

function loadPrinterFile() {
  // PRINTER_CONFIG pins the file: no fallbacks, so an isolated instance can
  // never read (or later overwrite) a printer.json somewhere else.
  const candidates = process.env.PRINTER_CONFIG ? [process.env.PRINTER_CONFIG] : [
    join(ROOT, "printer.json"),
    join(ROOT, "..", "printer.json"),
    join(homedir(), ".print3d", "printer.json"),
    join(homedir(), "source", "ai-3d-print", "printer.json"),
  ];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      const j = JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, ""));
      if (j && (j.ip || j.serial || j.checkCode)) { printerFile = p; return j; }
    } catch { /* skip bad json */ }
  }
  return {};
}

const printer = loadPrinterFile();

// Values set in the environment win over printer.json, so Settings cannot
// change them. Reported to the UI rather than silently ignored.
const ENV_LOCKED = ["PRINTER_IP", "PRINTER_SERIAL", "PRINTER_CHECKCODE"].filter((k) => process.env[k]);

// Your models are yours and live outside this repo — point `library` in
// config.json at wherever you keep them. With no config at all we fall back to
// a `library/` folder beside the checkout, so a fresh clone runs as-is.
const LIBRARY = resolve(process.env.PRINT_LIBRARY || fileCfg.library || join(ROOT, "..", "library"));

const CFG = {
  ip: process.env.PRINTER_IP || printer.ip || "",
  serial: process.env.PRINTER_SERIAL || printer.serial || "",
  checkCode: process.env.PRINTER_CHECKCODE || printer.checkCode || "",
  // "" = detect from the printer. Shown in the header and used by the MCP
  // server to pick slicer profiles.
  model: printer.model || "",
  // The 5M Pro ships a camera; on the plain 5M it is an add-on.
  camera: printer.camera !== false,
  cameraUrl: printer.cameraUrl || fileCfg.cameraUrl || "",
  port: Number(process.env.DASH_PORT || fileCfg.port || 3470),
  // Port 80 lets a phone open http://<host> with no port, but needs root on
  // Linux. Set "listen80": false in config.json to skip it.
  listen80: process.env.DASH_LISTEN80 !== "0" && fileCfg.listen80 !== false,
  // Settings can change where the dashboard points, so by default only a
  // browser on this computer may save them.
  allowRemoteSettings: fileCfg.allowRemoteSettings === true,
  library: LIBRARY,
  projectsRoot: resolve(process.env.PROJECTS_ROOT || fileCfg.projectsRoot || join(LIBRARY, "projects")),
  // The database describes the library, not the code, so it lives with the
  // library. That keeps this repo pure tooling and lets one checkout serve
  // whichever library config.json points at.
  db: resolve(process.env.DASH_DB || fileCfg.db || join(LIBRARY, "dashboard.db")),
  pollMs: Number(process.env.DASH_POLL_MS || fileCfg.pollMs || 2000),
  // What a spool costs, so grams can be shown as money. Defaults to a 1.1 kg
  // spool at $20 — override per filament in config.json.
  filament: {
    spoolGrams: Number(fileCfg.filament?.spoolGrams) || 1100,
    spoolCost: Number(fileCfg.filament?.spoolCost) || 20,
    currency: fileCfg.filament?.currency || "$",
  },
  gcodeDirs: (process.env.GCODE_DIRS
    ? process.env.GCODE_DIRS.split(";").map((s) => s.trim()).filter(Boolean)
    : fileCfg.gcodeDirs) || [LIBRARY],
};

// What is loaded now, written by the filament change. It sits beside the
// database: that folder is always writable, also in a container whose user has
// no home directory.
const FILAMENT_FILE = resolve(process.env.FILAMENT_FILE || join(dirname(CFG.db), "filament.json"));

const configured = () => Boolean(CFG.ip && CFG.serial && CFG.checkCode);

if (!configured()) {
  console.log("Printer not configured yet - open the dashboard and go to Settings.");
}

mkdirSync(CFG.projectsRoot, { recursive: true });
const db = openDb(CFG.db);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".map": "application/json",
  ".stl": "model/stl",
};

// --- printer polling -------------------------------------------------------
//
// Strictly viewer-driven. A client that has auto-refresh off connects with
// live=0 and the server issues no printer requests at all on its behalf.

const clients = new Set();
let lastStatus = { online: false, detail: null, error: "not polled yet", ts: 0, printerIp: CFG.ip };
let pollInFlight = false;
let pollTimer = null;
let printerHits = 0;

const liveViewers = () => [...clients].filter((c) => c.live).length;

// Product ids from /detail. Firmware has been seen sending both a decimal
// number (36) and a zero-padded hex string ("0024"), so accept either.
const PIDS = { 35: "Adventurer 5M", 36: "Adventurer 5M Pro", 38: "AD5X" };

function modelFromPid(pid) {
  const s = String(pid ?? "").trim();
  if (!s) return "";
  const n = /^0[0-9a-f]{3}$/i.test(s) ? parseInt(s, 16) : Number(s);
  return PIDS[n] || "";
}

const modelName = () => CFG.model || modelFromPid(lastStatus.detail?.pid) || "Adventurer 5M";

async function printerPost(path, body = {}, creds = CFG) {
  if (!creds.ip || !creds.serial || !creds.checkCode) {
    throw new Error("printer not configured - open Settings");
  }
  printerHits += 1;
  const r = await fetch(`http://${creds.ip}:${PORT_PRINTER}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ serialNumber: creds.serial, checkCode: creds.checkCode, ...body }),
    signal: AbortSignal.timeout(8000),
  });
  const t = await r.text();
  let json;
  try { json = JSON.parse(t); }
  catch { throw new Error(`Non-JSON from ${path}`); }
  if (json.code !== undefined && json.code !== 0 && json.code !== 200) {
    throw new Error(json.message || `code ${json.code}`);
  }
  return json;
}

async function poll(force = false) {
  if (pollInFlight) return lastStatus;
  if (!force && !liveViewers()) return lastStatus;
  pollInFlight = true;
  try {
    const j = await printerPost("/detail");
    lastStatus = { online: true, detail: j.detail || {}, error: null, ts: Date.now(), printerIp: CFG.ip };
    try { trackPrint(lastStatus.detail); }
    catch (e) { console.error("history:", e.message); }
  } catch (e) {
    const m = String(e.cause?.code || e.message || e);
    lastStatus = {
      online: false,
      detail: lastStatus.detail,
      error: /timeout|aborted|EHOSTDOWN|EHOSTUNREACH|ETIMEDOUT/i.test(m)
        ? `no answer from ${CFG.ip}: printer off or asleep?`
        : /ECONNREFUSED/.test(m) ? `${CFG.ip} refused: is LAN mode on?` : m,
      ts: Date.now(),
      printerIp: CFG.ip,
    };
  } finally {
    pollInFlight = false;
  }
  broadcast();
  return lastStatus;
}

function syncPolling() {
  const want = liveViewers() > 0;
  if (want && !pollTimer) {
    console.log("live viewer — polling printer");
    pollTimer = setInterval(() => poll(), CFG.pollMs);
    poll();
  } else if (!want && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
    console.log("no live viewers — printer untouched");
  }
}

// --- print history ---------------------------------------------------------

const DONE_RESULT = {
  completed: "completed",
  ready: "completed",
  cancel: "cancelled",
  cancelled: "cancelled",
  error: "failed",
};

let openPrintId = null;

function itemForGcode(name) {
  const base = basename(String(name || "")).toLowerCase();
  if (!base) return {};
  for (const r of db.all("SELECT id, item_id, gcode_path FROM revisions WHERE gcode_path IS NOT NULL ORDER BY id DESC")) {
    if (basename(r.gcode_path).toLowerCase() === base) return { itemId: r.item_id, revisionId: r.id };
  }
  return {};
}

function trackPrint(d) {
  if (!d) return;
  const status = String(d.status || "").toLowerCase();
  const job = d.printFileName || "";
  const printing = status === "printing" || status === "pause" || status === "paused";

  if (printing && job) {
    let row = openPrintId ? db.get("SELECT * FROM prints WHERE id = ?", openPrintId) : null;
    if (row && (row.gcode_name !== job || row.result !== "running")) row = null;
    if (!row) row = db.openPrint(job);
    if (!row || row.gcode_name !== job) {
      // A different job than the one we were tracking: close the old one blind.
      if (openPrintId) db.endPrint(openPrintId, "unknown");
      const link = itemForGcode(job);
      const local = findGcode(job);
      const st = local ? gcodeStats(local) : null;
      const elapsed = Number(d.printDuration) || 0;
      row = db.startPrint({
        ...link,
        queueId: queueEntryForItem(link.itemId),
        gcodeName: job,
        startedAt: new Date(Date.now() - elapsed * 1000).toISOString(),
        layers: Number(d.targetPrintLayer) || st?.layerCount || null,
        lastLayer: Number(d.printLayer) || 0,
        estSeconds: st?.estSeconds ?? null,
        filamentG: st?.filamentG ?? null,
        filamentType: d.rightFilamentType || d.leftFilamentType || st?.filamentType || null,
      });
      if (row.queue_id) db.setQueueState(row.queue_id, "printing", { startedAt: row.started_at });
      console.log(`print started: ${job}`);
    }
    openPrintId = row.id;
    db.touchPrint(row.id, Number(d.printLayer) || 0);
    return;
  }

  if (openPrintId) {
    const row = db.get("SELECT * FROM prints WHERE id = ?", openPrintId);
    if (row && row.result === "running") {
      const result = DONE_RESULT[status] ||
        (row.layers && row.last_layer >= row.layers - 1 ? "completed" : "unknown");
      db.endPrint(openPrintId, result, Number(d.printDuration) || null);
      console.log(`print ${result}: ${row.gcode_name}`);
    }
    openPrintId = null;
  }
}

function queueEntryForItem(itemId) {
  if (!itemId) return null;
  const q = db.get(
    "SELECT id FROM queue WHERE item_id = ? AND state IN ('ready','waiting') ORDER BY position LIMIT 1",
    itemId,
  );
  return q ? q.id : null;
}

// Adopt a print that was already running before this process started.
(function adoptRunningPrint() {
  const row = db.get("SELECT * FROM prints WHERE result = 'running' ORDER BY started_at DESC LIMIT 1");
  if (row) openPrintId = row.id;
})();

// --- g-code lookup ---------------------------------------------------------

const toolCache = new Map();

function* walk(dir, depth) {
  if (depth < 0 || !existsSync(dir)) return;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch { return; }
  for (const e of entries) {
    if (e.name.startsWith(".") || e.name === "node_modules") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p, depth - 1);
    else yield p;
  }
}

function findGcode(name) {
  const base = basename(String(name || ""));
  if (!base || base !== basename(base) || base.includes("\0")) return null;
  const roots = [CFG.projectsRoot, ...CFG.gcodeDirs];
  for (const dir of roots) {
    const direct = join(dir, base);
    if (existsSync(direct) && statSync(direct).isFile()) return direct;
  }
  for (const dir of roots) {
    for (const p of walk(dir, 3)) {
      if (basename(p) === base) return p;
    }
  }
  return null;
}

function getToolpath(name) {
  const file = findGcode(name);
  if (!file) return null;
  const st = statSync(file);
  const key = `${file}|${st.mtimeMs}|${st.size}`;
  const hit = toolCache.get(name);
  if (hit && hit.key === key) return hit;
  const parsed = parseGcode(file);
  const rec = { key, file, meta: parsed.meta, buf: encodeToolpath(parsed) };
  toolCache.set(name, rec);
  return rec;
}

// --- helpers ---------------------------------------------------------------

function send(res, code, type, body, extra = {}) {
  res.writeHead(code, {
    "Content-Type": type,
    "Cache-Control": extra.cache || "no-store",
    ...extra.headers,
  });
  res.end(body);
}

const json = (res, code, obj) => send(res, code, "application/json", JSON.stringify(obj));

function isLoopback(req) {
  const a = req.socket.remoteAddress || "";
  return a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
}

function readJson(req, limit = 4e6) {
  return new Promise((ok, bad) => {
    const tooLarge = () => Object.assign(new Error("body too large"), { status: 413 });
    const declared = Number(req.headers["content-length"]);
    if (declared > limit) { req.resume(); return bad(tooLarge()); }
    const chunks = [];
    let n = 0, over = false;
    req.on("data", (c) => {
      if (over) return; // keep draining so the client can read our 413
      n += c.length;
      if (n > limit) { over = true; chunks.length = 0; bad(tooLarge()); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (over) return;
      try { const b = Buffer.concat(chunks).toString("utf8"); ok(b ? JSON.parse(b) : {}); }
      catch { bad(new Error("bad json")); }
    });
    req.on("error", bad);
  });
}

// Every path we hand out or read must sit under the library or the projects
// root — never anywhere else on disk.
function inLibrary(p) {
  const abs = resolve(p);
  for (const root of [CFG.library, CFG.projectsRoot, ...CFG.gcodeDirs]) {
    const r = resolve(root);
    if (abs === r || abs.startsWith(r + sep)) return true;
  }
  return false;
}

function statePayload() {
  return {
    ...lastStatus,
    configured: configured(),
    model: modelName(),
    camera: CFG.camera,
    stale: !lastStatus.ts || Date.now() - lastStatus.ts > CFG.pollMs * 3,
    pollMs: CFG.pollMs,
    filament: {
      ...CFG.filament,
      perGram: CFG.filament.spoolCost / CFG.filament.spoolGrams,
    },
    loadedFilament: readLoaded(FILAMENT_FILE),
    polling: Boolean(pollTimer),
    viewers: clients.size,
    liveViewers: liveViewers(),
    queue: db.queue(),
    pendingReviews: db.all(`
      SELECT i.id, i.name, i.slug, p.name AS project_name, p.slug AS project_slug,
             r.id AS revision_id, r.rev
      FROM items i
      JOIN projects p ON p.id = i.project_id
      JOIN revisions r ON r.id = (SELECT MAX(id) FROM revisions WHERE item_id = i.id)
      WHERE i.status = 'pending'
      ORDER BY r.created_at
    `),
  };
}

function broadcast() {
  if (!clients.size) return;
  const payload = `data: ${JSON.stringify(statePayload())}\n\n`;
  for (const c of clients) {
    try { c.res.write(payload); }
    catch { clients.delete(c); }
  }
}

// --- camera ----------------------------------------------------------------
//
// The printer runs MJPG-Streamer, which copes badly with more than one viewer
// and is only reachable on the LAN by IP. So the dashboard holds at most one
// upstream connection, opened only while someone is watching, and fans the
// frames out to every viewer. Frames are cut on JPEG SOI/EOI markers rather
// than trusting the upstream multipart framing, so a viewer that joins mid
// stream always starts on a whole frame.

// Settings > what the printer reports > MJPG-Streamer's usual address.
const cameraUrl = () => process.env.CAMERA_URL || CFG.cameraUrl ||
  lastStatus.detail?.cameraStreamUrl || (CFG.ip ? `http://${CFG.ip}:8080/?action=stream` : "");
const snapshotUrl = () => cameraUrl().replace("action=stream", "action=snapshot");
const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);
const BOUNDARY = "camframe";

const cam = { viewers: new Set(), req: null, buf: Buffer.alloc(0), last: null, lastTs: 0, retry: null, error: "" };

function camEmit(frame) {
  cam.last = frame;
  cam.lastTs = Date.now();
  cam.error = "";
  for (const res of cam.viewers) {
    // A viewer on slow Wi-Fi skips frames instead of buffering without bound.
    if (res.writableLength > 1_000_000) continue;
    res.write(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`);
    res.write(frame);
    res.write("\r\n");
  }
}

function camData(chunk) {
  cam.buf = cam.buf.length ? Buffer.concat([cam.buf, chunk]) : chunk;
  for (;;) {
    const start = cam.buf.indexOf(SOI);
    if (start < 0) { cam.buf = Buffer.alloc(0); return; }
    const end = cam.buf.indexOf(EOI, start + 2);
    if (end < 0) {
      cam.buf = cam.buf.subarray(start);
      if (cam.buf.length > 5_000_000) cam.buf = Buffer.alloc(0);
      return;
    }
    camEmit(Buffer.from(cam.buf.subarray(start, end + 2)));
    cam.buf = cam.buf.subarray(end + 2);
  }
}

function camStart() {
  if (cam.req || !cam.viewers.size) return;
  clearTimeout(cam.retry);
  let req;
  try {
    req = http.get(cameraUrl(), (up) => {
      if (up.statusCode !== 200) { up.resume(); return camFail(req, `camera answered HTTP ${up.statusCode}`); }
      up.on("data", (c) => { if (cam.req === req) camData(c); });
      up.on("end", () => camFail(req, "camera stream ended"));
      up.on("error", (e) => camFail(req, e.message));
    });
  } catch (e) {
    // A malformed camera URL from Settings throws synchronously.
    cam.error = String(e.message || e);
    return;
  }
  // Socket idle timeout: a stalled stream is dropped and retried.
  req.setTimeout(10000, () => req.destroy(new Error("camera did not respond")));
  req.on("error", (e) => camFail(req, e.message));
  cam.req = req;
}

function camFail(req, why) {
  if (cam.req !== req) return;
  cam.req = null;
  cam.buf = Buffer.alloc(0);
  cam.error = why;
  if (cam.viewers.size) cam.retry = setTimeout(camStart, 3000);
}

function camStop() {
  if (cam.viewers.size) return;
  clearTimeout(cam.retry);
  const req = cam.req;
  cam.req = null;
  cam.buf = Buffer.alloc(0);
  req?.destroy();
}

// After Settings changes the printer or camera address: drop the old
// connection and, if anyone is watching, reconnect to the new one.
function camRestart() {
  clearTimeout(cam.retry);
  const req = cam.req;
  cam.req = null;
  cam.buf = Buffer.alloc(0);
  cam.last = null;
  cam.error = "";
  req?.destroy();
  if (!CFG.camera) {
    for (const res of cam.viewers) res.end();
    cam.viewers.clear();
    return;
  }
  camStart();
}

// --- routes ----------------------------------------------------------------

const routes = [];
const on = (method, pattern, handler, opts = {}) =>
  routes.push({ method, pattern, handler, local: Boolean(opts.local) });

on("GET", /^\/api\/status$/, (req, res) => json(res, 200, statePayload()));

on("GET", /^\/api\/events$/, (req, res, _m, url) => {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const client = { res, live: url.searchParams.get("live") !== "0" };
  clients.add(client);
  try { res.write(`data: ${JSON.stringify(statePayload())}\n\n`); }
  catch { clients.delete(client); return; }
  req.on("close", () => { clients.delete(client); syncPolling(); });
  syncPolling();
});

// One printer read on demand, regardless of the auto-refresh toggle.
on("POST", /^\/api\/refresh$/, async (req, res) => {
  await poll(true);
  json(res, 200, statePayload());
});

on("GET", /^\/api\/camera\/stream$/, (req, res) => {
  if (!CFG.camera) return json(res, 404, { error: "camera disabled in Settings" });
  if (!cameraUrl()) return json(res, 503, { error: "printer not configured - open Settings" });
  res.writeHead(200, {
    "Content-Type": `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
    "Cache-Control": "no-store",
    Connection: "close",
  });
  cam.viewers.add(res);
  // Show something at once rather than waiting for the next frame.
  if (cam.last && Date.now() - cam.lastTs < 2000) {
    res.write(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${cam.last.length}\r\n\r\n`);
    res.write(cam.last);
    res.write("\r\n");
  }
  req.on("close", () => { cam.viewers.delete(res); camStop(); });
  camStart();
});

on("GET", /^\/api\/camera\/snapshot$/, async (req, res) => {
  const headers = { "Content-Disposition": `inline; filename="camera-${Date.now()}.jpg"` };
  if (!CFG.camera) return json(res, 404, { error: "camera disabled in Settings" });
  if (cam.last && Date.now() - cam.lastTs < 2000) return send(res, 200, "image/jpeg", cam.last, { headers });
  if (!snapshotUrl()) return json(res, 503, { error: "printer not configured - open Settings" });
  let r;
  try { r = await fetch(snapshotUrl(), { signal: AbortSignal.timeout(8000) }); }
  catch (e) { return json(res, 502, { error: `camera unreachable: ${e.cause?.code || e.message}` }); }
  if (!r.ok) return json(res, 502, { error: `camera answered HTTP ${r.status}` });
  send(res, 200, "image/jpeg", Buffer.from(await r.arrayBuffer()), { headers });
});

// --- filament change -------------------------------------------------------
//
// The only place the dashboard drives the printer: heat the nozzle, unload,
// load and purge, one step per button press, through the G-code port. Every
// step re-reads the machine and is refused unless it is idle (no job running
// or paused), and extruding is refused until the nozzle is hot enough. The
// loaded material is kept in filament.json beside printer.json; the openscad
// MCP server picks its slicer profile from it.

const GCODE_PORT_USED = Number(process.env.PRINTER_GCODE_PORT) || GCODE_PORT;
// A change left half-way does not keep the nozzle hot forever.
const CHANGE_IDLE_MS = Number(process.env.FILAMENT_IDLE_MS) || 10 * 60 * 1000;
let change = null; // { from, to, temp, step, since }
let changeIdle = null;
let filamentBusy = false;

const gcode = (lines) => sendGcode(CFG.ip, lines, { port: GCODE_PORT_USED });

async function machineReading() {
  const [m119, m105] = await gcode(["M119", "M105"]);
  return { machine: parseM119(m119), ...parseM105(m105) };
}

function endChange(why) {
  clearTimeout(changeIdle);
  changeIdle = null;
  if (change) console.log(`filament change ended: ${why}`);
  change = null;
}

function armChangeIdle() {
  clearTimeout(changeIdle);
  changeIdle = setTimeout(async () => {
    try {
      const r = await machineReading();
      if (r.machine === "READY") await gcode(["M104 S0"]);
    } catch (e) { console.error("filament idle cool-down:", e.message); }
    endChange("idle, heater off");
  }, CHANGE_IDLE_MS);
  changeIdle.unref?.();
}

const filamentPayload = (req, reading = null) => ({
  loaded: readLoaded(FILAMENT_FILE),
  temps: CHANGE_TEMPS,
  slack: TEMP_SLACK,
  change,
  reading,
  canControl: canEditSettings(req),
});

const httpError = (status, message) => Object.assign(new Error(message), { status });

on("GET", /^\/api\/filament$/, (req, res) => json(res, 200, filamentPayload(req)));

on("GET", /^\/api\/filament\/reading$/, async (req, res) => {
  if (!configured()) return json(res, 409, { error: "printer not configured - open Settings" });
  json(res, 200, filamentPayload(req, await machineReading()));
});

on("POST", /^\/api\/filament$/, async (req, res) => {
  const b = await readJson(req).catch((e) => { throw httpError(e.status || 400, e.message); });
  const step = String(b?.step || "");

  // Writing down what is loaded (e.g. after a change done on the printer's own
  // screen) needs no printer at all.
  if (step === "record") {
    const m = checkLoaded(b);
    if (m.error) return json(res, 400, { error: m.error });
    writeLoaded(FILAMENT_FILE, { ...m, since: now() });
    return json(res, 200, filamentPayload(req));
  }

  if (!["heat", "unload", "load", "purge", "finish", "cancel"].includes(step)) {
    return json(res, 400, { error: "step must be heat, unload, load, purge, finish, cancel or record" });
  }
  if (!configured()) return json(res, 409, { error: "printer not configured - open Settings" });
  if (filamentBusy) return json(res, 409, { error: "another filament step is still being sent" });
  filamentBusy = true;
  try {
    const reading = await machineReading();
    const idle = reading.machine === "READY";

    if (step === "cancel") {
      // Never touch the heater while a job owns the printer.
      if (idle && change) await gcode(["M104 S0"]);
      endChange("cancelled");
      return json(res, 200, filamentPayload(req, reading));
    }
    if (!idle) {
      throw httpError(409, `the printer is busy (${reading.machine || "unknown state"}): ` +
        "filament can only be changed while no print is running or paused");
    }

    if (step === "heat") {
      const from = String(b.from || "");
      const to = String(b.to || "");
      let temp;
      try { temp = changeTemp(from, to); } catch (e) { throw httpError(400, e.message); }
      await gcode([`M104 S${temp}`]);
      change = { from, to, temp, step, since: now() };
      armChangeIdle();
      console.log(`filament change ${from} -> ${to}: heating to ${temp}C`);
      return json(res, 200, filamentPayload(req, { ...reading, target: temp }));
    }

    if (!change) throw httpError(409, "start with heat: no filament change in progress");

    if (step === "finish") {
      const m = checkLoaded({ type: change.to, name: b.name, color: b.color });
      if (m.error) throw httpError(400, m.error);
      await gcode(["M104 S0"]);
      writeLoaded(FILAMENT_FILE, { ...m, since: now() });
      endChange(`finished, ${m.type} loaded, heater off`);
      return json(res, 200, filamentPayload(req, { ...reading, target: 0 }));
    }

    // unload, load, purge
    if (!(reading.nozzle >= change.temp - TEMP_SLACK)) {
      throw httpError(409, `nozzle at ${Math.round(reading.nozzle ?? 0)}°C: wait until it reaches ${change.temp - TEMP_SLACK}°C`);
    }
    await gcode(stepGcode(step, { purgeMm: b.purgeMm }));
    change.step = step;
    armChangeIdle();
    return json(res, 200, filamentPayload(req, reading));
  } finally {
    filamentBusy = false;
  }
}, { local: true });

// --- settings --------------------------------------------------------------
//
// The check code is write-only: it is never sent back to a browser. Saving is
// limited to this computer unless config.json sets allowRemoteSettings. The same
// switch governs the other endpoints that change data (creating projects and
// adding items), so the MCP server can run on another machine than the dashboard.

const canEditSettings = (req) => CFG.allowRemoteSettings || isLoopback(req);
const MODELS = ["", ...Object.values(PIDS)];
const IP_RE = /^(?:\d{1,3}\.){3}\d{1,3}$|^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;
const CODE_RE = /^[A-Za-z0-9]{4,40}$/;

function settingsPayload(req) {
  const edit = canEditSettings(req);
  return {
    configured: configured(),
    canEdit: edit,
    ip: CFG.ip,
    // The serial is half the login; show it in full only where it can be edited.
    serial: edit ? CFG.serial : CFG.serial.replace(/.(?=.{4})/g, "•"),
    checkCodeSet: Boolean(CFG.checkCode),
    model: CFG.model,
    detectedModel: modelFromPid(lastStatus.detail?.pid),
    camera: CFG.camera,
    cameraUrl: CFG.cameraUrl,
    cameraUrlInUse: cameraUrl(),
    models: MODELS,
    envLocked: ENV_LOCKED,
    file: edit ? (printerFile || PRINTER_DEFAULT_FILE) : null,
  };
}

// Validate a Settings form. An empty check code keeps the saved one, so the
// form never needs to hold it.
function settingsFromBody(b) {
  const out = {
    ip: String(b.ip ?? CFG.ip).trim(),
    serial: String(b.serial ?? CFG.serial).trim(),
    checkCode: String(b.checkCode || "").trim() || CFG.checkCode,
    model: String(b.model ?? CFG.model).trim(),
    camera: b.camera === undefined ? CFG.camera : Boolean(b.camera),
    cameraUrl: String(b.cameraUrl ?? CFG.cameraUrl).trim(),
  };
  if (!IP_RE.test(out.ip)) throw new Error("IP address looks wrong");
  if (!CODE_RE.test(out.serial)) throw new Error("serial number looks wrong (letters and digits only)");
  if (!CODE_RE.test(out.checkCode)) throw new Error("check code looks wrong (letters and digits only)");
  if (!MODELS.includes(out.model)) throw new Error(`model must be one of: ${MODELS.filter(Boolean).join(", ")}`);
  if (out.cameraUrl && !/^https?:\/\/[^\s]+$/i.test(out.cameraUrl)) throw new Error("camera URL must start with http://");
  return out;
}

on("GET", /^\/api\/settings$/, (req, res) => json(res, 200, settingsPayload(req)));

on("POST", /^\/api\/settings\/test$/, async (req, res) => {
  if (!canEditSettings(req)) return json(res, 403, { error: "open the dashboard on the computer that runs it to change Settings" });
  let s;
  try { s = settingsFromBody(await readJson(req)); }
  catch (e) { return json(res, 400, { error: e.message }); }
  try {
    const j = await printerPost("/detail", {}, s);
    const d = j.detail || {};
    json(res, 200, {
      ok: true,
      model: modelFromPid(d.pid) || `unknown (pid ${d.pid})`,
      firmware: d.firmwareVersion || "?",
      status: d.status || "?",
      camera: Boolean(d.cameraStreamUrl),
    });
  } catch (e) {
    const m = String(e.cause?.code || e.message || e);
    const hint = /ECONNREFUSED/.test(m) ? "port 8898 refused: is LAN mode on?"
      : /timeout|ETIMEDOUT|EHOSTUNREACH|EHOSTDOWN|aborted/i.test(m) ? "no answer: wrong IP, or printer off / asleep"
      : m;
    json(res, 200, { ok: false, error: hint });
  }
});

on("POST", /^\/api\/settings\/discover$/, async (req, res) => {
  if (!canEditSettings(req)) return json(res, 403, { error: "open the dashboard on the computer that runs it to change Settings" });
  json(res, 200, await discoverPrinters());
});

on("POST", /^\/api\/settings$/, async (req, res) => {
  if (!canEditSettings(req)) return json(res, 403, { error: "open the dashboard on the computer that runs it to change Settings" });
  let s;
  try { s = settingsFromBody(await readJson(req)); }
  catch (e) { return json(res, 400, { error: e.message }); }

  const file = printerFile || PRINTER_DEFAULT_FILE;
  let existing = {};
  try { existing = JSON.parse(readFileSync(file, "utf8")); } catch { /* new file */ }
  const out = { ...existing, ip: s.ip, serial: s.serial, checkCode: s.checkCode, model: s.model, camera: s.camera };
  if (s.cameraUrl) out.cameraUrl = s.cameraUrl; else delete out.cameraUrl;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
  printerFile = file;

  const printerChanged = s.ip !== CFG.ip || s.serial !== CFG.serial;
  if (!ENV_LOCKED.includes("PRINTER_IP")) CFG.ip = s.ip;
  if (!ENV_LOCKED.includes("PRINTER_SERIAL")) CFG.serial = s.serial;
  if (!ENV_LOCKED.includes("PRINTER_CHECKCODE")) CFG.checkCode = s.checkCode;
  Object.assign(CFG, { model: s.model, camera: s.camera, cameraUrl: s.cameraUrl });
  if (printerChanged) lastStatus = { online: false, detail: null, error: "not polled yet", ts: 0, printerIp: CFG.ip };
  console.log(`settings saved to ${file} (printer ${CFG.ip})`);

  camRestart();
  await poll(true);
  json(res, 200, settingsPayload(req));
});

on("GET", /^\/api\/camera$/, (req, res) => json(res, 200, {
  enabled: CFG.camera,
  url: cameraUrl(),
  viewers: cam.viewers.size,
  connected: Boolean(cam.req),
  lastFrameAgoMs: cam.lastTs ? Date.now() - cam.lastTs : null,
  error: cam.error || null,
}));

on("GET", /^\/api\/info$/, (req, res) => json(res, 200, {
  port: CFG.port,
  printerIp: CFG.ip,
  library: CFG.library,
  projectsRoot: CFG.projectsRoot,
  db: CFG.db,
  urls: ["127.0.0.1", ...lanAddrs()].map((a) => `http://${a}:${CFG.port}`),
  viewOnly: true,
  viewers: clients.size,
  liveViewers: liveViewers(),
  polling: Boolean(pollTimer),
  pollMs: CFG.pollMs,
  printerHits,
}));

// --- projects --------------------------------------------------------------

on("GET", /^\/api\/projects$/, (req, res, _m, url) => json(res, 200, {
  projects: db.projects({
    search: url.searchParams.get("q") || "",
    tag: url.searchParams.get("tag") || "",
    includeArchived: url.searchParams.get("archived") === "1",
  }),
  tags: db.allTags(),
}));

on("POST", /^\/api\/projects$/, async (req, res) => {
  const b = await readJson(req);
  const name = String(b.name || "").trim();
  if (!name) return json(res, 400, { error: "name required" });
  const slug = slugify(b.slug || name);
  const dir = join(CFG.projectsRoot, slug);
  mkdirSync(dir, { recursive: true });
  const p = db.createProject({ name, slug, dir, notes: String(b.notes || ""), tags: b.tags || [] });
  console.log(`project created: ${p.slug}`);
  broadcast();
  json(res, 200, p);
}, { local: true });

on("GET", /^\/api\/projects\/([^/]+)$/, (req, res, m) => {
  const p = db.project(decodeURIComponent(m[1]));
  if (!p) return json(res, 404, { error: "no such project" });
  json(res, 200, {
    ...p,
    images: imagesOf(p),
    items: db.itemsOf(p.id),
    prints: db.prints({ projectId: p.id, limit: 30 }),
    notes: db.all("SELECT * FROM notes WHERE project_id = ? ORDER BY created_at DESC", p.id),
  });
});

// Tags are stored lower-case; keep them short and few so they stay useful.
function cleanTags(list) {
  if (!Array.isArray(list)) throw new Error("tags must be a list");
  const out = [...new Set(list.map((t) => String(t).trim().toLowerCase().replace(/\s+/g, " ")).filter(Boolean))];
  if (out.length > 30) throw new Error("at most 30 tags");
  const long = out.find((t) => t.length > 40);
  if (long) throw new Error(`tag too long: "${long.slice(0, 20)}…" (40 characters max)`);
  return out;
}

on("PATCH", /^\/api\/projects\/(\d+)$/, async (req, res, m) => {
  const b = await readJson(req);
  if (!db.project(Number(m[1]))) return json(res, 404, { error: "no such project" });
  const patch = {};
  try {
    if (b.tags !== undefined) patch.tags = cleanTags(b.tags);
    if (b.name !== undefined) {
      patch.name = String(b.name).replace(/\s+/g, " ").trim();
      if (!patch.name) throw new Error("name cannot be empty");
      if (patch.name.length > 120) throw new Error("name too long (120 characters max)");
    }
    if (b.notes !== undefined) patch.notes = String(b.notes).slice(0, 20000);
    if (b.status !== undefined) {
      if (!["active", "archived"].includes(b.status)) throw new Error("status must be active or archived");
      patch.status = b.status;
    }
  } catch (e) { return json(res, 400, { error: e.message }); }
  const p = db.updateProject(Number(m[1]), patch);
  broadcast();
  json(res, 200, p);
});

// --- deleting a project ------------------------------------------------------
//
// Removes the project, its items, revisions, notes, images and queue entries
// (print history stays, unlinked), then its folder under projectsRoot. A ZIP
// export is written next to the database first, so a mistake can be undone
// with Import; those backups are kept for DELETED_KEEP_DAYS.

const DELETED_DIR = () => join(dirname(CFG.db), "deleted");
const DELETED_KEEP_DAYS = Number(fileCfg.deletedKeepDays) || 30;

function pruneDeletedBackups() {
  const dir = DELETED_DIR();
  if (!existsSync(dir)) return;
  const cutoff = Date.now() - DELETED_KEEP_DAYS * 86400e3;
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    try { if (f.endsWith(".zip") && statSync(p).mtimeMs < cutoff) rmSync(p, { force: true }); }
    catch { /* best effort */ }
  }
}

// Only a folder strictly inside projectsRoot may be removed: never the root
// itself, never a path a database row points somewhere else.
function deletableDir(dir) {
  const root = resolve(CFG.projectsRoot);
  const d = resolve(dir || "");
  return d.startsWith(root + sep) && d !== root;
}

// ?confirm=<slug> must repeat the project's slug.
on("DELETE", /^\/api\/projects\/([^/]+)$/, async (req, res, m, url) => {
  const p = db.project(decodeURIComponent(m[1]));
  if (!p) return json(res, 404, { error: "no such project" });
  if (url.searchParams.get("confirm") !== p.slug) {
    return json(res, 400, { error: `to delete, confirm with the project's id "${p.slug}"` });
  }
  const busy = db.get(
    `SELECT i.name, q.state FROM queue q JOIN items i ON i.id = q.item_id
     WHERE i.project_id = ? AND q.state IN ('ready', 'printing')`, p.id);
  if (busy) return json(res, 409, { error: `"${busy.name}" is ${busy.state} in the print queue — finish or remove it first` });

  let backup;
  try {
    const out = exportProjects(db, { slugs: [p.slug] });
    mkdirSync(DELETED_DIR(), { recursive: true });
    backup = join(DELETED_DIR(), `${p.slug}-${new Date().toISOString().replace(/[:.]/g, "-")}.zip`);
    writeFileSync(backup, out.zip);
  } catch (e) {
    return json(res, 500, { error: `could not back the project up first, so nothing was deleted: ${e.message}` });
  }

  db.tx(() => db.run("DELETE FROM projects WHERE id = ?", p.id));
  let folder = "not found";
  if (!deletableDir(p.dir)) folder = `kept: ${p.dir} is not inside the projects folder`;
  else if (existsSync(p.dir)) {
    try { rmSync(p.dir, { recursive: true, force: true }); folder = "deleted"; }
    catch (e) { folder = `could not delete ${p.dir}: ${e.message}`; }
  }
  pruneDeletedBackups();
  console.log(`project deleted: ${p.slug} (folder ${folder}; backup ${basename(backup)})`);
  broadcast();
  json(res, 200, { deleted: p.slug, name: p.name, folder, backup: basename(backup), keepDays: DELETED_KEEP_DAYS });
}, { local: true });

// --- project images ----------------------------------------------------------
//
// Uploaded from any browser on the LAN (a phone next to the printer is the
// usual camera). Stored as <project dir>/images/<name>, typed by content, not
// by the name the browser sends.

const IMAGE_TYPES = [
  { ext: ".jpg", mime: "image/jpeg", test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: ".png", mime: "image/png", test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { ext: ".webp", mime: "image/webp", test: (b) => b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP" },
  { ext: ".gif", mime: "image/gif", test: (b) => b.toString("latin1", 0, 4) === "GIF8" },
];
const imageType = (buf) => IMAGE_TYPES.find((t) => buf.length > 12 && t.test(buf)) || null;
const MAX_IMAGE = 25 * 1024 * 1024;

const imagePath = (p, img) => join(p.dir, "images", img.file);
const inside = (root, f) => { const r = resolve(root); const a = resolve(f); return a.startsWith(r + sep); };

function imagesOf(p) {
  return db.images(p.id).map((img) => {
    let size = null;
    try { size = statSync(imagePath(p, img)).size; } catch { /* file missing */ }
    return { ...img, size, missing: size === null, url: `/api/projects/${encodeURIComponent(p.slug)}/images/${img.id}` };
  });
}

function projectAndImage(m) {
  const p = db.project(decodeURIComponent(m[1]));
  if (!p) return {};
  const img = m[2] ? db.image(Number(m[2])) : null;
  return { p, img: img && img.project_id === p.id ? img : null };
}

// Body: the image. ?name=<original file name>&caption=<text>
on("POST", /^\/api\/projects\/([^/]+)\/images$/, async (req, res, m, url) => {
  const { p } = projectAndImage(m);
  if (!p) return json(res, 404, { error: "no such project" });
  let buf;
  try { buf = await readRaw(req, MAX_IMAGE); }
  catch { return json(res, 413, { error: "image too large (25 MB max)" }); }
  const type = imageType(buf);
  if (!type) return json(res, 415, { error: "only JPEG, PNG, WebP and GIF images are accepted" });

  const dir = join(p.dir, "images");
  mkdirSync(dir, { recursive: true });
  const stem = slugify(basename(String(url.searchParams.get("name") || "photo"), extname(String(url.searchParams.get("name") || "")))) || "photo";
  let file = `${stem}${type.ext}`;
  for (let n = 2; existsSync(join(dir, file)); n++) file = `${stem}-${n}${type.ext}`;
  writeFileSync(join(dir, file), buf);
  const img = db.addImage(p.id, file, String(url.searchParams.get("caption") || "").slice(0, 500));
  console.log(`image added: ${p.slug}/images/${file} (${(buf.length / 1e6).toFixed(1)} MB)`);
  broadcast();
  json(res, 200, { image: img, images: imagesOf(p) });
});

on("GET", /^\/api\/projects\/([^/]+)\/images\/(\d+)$/, (req, res, m) => {
  const { p, img } = projectAndImage(m);
  if (!img) return json(res, 404, { error: "no such image" });
  const file = imagePath(p, img);
  if (!inside(join(p.dir, "images"), file) || !existsSync(file)) return json(res, 404, { error: "image file missing" });
  const buf = readFileSync(file);
  send(res, 200, imageType(buf)?.mime || "application/octet-stream", buf, { cache: "private, max-age=3600" });
});

on("PATCH", /^\/api\/projects\/([^/]+)\/images\/(\d+)$/, async (req, res, m) => {
  const { p, img } = projectAndImage(m);
  if (!img) return json(res, 404, { error: "no such image" });
  const b = await readJson(req);
  db.updateImage(img.id, { caption: b.caption === undefined ? undefined : String(b.caption).slice(0, 500) });
  broadcast();
  json(res, 200, { images: imagesOf(p) });
});

on("DELETE", /^\/api\/projects\/([^/]+)\/images\/(\d+)$/, (req, res, m) => {
  const { p, img } = projectAndImage(m);
  if (!img) return json(res, 404, { error: "no such image" });
  db.removeImage(img.id);
  const file = imagePath(p, img);
  if (inside(join(p.dir, "images"), file)) rmSync(file, { force: true });
  console.log(`image removed: ${p.slug}/images/${img.file}`);
  broadcast();
  json(res, 200, { images: imagesOf(p) });
});

// Body: { ids: [...] } in the new order; the first is the cover.
on("POST", /^\/api\/projects\/([^/]+)\/images\/order$/, async (req, res, m) => {
  const { p } = projectAndImage(m);
  if (!p) return json(res, 404, { error: "no such project" });
  const b = await readJson(req);
  if (!Array.isArray(b.ids)) return json(res, 400, { error: "ids required" });
  db.reorderImages(p.id, b.ids.map(Number));
  broadcast();
  json(res, 200, { images: imagesOf(p) });
});

// --- export / import / MakerWorld --------------------------------------------

function readRaw(req, limit = 1024 ** 3) {
  return new Promise((ok, bad) => {
    const parts = [];
    let n = 0;
    req.on("data", (c) => {
      n += c.length;
      if (n > limit) { req.destroy(); bad(new Error("upload too large (1 GB max)")); return; }
      parts.push(c);
    });
    req.on("end", () => ok(Buffer.concat(parts)));
    req.on("error", bad);
  });
}

const zipHeaders = (filename) => ({
  "Content-Disposition": `attachment; filename="${filename.replace(/[^\w.-]/g, "_")}"`,
});

// ?projects=slug1,slug2 (default: all)  &gcode=0 to leave G-code out
on("GET", /^\/api\/export$/, (req, res, _m, url) => {
  const slugs = (url.searchParams.get("projects") || "").split(",").map((s) => s.trim()).filter(Boolean);
  let out;
  try { out = exportProjects(db, { slugs, gcode: url.searchParams.get("gcode") !== "0" }); }
  catch (e) { return json(res, 400, { error: e.message }); }
  console.log(`export: ${out.projects} project(s), ${out.files} file(s), ${(out.zip.length / 1e6).toFixed(1)} MB`);
  send(res, 200, "application/zip", out.zip, { headers: zipHeaders(out.filename) });
});

// Body: the ZIP. ?mode=skip|copy  &dryRun=1 to preview  &name=<original file name>
on("POST", /^\/api\/import$/, async (req, res, _m, url) => {
  if (!canEditSettings(req)) return json(res, 403, { error: "import from a browser on the computer that runs the dashboard" });
  let buf;
  try { buf = await readRaw(req); }
  catch (e) { return json(res, 413, { error: e.message }); }
  try {
    const out = importProjects(db, CFG, buf, {
      mode: url.searchParams.get("mode") || "skip",
      dryRun: url.searchParams.get("dryRun") === "1",
      archiveName: url.searchParams.get("name") || "",
    });
    if (!out.dryRun) {
      const done = out.projects.filter((p) => p.imported).length;
      console.log(`import: ${done} project(s) imported, ${out.projects.length - done} skipped or failed`);
      broadcast();
    }
    json(res, 200, out);
  } catch (e) { json(res, 400, { error: e.message }); }
});

const OPENSCAD = process.env.OPENSCAD_BIN || ["/opt/homebrew/bin/openscad", "/usr/local/bin/openscad",
  "/Applications/OpenSCAD.app/Contents/MacOS/OpenSCAD", "/usr/bin/openscad"].find((p) => existsSync(p)) || "";

on("GET", /^\/api\/projects\/([^/]+)\/makerworld$/, (req, res, m) => {
  let out;
  try {
    out = makerworldPackage(db, CFG, decodeURIComponent(m[1]), { openscad: OPENSCAD, printerModel: modelName() });
  } catch (e) { return json(res, 400, { error: e.message }); }
  console.log(`makerworld package: ${m[1]} (${out.parts} part(s), ${out.images} image(s))`);
  send(res, 200, "application/zip", out.zip, {
    headers: { ...zipHeaders(out.filename), "X-Warnings": encodeURIComponent(out.warnings.join(" | ")) },
  });
});

// --- items -----------------------------------------------------------------

on("POST", /^\/api\/items$/, async (req, res) => {
  const b = await readJson(req);
  const project = db.project(b.project);
  if (!project) return json(res, 400, { error: `no project "${b.project}"` });

  const name = String(b.name || "").trim();
  if (!name) return json(res, 400, { error: "name required" });
  try { checkSourceUrl(b.sourceUrl); } catch (e) { return json(res, 400, { error: e.message }); }

  // Copy the sources into the project directory so a project is self-contained.
  const stored = {};
  for (const [key, col] of [["stl", "stlPath"], ["scad", "scadPath"], ["gcode", "gcodePath"]]) {
    const src = b[key] ? resolve(String(b[key])) : "";
    if (!src) continue;
    if (!existsSync(src) || !statSync(src).isFile()) {
      return json(res, 400, { error: `no ${key} file at ${src}` });
    }
    const dest = join(project.dir, basename(src));
    if (resolve(dest) !== src) {
      mkdirSync(project.dir, { recursive: true });
      copyFileSync(src, dest);
    }
    stored[col] = dest;
  }
  if (!stored.stlPath && !stored.gcodePath) {
    return json(res, 400, { error: "an stl or gcode path is required" });
  }

  const { item, rev } = addItemRevision(project, b, stored);
  json(res, 200, { item, revision: rev });
}, { local: true });

// Source links (where a revision was drawn) must be http(s): they end up in an <a href>.
function checkSourceUrl(v) {
  if (v === undefined || v === null || v === "") return null;
  let ok = false;
  try { const u = new URL(String(v)); ok = u.protocol === "http:" || u.protocol === "https:"; } catch { /* invalid */ }
  if (!ok) throw Object.assign(new Error("source must be an http(s) URL"), { status: 400 });
  return String(v);
}

// Shared by POST /api/items and POST /api/items/upload: find or create the item
// (same slug = same item), add a revision for the stored files, notify clients.
function addItemRevision(project, b, stored) {
  const sourceUrl = checkSourceUrl(b.sourceUrl);
  const name = String(b.name || "").trim();
  const slug = slugify(b.slug || name);
  let item = db.get("SELECT * FROM items WHERE project_id = ? AND slug = ?", project.id, slug);
  if (!item) item = db.createItem({ projectId: project.id, name, slug, tags: b.tags || [] });
  else if (b.tags) db.setTags("item", item.id, b.tags);

  const st = stored.gcodePath ? gcodeStats(stored.gcodePath) : null;
  const rev = db.addRevision(item.id, {
    ...stored,
    layerCount: st?.layerCount ?? null,
    estSeconds: st?.estSeconds ?? null,
    filamentG: st?.filamentG ?? null,
    filamentType: b.filamentType ?? st?.filamentType ?? null,
    note: String(b.note || ""),
    sourceUrl,
  });
  console.log(`item revision: ${project.slug}/${slug} v${rev.rev}`);
  broadcast();
  return { item: db.item(item.id), rev };
}

// --- sketch upload: token-protected, JSON body (no multipart parser) --------

const UPLOAD_LIMIT = 60 * 1024 * 1024;
const MATERIAL_TYPES = ["PLA", "PETG", "ABS", "ASA", "TPU", "other"];

// Returns { type, line } for a valid material, or { error }.
function checkMaterial(m) {
  if (!m || typeof m !== "object" || Array.isArray(m)) return { error: "material must be an object" };
  if (!MATERIAL_TYPES.includes(m.type)) return { error: `material.type must be one of ${MATERIAL_TYPES.join(", ")}` };
  const name = typeof m.name === "string" ? m.name.trim() : "";
  if (!name || name.length > 80) return { error: "material.name must be 1-80 characters" };
  if (/[\u0000-\u001f\u007f]/.test(name)) return { error: "material.name must not contain control characters" };
  if (typeof m.color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(m.color)) return { error: "material.color must be #rrggbb" };
  return { type: m.type, line: `Material: ${name} (${m.type})` };
}

function uploadAuthorized(req) {
  const token = process.env.SKETCH_UPLOAD_TOKEN || "";
  const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || ""));
  if (!token || !m) return false;
  const a = Buffer.from(m[1]);
  const t = Buffer.from(token);
  return a.length === t.length && timingSafeEqual(a, t);
}

on("POST", /^\/api\/items\/upload$/, async (req, res) => {
  if (!process.env.SKETCH_UPLOAD_TOKEN) return json(res, 404, { error: "not found" });
  if (!uploadAuthorized(req)) return json(res, 401, { error: "bad or missing token" });

  let b;
  try { b = await readJson(req, UPLOAD_LIMIT); }
  catch (e) {
    if (e.status === 413) {
      return send(res, 413, "application/json", JSON.stringify({ error: e.message }), { headers: { Connection: "close" } });
    }
    return json(res, e.status || 400, { error: e.message });
  }
  if (!b || typeof b !== "object" || Array.isArray(b)) return json(res, 400, { error: "json object required" });

  const name = String(b.name || "").trim();
  if (!b.project) return json(res, 400, { error: "project required" });
  if (!name) return json(res, 400, { error: "name required" });
  const files = b.files && typeof b.files === "object" ? b.files : {};
  if (!files.stl) return json(res, 400, { error: "files.stl required" });
  const note = String(b.note || "");
  if (note.length > 2000) return json(res, 400, { error: "note too long (2000 characters max)" });
  let material = null;
  if (b.material !== undefined && b.material !== null) {
    material = checkMaterial(b.material);
    if (material.error) return json(res, 400, { error: material.error });
  } else if (b.material === null) return json(res, 400, { error: "material must be an object" });
  let source = null;
  if (b.source) {
    try {
      const u = new URL(String(b.source));
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("scheme");
      source = String(b.source);
    } catch { return json(res, 400, { error: "source must be an http(s) URL" }); }
  }

  const project = db.project(String(b.project));
  if (!project) return json(res, 404, { error: `no project "${b.project}"` });

  // Decode and validate everything before touching the disk.
  const spec = [["stl", "stlPath", ".stl"], ["scad", "scadPath", ".scad"], ["sketch", null, ".sketch.json"]];
  const planned = [];
  for (const [key, col, ext] of spec) {
    const f = files[key];
    if (!f) continue;
    const base = basename(String(f.name || "").replaceAll("\\", "/"));
    if (!base.toLowerCase().endsWith(ext)) return json(res, 400, { error: `files.${key}.name must end in ${ext}` });
    let data;
    if (typeof f.base64 === "string") data = Buffer.from(f.base64, "base64");
    else if (typeof f.text === "string") data = Buffer.from(f.text, "utf8");
    else return json(res, 400, { error: `files.${key} needs base64 or text` });
    planned.push({ col, ext, data });
  }

  const slug = slugify(name);
  const existing = db.get("SELECT id FROM items WHERE project_id = ? AND slug = ?", project.id, slug);
  const last = existing ? db.get("SELECT MAX(rev) AS m FROM revisions WHERE item_id = ?", existing.id) : null;
  const revNo = (last?.m || 0) + 1;

  const dir = resolve(project.dir);
  const written = [];
  const stored = {};
  try {
    mkdirSync(dir, { recursive: true });
    for (const p of planned) {
      const dest = join(dir, `${slug}-r${revNo}${p.ext}`);
      writeFileSync(dest, p.data, { flag: "wx" });
      written.push(dest);
      if (p.col) stored[p.col] = dest;
    }
  } catch (e) {
    for (const f of written) rmSync(f, { force: true });
    if (e.code === "EEXIST") return json(res, 409, { error: "a file for this revision already exists in the project" });
    throw e;
  }

  let out;
  try { out = addItemRevision(project, {
    name,
    note: material ? (note ? `${note}\n${material.line}` : material.line) : note,
    filamentType: material?.type,
    sourceUrl: source,
  }, stored); }
  catch (e) { for (const f of written) rmSync(f, { force: true }); throw e; }
  json(res, 200, { item: out.item, revision: out.rev });
});

on("GET", /^\/api\/items\/(\d+)$/, (req, res, m) => {
  const it = db.item(Number(m[1]));
  if (!it) return json(res, 404, { error: "no such item" });
  json(res, 200, { ...it, prints: db.prints({ itemId: it.id, limit: 20 }) });
});

on("POST", /^\/api\/items\/(\d+)\/decide$/, async (req, res, m) => {
  const b = await readJson(req);
  const decision = b.action === "approve" ? "approved" : b.action === "reject" ? "rejected" : "";
  if (!decision) return json(res, 400, { error: "action must be approve or reject" });
  const it = db.item(Number(m[1]));
  if (!it || !it.revision) return json(res, 404, { error: "no revision to decide on" });
  if (b.revisionId && Number(b.revisionId) !== it.revision.id) {
    return json(res, 409, { error: "that revision has been superseded", item: it });
  }
  db.decide(it.revision.id, decision, String(b.note || ""));
  if (b.note) db.addNote({ itemId: it.id, body: String(b.note), author: "user" });
  console.log(`${decision}: ${it.projectSlug}/${it.slug} v${it.revision.rev}`);
  broadcast();
  json(res, 200, db.item(it.id));
});

on("POST", /^\/api\/items\/(\d+)\/notes$/, async (req, res, m) => {
  const b = await readJson(req);
  const body = String(b.body || "").trim();
  if (!body) return json(res, 400, { error: "body required" });
  db.addNote({ itemId: Number(m[1]), body, author: b.author || "user" });
  broadcast();
  json(res, 200, db.item(Number(m[1])));
});

on("PATCH", /^\/api\/items\/(\d+)$/, async (req, res, m) => {
  const b = await readJson(req);
  const id = Number(m[1]);
  if (b.tags) db.setTags("item", id, b.tags);
  if (b.name) db.run("UPDATE items SET name = ?, updated_at = ? WHERE id = ?", b.name, now(), id);
  if (b.status) db.setItemStatus(id, b.status);
  broadcast();
  json(res, 200, db.item(id));
});

on("GET", /^\/api\/revisions\/(\d+)\/stl$/, (req, res, m) => {
  const rev = db.get("SELECT * FROM revisions WHERE id = ?", Number(m[1]));
  if (!rev?.stl_path || !existsSync(rev.stl_path)) return json(res, 404, { error: "no stl" });
  if (!inLibrary(rev.stl_path)) return json(res, 403, { error: "outside the library" });
  send(res, 200, "model/stl", readFileSync(rev.stl_path), { cache: "private, max-age=300" });
});

// --- queue -----------------------------------------------------------------

on("GET", /^\/api\/queue$/, (req, res) => json(res, 200, {
  queue: db.queue(),
  history: db.queueHistory(20),
}));

on("POST", /^\/api\/queue$/, async (req, res) => {
  const b = await readJson(req);
  const ids = Array.isArray(b.items) ? b.items : [b.item].filter(Boolean);
  if (!ids.length) return json(res, 400, { error: "items required" });
  const added = ids.map((id) => db.enqueue(Number(id), b.revisionId || null, String(b.note || "")));
  broadcast();
  json(res, 200, { added, queue: db.queue() });
});

on("DELETE", /^\/api\/queue\/(\d+)$/, (req, res, m) => {
  db.dequeue(Number(m[1]));
  broadcast();
  json(res, 200, { queue: db.queue() });
});

on("POST", /^\/api\/queue\/reorder$/, async (req, res) => {
  const b = await readJson(req);
  if (!Array.isArray(b.ids)) return json(res, 400, { error: "ids required" });
  db.reorderQueue(b.ids.map(Number));
  broadcast();
  json(res, 200, { queue: db.queue() });
});

// The peel-off gate. Nothing moves to the next item until this is called.
on("POST", /^\/api\/queue\/release$/, async (req, res) => {
  const b = await readJson(req);

  // The machine may be busy with a job that never came from this queue, so take
  // one fresh reading on this explicit action rather than trusting the cache.
  const s = await poll(true);
  const st = String(s.detail?.status || "").toLowerCase();
  if (s.online && ["printing", "pause", "paused", "busy"].includes(st)) {
    return json(res, 409, {
      error: `the printer is ${st} "${s.detail?.printFileName || "a job"}" — wait for it to finish`,
    });
  }

  const out = db.releaseNext(b.id || null);
  if (out.error) return json(res, 409, out);
  console.log(`queue released: entry ${out.entry.id}`);
  broadcast();
  json(res, 200, { ...out, queue: db.queue() });
});

on("POST", /^\/api\/queue\/(\d+)\/state$/, async (req, res, m) => {
  const b = await readJson(req);
  const state = String(b.state || "");
  if (!["waiting", "ready", "printing", "done", "failed", "skipped"].includes(state)) {
    return json(res, 400, { error: "bad state" });
  }
  const entry = db.setQueueState(Number(m[1]), state, {
    startedAt: state === "printing" ? now() : undefined,
    endedAt: ["done", "failed", "skipped"].includes(state) ? now() : undefined,
    note: b.note,
  });
  broadcast();
  json(res, 200, { entry, queue: db.queue() });
});

// --- history and stats -----------------------------------------------------

on("GET", /^\/api\/prints$/, (req, res, _m, url) => json(res, 200, {
  prints: db.prints({ limit: Number(url.searchParams.get("limit")) || 100 }),
  stats: db.stats(),
}));

on("POST", /^\/api\/prints\/(\d+)\/outcome$/, async (req, res, m) => {
  const b = await readJson(req);
  const p = db.setOutcome(Number(m[1]), String(b.outcome || ""), String(b.note || ""));
  broadcast();
  json(res, 200, p);
});

// --- model rendering -------------------------------------------------------

on("GET", /^\/api\/model$/, (req, res, _m, url) => {
  const name = url.searchParams.get("name") || lastStatus.detail?.printFileName;
  if (!name) return json(res, 404, { error: "no job" });
  const rec = getToolpath(name);
  if (!rec) return json(res, 404, { error: "gcode not found locally", name });
  send(res, 200, "application/octet-stream", rec.buf, {
    headers: {
      "X-Model-Name": encodeURIComponent(basename(rec.file)),
      "X-Layer-Count": String(rec.meta.layerCount),
    },
  });
});

on("GET", /^\/api\/model-meta$/, (req, res, _m, url) => {
  const name = url.searchParams.get("name") || lastStatus.detail?.printFileName;
  if (!name) return json(res, 404, { error: "no job" });
  const rec = getToolpath(name);
  if (!rec) return json(res, 404, { error: "gcode not found locally", name });
  json(res, 200, { name: basename(rec.file), ...rec.meta });
});

// --- static ----------------------------------------------------------------

function serveStatic(urlPath, res) {
  let rel = decodeURIComponent(urlPath.split("?")[0]);
  if (rel === "/") rel = "/index.html";
  rel = rel.replace(/^\/+/, "").replace(/\\/g, "/");
  const abs = resolve(PUBLIC, rel);
  const root = resolve(PUBLIC) + sep;
  if (abs !== resolve(PUBLIC) && !abs.startsWith(root)) return send(res, 403, "text/plain", "forbidden");
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    // Client-side routes fall back to the app shell.
    if (!rel.includes(".")) return send(res, 200, MIME[".html"], readFileSync(join(PUBLIC, "index.html")));
    return send(res, 404, "text/plain", "not found");
  }
  const ext = extname(abs).toLowerCase();
  send(res, 200, MIME[ext] || "application/octet-stream", readFileSync(abs), {
    cache: rel.startsWith("vendor/") ? "public, max-age=86400" : "no-store",
  });
}

function lanAddrs() {
  const out = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const n of list || []) if (n.family === "IPv4" && !n.internal) out.push(n.address);
  }
  return out;
}

// Printers announce themselves over UDP in a format nobody has documented, so
// look for port 8898 across this computer's /24 networks instead.
function probe(ip, ms = 400) {
  return new Promise((done) => {
    const s = createConnection({ host: ip, port: PORT_PRINTER });
    const end = (v) => { s.destroy(); done(v); };
    s.setTimeout(ms);
    s.on("connect", () => end(ip));
    s.on("timeout", () => end(null));
    s.on("error", () => end(null));
  });
}

async function discoverPrinters() {
  const bases = [...new Set(lanAddrs().map((a) => a.split(".").slice(0, 3).join(".")))];
  const found = [];
  for (const base of bases) {
    const targets = Array.from({ length: 254 }, (_, i) => `${base}.${i + 1}`);
    for (let i = 0; i < targets.length; i += 64) {
      found.push(...(await Promise.all(targets.slice(i, i + 64).map((t) => probe(t)))).filter(Boolean));
    }
  }
  return { found, scanned: bases.map((b) => `${b}.0/24`) };
}

async function onRequest(req, res) {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const path = url.pathname;

  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = path.match(r.pattern);
    if (!m) continue;
    if (r.local && !canEditSettings(req)) return json(res, 403, { error: "this endpoint is local only (config.json: allowRemoteSettings)" });
    try { return await r.handler(req, res, m, url); }
    catch (e) {
      console.error(`${req.method} ${path}:`, e.message);
      if (!res.headersSent) return json(res, e.status >= 400 && e.status < 500 ? e.status : 500, { error: String(e.message || e) });
      return res.end();
    }
  }

  if (req.method === "GET") return serveStatic(path, res);
  send(res, 405, "text/plain", "method not allowed");
}

for (const dir of [CFG.projectsRoot, ...CFG.gcodeDirs]) {
  if (!existsSync(dir)) continue;
  try { watch(dir, { persistent: false }, () => toolCache.clear()); }
  catch { /* watch is optional */ }
}

function listenOn(port) {
  const s = http.createServer(onRequest);
  s.on("error", (e) => console.error(`Could not listen on ${port}: ${e.code || e.message}`));
  s.listen(port, "0.0.0.0", () => {
    for (const a of ["127.0.0.1", ...lanAddrs()]) {
      console.log(`  ${port === 80 ? `http://${a}` : `http://${a}:${port}`}`);
    }
  });
  return s;
}

console.log("Flashforge Adventurer 5M / 5M Pro dashboard — projects, queue, history, filament change");
console.log(`  library  ${CFG.library}`);
console.log(`  projects ${CFG.projectsRoot}`);
console.log(`  db       ${CFG.db}`);
listenOn(CFG.port);
if (CFG.listen80 && CFG.port !== 80) listenOn(80);
console.log(configured()
  ? `Printer ${CFG.ip}:${PORT_PRINTER} is read while a tab has auto-refresh on; only a filament change drives it.`
  : "No printer yet: open Settings in the dashboard.");
