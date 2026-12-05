// Filament change for the Adventurer 5M / 5M Pro.
//
// The HTTP API on :8898 can set temperatures but cannot move the extruder, so
// this talks to the printer's legacy G-code port (:8899): every line is sent
// as "~<gcode>\r\n" and answered with "CMD <code> Received." ... "ok".
// M601 S1 takes control, M602 releases it. The firmware runs these through
// Klipper, which refuses cold extrusion and caps a single extrude-only move,
// so long moves are split into short ones.

import { createConnection } from "node:net";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const GCODE_PORT = 8899;

// Nozzle temperature for changing each material. Unloading needs the hotter of
// the old and the new material, so the old plastic is soft enough to pull.
export const CHANGE_TEMPS = { PLA: 220, PETG: 255, ABS: 260, ASA: 260, TPU: 230 };
export const MATERIALS = Object.keys(CHANGE_TEMPS);
export const MAX_NOZZLE = 280;
// Extruding is allowed once the nozzle is this close to the change temperature.
export const TEMP_SLACK = 5;

const MAX_MOVE = 45; // Klipper's max_extrude_only_distance defaults to 50 mm

function moves(total, feed) {
  const out = [];
  let left = Math.abs(total);
  const sign = total < 0 ? "-" : "";
  while (left > 0) {
    const step = Math.min(MAX_MOVE, left);
    out.push(`G1 E${sign}${step} F${feed}`);
    left -= step;
  }
  return out;
}

// G-code for each extruder step. M83 = relative extrusion, so every step
// stands on its own whatever ran before.
export function stepGcode(step, { purgeMm = 20 } = {}) {
  switch (step) {
    // Push a little first so the molten tip does not string, then pull the
    // filament clear of the drive gears (direct drive: ~70 mm is plenty).
    case "unload": return ["M83", ...moves(8, 300), ...moves(-85, 1500)];
    // Feed down to the nozzle at 5 mm/s, then purge slowly until the old
    // colour is gone.
    case "load": return ["M83", ...moves(60, 300), ...moves(30, 180)];
    case "purge": return ["M83", ...moves(Math.max(5, Math.min(60, Number(purgeMm) || 20)), 180)];
    default: throw new Error(`unknown step "${step}"`);
  }
}

export function changeTemp(from, to) {
  const a = CHANGE_TEMPS[from];
  const b = CHANGE_TEMPS[to];
  if (!a) throw new Error(`unknown material "${from}"`);
  if (!b) throw new Error(`unknown material "${to}"`);
  return Math.max(a, b);
}

export function parseM105(text) {
  const m = /T0:\s*([\d.]+)\s*\/\s*([\d.]+)/.exec(text);
  return m ? { nozzle: Number(m[1]), target: Number(m[2]) } : null;
}

export function parseM119(text) {
  const m = /MachineStatus:\s*(\S+)/.exec(text);
  return m ? m[1] : null;
}

// Send G-code lines over :8899 and return each reply. One connection per call,
// taking control with M601 S1 and releasing it with M602 at the end.
export function sendGcode(ip, lines, { port = GCODE_PORT, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const all = ["M601 S1", ...lines, "M602"];
    const replies = [];
    let buf = "";
    let i = 0;
    const sock = createConnection({ host: ip, port });
    const fail = (e) => { sock.destroy(); reject(e); };
    sock.setTimeout(timeoutMs, () => fail(new Error(`no answer from ${ip}:${port}`)));
    sock.on("error", (e) => fail(new Error(
      /ECONNREFUSED/.test(e.code) ? `${ip}:${port} refused: is LAN mode on?` : `${ip}:${port}: ${e.message}`)));
    const next = () => {
      if (i >= all.length) { sock.end(); return resolve(replies.slice(1, -1)); }
      sock.write(`~${all[i]}\r\n`);
    };
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      // Each reply ends with a line that is just "ok".
      let m;
      while ((m = /(?:^|\r?\n)ok\r?\n/.exec(buf))) {
        const reply = buf.slice(0, m.index + m[0].length);
        buf = buf.slice(m.index + m[0].length);
        if (i === 0 && !/Control Success/i.test(reply)) return fail(new Error(`printer refused control: ${reply.trim()}`));
        replies.push(reply);
        i += 1;
        next();
      }
    });
    sock.on("connect", next);
  });
}

// --- loaded material -------------------------------------------------------

export function readLoaded(file) {
  if (!existsSync(file)) return null;
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    return MATERIALS.includes(j.type) ? j : null;
  } catch { return null; }
}

export function writeLoaded(file, m) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(m, null, 2) + "\n");
}

// Validate { type, name?, color? } for the newly loaded spool.
export function checkLoaded(b) {
  if (!b || !MATERIALS.includes(b.type)) return { error: `material must be one of ${MATERIALS.join(", ")}` };
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) return { error: "name must be up to 80 plain characters" };
  if (b.color != null && b.color !== "" && !/^#[0-9a-fA-F]{6}$/.test(b.color)) return { error: "color must be #rrggbb" };
  return { type: b.type, name: name || null, color: b.color || null };
}
