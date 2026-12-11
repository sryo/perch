#!/usr/bin/env node
// Live check of where agent tabs live, on Canary with another app in front: a loft tab
// in the user's browser (its raise given back), navigated and clicked with the front
// app unchanged, then handed to the user with notify {tabId}: the window moves onto
// the main display behind the front app, and perch exiting leaves it open. Only
// windows showing this script's own page are closed at the end.
//   node scripts/handoff-live.mjs --yes
// The last line is the number of failed checks.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { connect, text, ROOT } from "./mcp-client.mjs";

if (!process.argv.includes("--yes")) { console.error("drives Canary on a loft; pass --yes"); process.exit(2); }
const APP = "Google Chrome Canary";
const jxa = (src) => execFileSync("osascript", ["-l", "JavaScript", "-e", src], { encoding: "utf8" }).trim();
const frontPid = () => Number(jxa(`ObjC.import("AppKit"); $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier`));
const page = `file://${join(ROOT, "test", "fixtures", "job-widgets.html")}`;
const mark = "#perch-handoff-live";
const mine = () => JSON.parse(jxa(`const a = Application(${JSON.stringify(APP)}); JSON.stringify(a.running() ? a.windows().filter((w) => { try { return w.tabs.url().some((u) => u.includes(${JSON.stringify(mark)})); } catch (e) { return false; } }).map((w) => ({ id: w.id(), b: w.bounds() })) : [])`));

let failed = 0;
const check = (ok, what) => { if (!ok) failed++; console.error(`${ok ? "PASS" : "FAIL"} ${what}`); };
const front0 = frontPid();
// The front app sampled every 80ms while a step runs: a raise given back still shows.
async function watched(name, fn, allowBlip = false) {
  let blips = 0, stop = false;
  const sampler = (async () => { while (!stop) { if (frontPid() !== front0) blips++; await new Promise((r) => setTimeout(r, 80)); } })();
  const out = await fn();
  await new Promise((r) => setTimeout(r, 600));
  stop = true; await sampler;
  const end = frontPid();
  check(end === front0, `${name}: front app unchanged at the end (${front0} -> ${end})`);
  if (!allowBlip) check(blips === 0, `${name}: front app never changed while it ran (${blips} samples)`);
  else console.error(`INFO ${name}: front app away for ${blips} samples (a raise given back)`);
  return out;
}
const parse = (r) => { const t = text(r); try { return { t, o: JSON.parse(t) }; } catch { return { t, o: null }; } };

const client = await connect({ timeoutMs: 90000, env: { ...process.env, PERCH_AWAKE: "0" } });
let tab = null;
try {
  const made = parse(await watched("new_tab loft", () => client.call("new_tab", { app: APP, url: page + mark, loft: "1280x800" }), true));
  tab = made.o && made.o.tabId;
  check(!!tab && made.o.app === APP, `new_tab opens in ${APP}, never Safari: ${made.t}`);
  if (tab) {
    const nav = parse(await watched("navigate", () => client.call("navigate", { url: page + mark + "-2", target: { tabId: tab } })));
    check(nav.o && /handoff-live-2/.test(nav.o.url || ""), `navigate loads from the page: ${nav.t}`);
    if (nav.o && nav.o.tabId) tab = nav.o.tabId;
    const click = parse(await watched("trusted click", () => client.call("click", { selector: "#country", trusted: true, target: { tabId: tab } })));
    check(click.o && click.o.ok === true, `a trusted click lands on the loft tab: ${click.t}`);
    const given = parse(await watched("notify hand-off", () => client.call("notify", { message: "perch live check: this window is yours now", tabId: tab, sound: "" })));
    check(given.o && given.o.handed === tab && given.o.moved === true, `notify hands it over and moves the window: ${given.t}`);
    const w = mine()[0];
    check(!!w && w.b.x >= 0 && w.b.y >= 0, `the window is on the main display: ${JSON.stringify(w)}`);
  }
} catch (e) {
  failed++;
  console.error(`FAIL ${e.message}`);
} finally {
  client.close();
}
await new Promise((r) => setTimeout(r, 3000));
check(mine().length === 1, `perch exiting left the handed-over window open (${mine().length})`);
for (const w of mine()) { try { jxa(`Application(${JSON.stringify(APP)}).windows.byId(${Number(w.id)}).close()`); } catch {} }
check(frontPid() === front0, "front app unchanged after cleanup");
console.log(failed);
process.exit(failed ? 1 : 0);
