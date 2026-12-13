#!/usr/bin/env node
// Stands in for the loft CLI (github.com/sryo/loft) for perch's new_tab {loft:"WxH"}:
// logs each argv line to $FAKE_LOFT_LOG, answers `up WxH --new --owner <pid> --json`
// by writing $LOFT_HOME/lofts/loft-<n>.json (its holder pid: the caller, alive) for
// display $FAKE_LOFT_DISPLAY, and `down <id>` by removing it. FAKE_LOFT=fail answers
// up as loft does when the display can't be added; FAKE_LOFT=bad_size as for a bad size, FAKE_LOFT=limit as at macOS's display limit.
import { appendFileSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
const argv = process.argv.slice(2);
if (process.env.FAKE_LOFT_LOG) appendFileSync(process.env.FAKE_LOFT_LOG, argv.join(" ") + "\n");
const dir = join(process.env.LOFT_HOME, "lofts");
if (argv[0] === "up") {
  if (process.env.FAKE_LOFT === "fail") { console.log(JSON.stringify({ ok: false, code: "display_failed", error: "could not add the display: CGVirtualDisplay returned no display" })); process.exit(1); }
  if (process.env.FAKE_LOFT === "limit") { console.log(JSON.stringify({ ok: false, code: "display_limit", error: "macOS took no more displays and none went in 60s; 1 loft is up: loft-9 1280x800 (Documents, owner pid 1). Take down one that is done (loft down loft-9), or retry with --wait <seconds>" })); process.exit(1); }
  const [w, h] = argv[1].split("x").map(Number);
  if (process.env.FAKE_LOFT === "bad_size" || w < 240) { console.log(JSON.stringify({ ok: false, code: "bad_size", error: `size must be WIDTHxHEIGHT, from 240x240 to 5120x2880 (got ${argv[1]})` })); process.exit(2); }
  const displayId = Number(process.env.FAKE_LOFT_DISPLAY || 81);
  const owner = Number(argv[argv.indexOf("--owner") + 1]);
  mkdirSync(dir, { recursive: true });
  // Ups at once never share an id (loft takes a lock): the record is made exclusively.
  let n = 1, id;
  for (;; n++) { id = `loft-${n}`; try { writeFileSync(join(dir, `${id}.json`), "", { flag: "wx" }); break; } catch (e) { if (e.code !== "EEXIST") throw e; } }
  // Each loft is a display of its own, left of the last: loft-<n> is display $FAKE_LOFT_DISPLAY + n - 1.
  const d = displayId + n - 1, x = -w * n;
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ pid: process.ppid, cmd: "holder.js", displayId: d, x, y: 0, w, h, serial: 2, owner, started: "2026-11-10T10:00:00Z" }));
  console.log(JSON.stringify({ up: true, id, displayId: d, vendor: 0x6c66, product: 0x7466, name: "loft", bounds: { x, y: 0, w, h } }));
} else if (argv[0] === "down") {
  rmSync(join(dir, `${argv[1]}.json`), { force: true });
  console.log(`loft ${argv[1]} is down`);
}
