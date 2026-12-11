#!/usr/bin/env node
// Live check of where agent tabs live, on Canary with another app in front: a loft tab
// in the user's browser (its raise given back), navigated and clicked with the front
// app unchanged, then handed to the user with notify {tabId}: the window moves onto
// the main display behind the front app, and perch exiting leaves it open. Only
// windows showing this script's own page are closed at the end.
//   node scripts/handoff-live.mjs --yes
// --desk instead: two loft tabs in sequence, the second taking the first one's parked
// window (same window, nothing made, front app never away), the first handle stale,
// sessionStorage gone; perch exiting hands the parked window to the desk, and the
// reaper it leaves closes it once its time (15s here) is up.
//   node scripts/handoff-live.mjs --yes --desk
// --servers instead: two perch servers in sequence, as one per agent stage; the second
// adopts the window the first parked on exit (front app never away), and the reaper
// the second leaves closes it and downs its loft once its time (15s here) is up.
//   node scripts/handoff-live.mjs --yes --servers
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
async function desk() {
  const { createServer } = await import("node:http");
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(join(ROOT, "test", "fixtures", "job-widgets.html"));
  const server = createServer((q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end(html); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = (n) => `http://127.0.0.1:${server.address().port}/job${n}${mark}`;
  const winExists = (id) => jxa(`try { Application(${JSON.stringify(APP)}).windows.byId(${Number(id)}).id(); "yes" } catch (e) { "no" }`) === "yes";
  const client = await connect({ timeoutMs: 90000, env: { ...process.env, PERCH_AWAKE: "0", PERCH_LOFT_IDLE_MS: "15000" } });
  let wid = null;
  try {
    const a = parse(await watched("desk: first loft tab", () => client.call("new_tab", { app: APP, url: url(1), loft: "1280x800" }), true));
    check(!!(a.o && a.o.tabId), `first loft tab: ${a.t}`);
    wid = (mine()[0] || {}).id;
    await client.call("eval_js", { script: "sessionStorage.setItem('job', '1'); return 1", target: { tabId: a.o.tabId } });
    const c = parse(await watched("desk: close_tab parks", () => client.call("close_tab", { tabId: a.o.tabId })));
    check(c.o && c.o.ok === true && c.o.window === true, `close_tab: ${c.t}`);
    check(wid != null && winExists(wid), `the window stays, parked (${wid})`);
    const b = parse(await watched("desk: second loft tab reuses", () => client.call("new_tab", { app: APP, url: url(2), loft: "1280x800" })));
    check(!!(b.o && b.o.tabId) && b.o.tabId !== a.o.tabId, `second loft tab, a new handle: ${b.t}`);
    const w2 = mine();
    check(w2.length === 1 && w2[0].id === wid, `the same window took it: ${JSON.stringify(w2)}`);
    const href = parse(await client.call("eval_js", { script: "return [location.href, sessionStorage.getItem('job')]", target: { tabId: b.o.tabId } }));
    check(href.o && href.o[0] === url(2) && href.o[1] === null, `loaded from the page, sessionStorage empty: ${href.t}`);
    const old = parse(await client.call("eval_js", { script: "return 1", target: { tabId: a.o.tabId } }));
    check(/^error: stale_tab: /.test(old.t), `the first handle is stale: ${old.t}`);
    await client.call("close_tab", { tabId: b.o.tabId });
  } catch (e) {
    failed++;
    console.error(`FAIL ${e.message}`);
  } finally {
    client.close();
  }
  await new Promise((r) => setTimeout(r, 3000));
  check(wid != null && winExists(wid), "perch exiting left the parked window for the next perch");
  let gone = false;
  for (let i = 0; i < 40 && !gone; i++) { await new Promise((r) => setTimeout(r, 1000)); gone = !winExists(wid); }
  check(gone, "the reaper closed it once its time was up");
  server.close();
  check(frontPid() === front0, "front app unchanged at the end");
  console.log(failed);
  process.exit(failed ? 1 : 0);
}
async function servers() {
  const { createServer } = await import("node:http");
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(join(ROOT, "test", "fixtures", "job-widgets.html"));
  const server = createServer((q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end(html); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = (n) => `http://127.0.0.1:${server.address().port}/job${n}${mark}`;
  const winExists = (id) => jxa(`try { Application(${JSON.stringify(APP)}).windows.byId(${Number(id)}).id(); "yes" } catch (e) { "no" }`) === "yes";
  const loftUp = (id) => { try { return !/ is down$/m.test(execFileSync("loft", ["status", id], { encoding: "utf8" })); } catch { return false; } };
  const env = { ...process.env, PERCH_AWAKE: "0", PERCH_LOFT_IDLE_MS: "15000" };
  let wid = null, lid = null;
  try {
    const one = await connect({ timeoutMs: 90000, env });
    try {
      const a = parse(await watched("servers: first perch's loft tab", () => one.call("new_tab", { app: APP, url: url(1), loft: "1280x800" }), true));
      check(!!(a.o && a.o.tabId), `first perch: ${a.t}`);
      wid = (mine()[0] || {}).id;
      lid = a.o && a.o.loft;
    } finally { one.close(); }
    await new Promise((r) => setTimeout(r, 3000));
    check(wid != null && winExists(wid) && loftUp(lid), `the first perch exited and its window waits, parked, its loft up (${wid}, ${lid})`);
    const two = await connect({ timeoutMs: 90000, env });
    try {
      const b = parse(await watched("servers: second perch adopts", () => two.call("new_tab", { app: APP, url: url(2), loft: "1280x800" })));
      check(!!(b.o && b.o.tabId) && b.o.loft === lid, `second perch: ${b.t}`);
      const w2 = mine();
      check(w2.length === 1 && w2[0].id === wid, `the same window took it: ${JSON.stringify(w2)}`);
      const href = parse(await two.call("eval_js", { script: "return location.href", target: { tabId: b.o.tabId } }));
      check(href.t === url(2), `loaded from the page: ${href.t}`);
      await two.call("close_tab", { tabId: b.o.tabId });
    } finally { two.close(); }
  } catch (e) {
    failed++;
    console.error(`FAIL ${e.message}`);
  }
  let gone = false;
  for (let i = 0; i < 40 && !gone; i++) { await new Promise((r) => setTimeout(r, 1000)); gone = wid != null && !winExists(wid) && !loftUp(lid); }
  check(gone, `the reaper closed the parked window and downed ${lid}`);
  server.close();
  check(frontPid() === front0, "front app unchanged at the end");
  console.log(failed);
  process.exit(failed ? 1 : 0);
}
const parse = (r) => { const t = text(r); try { return { t, o: JSON.parse(t) }; } catch { return { t, o: null }; } };

if (process.argv.includes("--desk")) await desk();
if (process.argv.includes("--servers")) await servers();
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
