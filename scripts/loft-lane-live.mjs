#!/usr/bin/env node
// Live check that a perch already running sees each loft made later. Page JS in a
// Chromium tab is an NSAppleScript `tell`, and after one the osascript process hears
// of displays only from its app events, so every later loft read as gone. Here one
// real lane runs a `tell` (Finder, a read) while each loft is up, then must see the
// next. It makes only its own lofts, no window, and takes each down.
//   node scripts/loft-lane-live.mjs
// The last line is the number of failed checks.
import { execFileSync } from "node:child_process";
process.env.PERCH_AWAKE = "0";
const { DAEMONS } = await import("../server.js");

const loft = (...a) => execFileSync("loft", a, { encoding: "utf8", timeout: 30000 });
let up = null, failed = 0;
const down = () => { if (up) try { loft("down", up.id); } catch {} up = null; };
process.on("exit", down);
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => process.exit(1));

const TELL = `(function(){return $.NSAppleScript.alloc.initWithSource('tell application "Finder" to get name of startup disk').executeAndReturnError(null).isNil()?"no":"ok"})()`;
// A runtime call that reads the display and has no window to act on, then the display as the lane has it.
const width = (d) => `(function(){__perch.takeNote();__perch.closeDeskWins({wins:[{app:"none",id:1,displayId:${d}}]});return $.CGDisplayBounds(${d}).size.width})()`;
for (let i = 1; i <= 3; i++) {
  up = JSON.parse(loft("up", "1280x800", "--new", "--label", "perch-loft-lane", "--owner", String(process.pid), "--json"));
  const w = Number(await DAEMONS.fast.run(width(up.displayId), 8000)), told = await DAEMONS.fast.run(TELL, 8000);
  const ok = w === 1280 && told === "ok";
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} loft ${i}: the lane sees it ${w} wide${told === "ok" ? "" : "; Finder didn't answer the tell"}`);
  down();
}
for (const d of Object.values(DAEMONS)) d.kill();
console.log(failed);
process.exit(failed ? 1 : 0);
