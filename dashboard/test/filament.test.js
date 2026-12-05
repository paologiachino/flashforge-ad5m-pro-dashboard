import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { stepGcode, changeTemp, parseM105, parseM119, checkLoaded, sendGcode } from "../filament.js";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// --- pure helpers ----------------------------------------------------------

test("extrude moves are split under Klipper's 50 mm limit", () => {
  for (const step of ["unload", "load", "purge"]) {
    const g = stepGcode(step);
    assert.equal(g[0], "M83");
    for (const l of g.slice(1)) {
      const e = Math.abs(Number(/E(-?[\d.]+)/.exec(l)[1]));
      assert.ok(e > 0 && e <= 45, `${step}: ${l}`);
    }
  }
  const sum = (g) => g.slice(1).reduce((a, l) => a + Number(/E(-?[\d.]+)/.exec(l)[1]), 0);
  assert.equal(sum(stepGcode("unload")), 8 - 85);
  assert.equal(sum(stepGcode("load")), 90);
  assert.equal(sum(stepGcode("purge", { purgeMm: 500 })), 60);
  assert.throws(() => stepGcode("G28"));
});

test("change temperature is the hotter of the two materials", () => {
  assert.equal(changeTemp("PLA", "PLA"), 220);
  assert.equal(changeTemp("PLA", "PETG"), 255);
  assert.equal(changeTemp("PETG", "PLA"), 255);
  assert.equal(changeTemp("PLA", "ABS"), 260);
  assert.throws(() => changeTemp("PLA", "NYLON"));
});

test("parses M105 and M119 replies", () => {
  assert.deepEqual(parseM105("CMD M105 Received.\r\nT0:222.4/220.0 T1:0.0/0.0 B:23.3/0.0\r\nok\r\n"), { nozzle: 222.4, target: 220 });
  assert.equal(parseM119("Endstop: X-max: 110\r\nMachineStatus: BUILDING_FROM_SD\r\nok\r\n"), "BUILDING_FROM_SD");
});

test("loaded material validation", () => {
  assert.deepEqual(checkLoaded({ type: "PETG", name: " Sunlu ", color: "#112233" }), { type: "PETG", name: "Sunlu", color: "#112233" });
  assert.ok(checkLoaded({ type: "WOOD" }).error);
  assert.ok(checkLoaded({ type: "PLA", color: "red" }).error);
});

// --- fake printer on the G-code port ---------------------------------------

const printer = { machine: "READY", nozzle: 24, target: 0, log: [] };

function fakePrinter() {
  return new Promise((res) => {
    const srv = createServer((sock) => {
      let buf = "";
      sock.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\r\n")) >= 0) {
          const line = buf.slice(0, i).replace(/^~/, "");
          buf = buf.slice(i + 2);
          const code = line.split(" ")[0];
          printer.log.push(line);
          let body = "";
          if (code === "M601") body = "Control Success V2.1.\r\n";
          if (code === "M105") body = `T0:${printer.nozzle}/${printer.target} T1:0.0/0.0 B:23.0/0.0\r\n`;
          if (code === "M119") body = `Endstop: X-max: 110 Y-max: 110 Z-min: 0\r\nMachineStatus: ${printer.machine}\r\nMoveMode: READY\r\n`;
          if (code === "M104") printer.target = Number(/S(\d+)/.exec(line)[1]);
          sock.write(`CMD ${code} Received.\r\n${body}ok\r\n`);
        }
      });
    });
    srv.listen(0, "127.0.0.1", () => res(srv));
  });
}

let gsrv, child, base, tmp;

before(async () => {
  gsrv = await fakePrinter();
  tmp = mkdtempSync(join(tmpdir(), "dash-filament-"));
  for (let attempt = 0; attempt < 8 && !base; attempt++) {
    const port = 35000 + Math.floor(Math.random() * 1000);
    child = spawn(process.execPath, ["server.js"], {
      cwd: ROOT,
      env: {
        ...process.env,
        DASH_PORT: String(port),
        DASH_LISTEN80: "0",
        DASH_DB: join(tmp, "dash.db"),
        PRINT_LIBRARY: join(tmp, "lib"),
        PROJECTS_ROOT: join(tmp, "projects"),
        GCODE_DIRS: join(tmp, "gcode"),
        PRINTER_IP: "127.0.0.1", PRINTER_SERIAL: "SNTEST", PRINTER_CHECKCODE: "abcd1234",
        PRINTER_CONFIG: join(tmp, "printer.json"),
        PRINTER_GCODE_PORT: String(gsrv.address().port),
        SKETCH_UPLOAD_TOKEN: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    for (let i = 0; i < 100 && child.exitCode === null; i++) {
      if (out.includes(`Could not listen on ${port}`)) break;
      try { if ((await fetch(`http://127.0.0.1:${port}/api/filament`)).ok) { base = `http://127.0.0.1:${port}`; break; } } catch { /* not yet */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!base) child.kill();
  }
  assert.ok(base, "dashboard did not start");
});

after(() => {
  child?.kill();
  gsrv?.close();
  rmSync(tmp, { recursive: true, force: true });
});

const step = (body) => fetch(`${base}/api/filament`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const sent = () => printer.log.filter((l) => !/^M60[12]|^M119|^M105/.test(l.split(" ")[0]));

test("sendGcode takes and releases control around the commands", async () => {
  printer.log.length = 0;
  const r = await sendGcode("127.0.0.1", ["M105"], { port: gsrv.address().port });
  assert.deepEqual(printer.log, ["M601 S1", "M105", "M602"]);
  assert.match(r[0], /T0:/);
});

test("refuses everything that moves or heats while a print is running", async () => {
  printer.machine = "BUILDING_FROM_SD";
  printer.log.length = 0;
  const r = await step({ step: "heat", from: "PLA", to: "PETG" });
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /busy/);
  assert.deepEqual(sent(), []);
  printer.machine = "READY";
});

test("extruding before heat or while cold is refused", async () => {
  printer.log.length = 0;
  assert.equal((await step({ step: "unload" })).status, 409);
  assert.equal((await step({ step: "heat", from: "PLA", to: "PETG" })).status, 200);
  assert.deepEqual(sent(), ["M104 S255"]);
  printer.nozzle = 200;
  const r = await step({ step: "unload" });
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /wait until it reaches 250/);
});

test("full PLA -> PETG change, recorded for slicing", async () => {
  printer.nozzle = 254;
  printer.log.length = 0;
  for (const s of ["unload", "load", "purge"]) assert.equal((await step({ step: s })).status, 200, s);
  assert.deepEqual(sent(), [...stepGcode("unload"), ...stepGcode("load"), ...stepGcode("purge")]);

  // A print starting mid-change locks extrusion again.
  printer.machine = "PAUSED";
  assert.equal((await step({ step: "purge" })).status, 409);
  printer.machine = "READY";

  printer.log.length = 0;
  const r = await step({ step: "finish", name: "Sunlu PETG", color: "#202020" });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.change, null);
  assert.equal(j.loaded.type, "PETG");
  assert.deepEqual(sent(), ["M104 S0"]);
  const file = join(tmp, "filament.json");
  assert.ok(existsSync(file));
  assert.equal(JSON.parse(readFileSync(file, "utf8")).name, "Sunlu PETG");
  assert.equal((await (await fetch(`${base}/api/status`)).json()).loadedFilament.type, "PETG");
});

test("cancel turns the heater off; record needs no printer", async () => {
  await step({ step: "heat", from: "PETG", to: "PLA" });
  printer.log.length = 0;
  assert.equal((await step({ step: "cancel" })).status, 200);
  assert.deepEqual(sent(), ["M104 S0"]);

  printer.log.length = 0;
  const r = await step({ step: "record", type: "ASA", name: "", color: "" });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).loaded.type, "ASA");
  assert.deepEqual(printer.log, []);
  assert.equal((await step({ step: "record", type: "WOOD" })).status, 400);
});
