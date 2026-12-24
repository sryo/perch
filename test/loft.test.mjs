// new_tab {loft:true}: a window of perch's own on loft's hidden display
// (github.com/sryo/loft), read from $LOFT_HOME/holder.json and checked against
// the display itself. It is placed in the make where the browser takes bounds,
// never activated, kept out of untargeted calls, and closed by close_tab with
// its last tab. Tool errors that need the user's window name the loft.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { basename, join } from "node:path";
import { JXA_PRELUDE, DAEMONS, handleCall, focus, loft, loftIdle, loftIdleClose, loftShutdown, deskReap, deskReaperLoop, LOFT_IDLE_MS, rooms, roomHint, INSTRUCTIONS, deps } from "../server.js";
import { makeWorld } from "./fakes/jxa-world.mjs";
import { tempDir } from "../scripts/temp-dirs.mjs";
import { page } from "./helpers/page.mjs";

const RECT = { x: 4000, y: 0, w: 1440, h: 900 };
const LOFT_DISPLAY = { id: 77, ...RECT, vendor: 0x6c66, product: 0x7466 };
const DOWN = "error: no_browser: the loft is down; ask for a size and perch makes one: new_tab {url, loft:\"1280x800\"}";
const chrome = (windows, extra = {}) => ({ name: "Google Chrome", kind: "chrome", windows, ...extra });
const safari = (windows, extra = {}) => ({ name: "Safari", kind: "safari", windows, ...extra });
const userWin = (p = "u") => ({ id: 1, active: 0, tabs: [{ url: `https://${p}.test/`, title: p, id: p }] });

let world, home;
function holder(h) {
  writeFileSync(join(home, "holder.json"), JSON.stringify({ pid: process.pid, cmd: "osascript -l JavaScript holder.js", displayId: 77, ...RECT, started: "2026-11-09T10:00:00Z", ...h }));
}
// With SIZED among the displays, every loft the fake loft CLI has up is a display too,
// at its record's frame, gone once it is down; setting world.state.displays ends that.
function loftDisplays() {
  try { return readdirSync(join(home, "lofts")).flatMap((f) => { try { const r = JSON.parse(readFileSync(join(home, "lofts", f), "utf8")); return [{ id: r.displayId, x: r.x, y: r.y, w: r.w, h: r.h, vendor: 0x6c66, product: 0x7466 }]; } catch { return []; } }); } catch { return []; }
}
function install(spec, { displays = [LOFT_DISPLAY] } = {}) {
  world = makeWorld(spec);
  let base = displays, live = displays.includes(SIZED);
  Object.defineProperty(world.state, "displays", {
    get: () => (world.state.stale ? [] : live ? base.filter((d) => d !== SIZED).concat(loftDisplays()) : base),
    set: (v) => { base = v; live = false; },
    configurable: true,
  });
  world.run(JXA_PRELUDE);
  DAEMONS.fast = world.daemon;
  DAEMONS.slow = world.daemon;
  world.reset();
}
// A lane that ran an NSAppleScript `tell` hears of displays only as it takes its app's events.
const staleLane = () => { world.state.stale = true; };
const call = async (name, args) => {
  const r = await handleCall(name, args);
  const t = r.content.find((c) => c.type === "text")?.text;
  return { r, t, o: (() => { try { return JSON.parse(t); } catch { return t; } })() };
};
const made = () => world.log.filter(([k]) => k === "makeWindow");
const activations = () => Object.keys(world.counts).filter((k) => /^activate\(/.test(k));

beforeEach((t) => {
  home = tempDir("perch-loft-", t);
  process.env.LOFT_HOME = home;
  // No rooms here: the user's own registry would add room hints to errors.
  rooms.home = join(home, "rooms");
  focus.granted = true;
  loft.wins.clear();
  loft.owned.clear();
  loft.winLoft.clear();
  loft.tabWin.clear();
  loft.parked.clear();
  loft.winInfo.clear();
  loft.gens.clear();
  loft.displays.length = 0;
  loftIdle.closed.clear();
  loftIdle.ms = 3600000;
  // Never the real loft: a test that wants one sets the fake (sized()).
  process.env.LOFT_BIN = join(home, "no-such-loft");
  delete process.env.FAKE_LOFT_LOG;
});

test("R1 with the default loft down, loft:true makes one of the routed size, so no window of the user's is needed", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  const { r, o } = await call("new_tab", { url: "https://a.test/", loft: true });
  assert.equal(r.isError, undefined, JSON.stringify(o));
  assert.match(runs()[0], /^up 1280x800 --new /);
  assert.equal(o.loft, "loft-1");
});

test("R1 a holder whose display is gone or isn't loft's makes no window", async () => {
  for (const displays of [[], [{ ...LOFT_DISPLAY, vendor: 0x610 }]]) {
    install({ browsers: [chrome([userWin()])], cg: [{ owner: "Google Chrome" }] }, { displays });
    holder();
    const { t } = await call("new_tab", { url: "https://a.test/", loft: true });
    assert.match(t, /^error: no_browser: the loft is down \(its display is gone\); ask for a size and perch makes one: new_tab \{url, loft:"1280x800"\}$/);
    assert.deepEqual(made(), []);
  }
});

test("a loft whose display the warm lane can't see needn't be read by a new process, once the lane takes its events: the window opens there", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [SIZED] });
  staleLane();
  const { r, o } = await call("new_tab", { url: "https://job.test/", loft: "1280x800" });
  assert.equal(r.isError, undefined, JSON.stringify(o));
  assert.equal(o.loft, "loft-1");
  assert.equal(made().length, 1);
  assert.equal(runs().filter((x) => x.startsWith("down")).length, 0);
  staleLane();
  assert.equal((await call("close_tab", { tabId: o.tabId })).o.ok, true);
  await loftShutdown();
  assert.equal(world.tabsOf("Google Chrome", 0).some((t) => t.page?.url === "https://job.test/"), false);
});

test("a loft no process can see is taken down again, and a caller who gave a size isn't told to give one", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Google Chrome" }] }, { displays: [] });
  const { t } = await call("new_tab", { url: "https://job.test/", loft: "1280x800" });
  assert.match(t, /^error: no_browser: perch made a loft but can't see its display; nothing was opened; use a room/);
  assert.doesNotMatch(t, /ask for a size/);
  assert.deepEqual(made(), []);
  assert.ok(runs().some((x) => x === "down loft-1"), runs().join());
});

test("a loft stays up while a new process finds a window on it, though the warm lane hadn't heard of its display", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()], { boundsStuck: false })], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [SIZED] });
  await call("new_tab", { url: "https://a.test/", loft: "1280x800" });
  // The user's own window sits on that loft too when perch's goes.
  Object.assign(world.winSpec("Google Chrome", 1), { x: -1280, y: 0, w: 1280, h: 800 });
  staleLane();
  await loftIdleClose();
  assert.deepEqual(runs().filter((x) => x.startsWith("down")), []);
});

test("R1 Chrome: a new window made with the loft's live bounds, its tab at the url, nothing activated", async () => {
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] });
  // holder.json's bounds are frozen at `loft up`; the display's own are read live.
  holder({ x: 10, y: 10, w: 100, h: 100 });
  const { r, o } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.equal(r.isError, undefined, JSON.stringify(o));
  assert.deepEqual(made().map(([, , via, p]) => [via, p]), [["window", { bounds: { x: 4000, y: 0, width: 1440, height: 900 } }]]);
  assert.equal(world.counts["win.bounds="], undefined, "placed in the make, never moved after");
  const w = world.winSpec("Google Chrome", 0);
  assert.deepEqual([w.x, w.y, w.w, w.h], [4000, 0, 1440, 900]);
  assert.equal(world.tabsOf("Google Chrome", 0)[w.active].page.url, "https://job.test/");
  assert.deepEqual(o, { app: "Google Chrome", tabId: "chrome:w901", note: "close_tab when you're done; unused for 60 minutes, perch closes it" });
  assert.deepEqual(activations(), []);
  assert.equal(world.counts["win.index="], undefined, "no window raised");
  assert.deepEqual(world.tabsOf("Google Chrome", 1).map((t) => t.spec.id), ["u"], "the user's window is untouched");
});

test("R1 a browser that ignores bounds in the make has its window moved onto the loft at once", async () => {
  install({ browsers: [chrome([userWin()], { makeBounds: false })], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] });
  holder();
  const { r, o } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.equal(r.isError, undefined, JSON.stringify(o));
  assert.deepEqual(world.log.filter(([k]) => k === "bounds").map(([, , id, b]) => [id, b]), [[901, { x: 4000, y: 0, width: 1440, height: 900 }]]);
});

test("R1 a window that won't sit on the loft is closed again, and the call fails", async () => {
  install({ browsers: [chrome([userWin()], { makeBounds: false, boundsStuck: true })], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] });
  holder();
  const { t } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.match(t, /^error: no_browser: Google Chrome would not place its window on the loft; nothing was left open/);
  assert.deepEqual(world.log.filter(([k]) => k === "closeWindow").map(([, , id]) => id), [901]);
  assert.equal(loft.wins.size, 0);
});

test("R1 Safari: a document window moved onto the loft, and no focus grant needed", async () => {
  focus.granted = false;
  install({ browsers: [safari([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Safari" }] });
  holder();
  const { r, o } = await call("new_tab", { app: "Safari", url: "https://job.test/", loft: true });
  assert.equal(r.isError, undefined, JSON.stringify(o));
  assert.deepEqual(made().map(([, , via, p]) => [via, p]), [["document", { url: "https://job.test/" }]]);
  const w = world.winSpec("Safari", 0);
  assert.deepEqual([w.x, w.y, w.w, w.h], [4000, 0, 1440, 900]);
  assert.match(o.tabId, /^safari:901\.0\./);
  assert.deepEqual(activations(), []);
});

test("R1 Safari: never its window make, which leaves a window with no tab; one document window, sized to the loft", async () => {
  install({ browsers: [safari([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Safari" }] });
  holder();
  const { r, o } = await call("new_tab", { app: "Safari", url: "https://job.test/", loft: true });
  assert.equal(r.isError, undefined, JSON.stringify(o));
  assert.deepEqual(made().map(([, , via]) => via), ["document"]);
  assert.equal(world.winCount("Safari"), 2);
  const w = world.winSpec("Safari", 0);
  assert.deepEqual([w.x, w.y, w.w, w.h, w.tabs.length], [4000, 0, 1440, 900, 1]);
});

test("R1 a window whose center is on the loft but hangs onto the user's display is moved fully onto it", async () => {
  install({ browsers: [safari([userWin()], { docAt: { x: 3800, y: 38, width: 574, height: 1074 } })], cg: [{ owner: "Terminal" }, { owner: "Safari" }] });
  holder();
  const { r, o } = await call("new_tab", { app: "Safari", url: "https://job.test/", loft: true });
  assert.equal(r.isError, undefined, JSON.stringify(o));
  const w = world.winSpec("Safari", 0);
  assert.deepEqual([w.x, w.y, w.w, w.h], [4000, 0, 1440, 900]);
});

// A loft always gives back focus, even after a grant for another call.
for (const failure of [false, true]) test("loft returns focus after " + (failure ? "failed placement" : "a prior focus grant"), async () => {
  focus.granted = !failure;
  install({ browsers: [chrome([userWin()], { raiseOnMake: true, makeBounds: !failure, boundsStuck: failure })],
    cg: [{ owner: "Terminal", pid: 200 }, { owner: "Google Chrome", pid: 300 }] });
  holder();
  const { r } = await call("new_tab", { loft: true });
  assert.equal(!!r.isError, failure);
  assert.deepEqual(world.log.filter(([k]) => k === "activatePid"), [["activatePid", 200]]);
});

test("an interrupted focus check preserves the new loft handle", async () => {
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal", pid: 200 }, { owner: "Google Chrome", pid: 300 }] });
  world.state.onDelay = () => { throw new Error("interrupted focus poll"); };
  holder();
  const { o } = await call("new_tab", { loft: true });
  assert.ok(o.tabId);
  assert.match(o.warning, /could not verify focus/);
  assert.equal(made().length, 1);
  assert.equal(loft.wins.size, 1);
});

test("a failed loft placement reports when the browser also kept focus", async () => {
  install({ browsers: [chrome([userWin()], { raiseOnMake: true, makeBounds: false, boundsStuck: true })],
    cg: [{ owner: "Terminal", pid: 200 }, { owner: "Google Chrome", pid: 300 }] });
  world.state.onActivatePid = () => false;
  holder();
  const { t } = await call("new_tab", { loft: true });
  assert.match(t, /^error: no_browser: .*would not place.*brought the browser to the front/);
  assert.doesNotMatch(t, /gave the front back/);
  assert.equal(made().length, 1);
});

test("a third app taking focus is not a verified return and is never overridden", async () => {
  focus.granted = false;
  install({ browsers: [chrome([userWin()], { raiseOnMake: true })],
    cg: [{ owner: "Terminal", pid: 200 }, { owner: "Google Chrome", pid: 300 }, { owner: "Mail", pid: 400 }] });
  world.state.onActivatePid = () => { world.state.frontPid = 400; return false; };
  holder();
  const { o } = await call("new_tab", { loft: true });
  assert.match(o.warning, /another app/);
  assert.equal(world.state.frontPid, 400);
  assert.deepEqual(world.log.filter(([k]) => k === "activatePid"), [["activatePid", 200]]);
});

test("F1 without the focus grant and with the user at the Mac, the loft window still opens in their Chromium browser, with their sign-ins; a raise is given back at once and said", async () => {
  // Live (Canary, 2026-12-11): every outside way to make a Chromium tab or window
  // raised it, and Safari's windows showed on the user's display with none of their
  // sign-ins. The user chose a raise, given back, over a refusal or Safari.
  focus.granted = false;
  install({ browsers: [chrome([userWin()], { raiseOnMake: true }), safari([userWin("s")])], cg: [{ owner: "Terminal", pid: 200 }, { owner: "Google Chrome", pid: 300 }, { owner: "Safari", pid: 400 }] });
  world.state.idleSecs = 5;
  holder();
  const { r, o } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.equal(r.isError, undefined, JSON.stringify(o));
  assert.equal(o.app, "Google Chrome");
  assert.match(o.warning, /^creating the window brought the browser to the front for a moment; perch gave the front back to the app the user was in$/);
  assert.deepEqual(made().map(([, app, via]) => [app, via]), [["Google Chrome", "window"]]);
  assert.deepEqual(activations(), []);
  assert.deepEqual(world.log.filter(([k]) => k === "activatePid"), [["activatePid", 200]]);
});

test("A1 without the grant, while the user is away, the loft window opens in their Chromium browser and the app they left gets the front back", async () => {
  focus.granted = false;
  install({ browsers: [chrome([userWin()], { raiseOnMake: true }), safari([userWin("s")])], cg: [{ owner: "Terminal", pid: 200 }, { owner: "Google Chrome", pid: 300 }, { owner: "Safari", pid: 400 }] });
  world.state.idleSecs = 301;
  holder();
  const { r, o } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.equal(r.isError, undefined, JSON.stringify(o));
  assert.equal(o.app, "Google Chrome");
  assert.equal(o.note, "close_tab when you're done; unused for 60 minutes, perch closes it", "no fallback said, only how to close it");
  assert.equal(o.warning, undefined, "a raise nobody saw, undone, is not reported");
  assert.deepEqual(made().map(([, app, via]) => [app, via]), [["Google Chrome", "window"]]);
  assert.deepEqual(activations(), []);
  assert.deepEqual(world.log.filter(([k]) => k === "activatePid"), [["activatePid", 200]]);
});

test("A1 a raise the window list can't show is still given back: the browser's only on-screen window is the loft's", async () => {
  focus.granted = false;
  install({ browsers: [chrome([userWin()], { raiseUnseen: true }), safari([userWin("s")])], cg: [{ owner: "Terminal", pid: 200 }, { owner: "Google Chrome", pid: 300 }] });
  world.state.idleSecs = 600;
  holder();
  const { o } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.equal(o.app, "Google Chrome", JSON.stringify(o));
  assert.equal(o.warning, undefined);
  assert.deepEqual(world.log.filter(([k]) => k === "activatePid"), [["activatePid", 200]]);
  assert.equal(world.state.frontPid, 200, "the app the user left is in front again");
});

test("A1 a locked screen counts as away; nothing raised means nothing is given back", async () => {
  focus.granted = false;
  install({ browsers: [chrome([userWin()]), safari([userWin("s")])], cg: [{ owner: "Terminal", pid: 200 }, { owner: "Google Chrome", pid: 300 }] });
  world.state.locked = true;
  holder();
  const { o } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.equal(o.app, "Google Chrome", JSON.stringify(o));
  assert.deepEqual(world.log.filter(([k]) => k === "activatePid"), []);
});

test("A1 the new loft window topping the window list is no raise: nothing is given back or warned", async () => {
  focus.granted = false;
  install({ browsers: [chrome([userWin()], { newOnTop: true }), safari([userWin("s")])], cg: [{ owner: "Terminal", pid: 200 }, { owner: "Google Chrome", pid: 300 }] });
  world.state.idleSecs = 600;
  holder();
  const { o } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.equal(o.app, "Google Chrome", JSON.stringify(o));
  assert.equal(o.warning, undefined);
  assert.deepEqual(world.log.filter(([k]) => k === "activatePid"), []);
});

test("A2 a user idle under five minutes is present: a raise given back is said; away, it is not", async () => {
  for (const [idle, said] of [[299, true], [301, false]]) {
    focus.granted = false;
    install({ browsers: [chrome([userWin()], { raiseOnMake: true }), safari([userWin("s")])], cg: [{ owner: "Terminal", pid: 200 }, { owner: "Google Chrome", pid: 300 }, { owner: "Safari", pid: 400 }] });
    world.state.idleSecs = idle;
    holder();
    const { o } = await call("new_tab", { url: "https://job.test/", loft: true });
    assert.equal(o.app, "Google Chrome", JSON.stringify(o));
    if (said) assert.match(o.warning, /^creating the window brought the browser to the front for a moment; perch gave the front back to the app the user was in$/);
    else assert.equal(o.warning, undefined);
    assert.deepEqual(world.log.filter(([k]) => k === "activatePid"), [["activatePid", 200]], String(idle));
  }
});

test("A2 a user watching a video is present however long the input was quiet; an agent's caffeinate is not them", async () => {
  focus.granted = false;
  install({ browsers: [chrome([userWin()]), safari([userWin("s")])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }, { owner: "Safari" }] });
  install({ browsers: [chrome([userWin()], { raiseOnMake: true }), safari([userWin("s")])], cg: [{ owner: "Terminal", pid: 200 }, { owner: "Google Chrome", pid: 300 }, { owner: "Safari", pid: 400 }] });
  world.state.idleSecs = 3600;
  world.state.holds = [{ "Process Name": "caffeinate", AssertType: "PreventUserIdleDisplaySleep" }, { "Process Name": "Arc Helper", AssertType: "PreventUserIdleDisplaySleep" }];
  holder();
  let { o } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.equal(o.app, "Google Chrome", JSON.stringify(o));
  assert.match(o.warning ?? "", /gave the front back/, "present: said");
  world.state.holds = [{ "Process Name": "caffeinate", AssertType: "PreventUserIdleDisplaySleep" }, { "Process Name": "Claude", AssertType: "NoIdleSleepAssertion" }];
  ({ o } = await call("new_tab", { url: "https://job2.test/", loft: true }));
  assert.equal(o.app, "Google Chrome", JSON.stringify(o));
  assert.equal(o.warning, undefined, "away: not said");
});

for (const mode of ["idsFail", "concurrentWindow", "makeThrows"]) test("loft refuses uncertain window ownership: " + mode, async () => {
  const other = { ...userWin("other"), id: 2 };
  install({ browsers: [chrome([userWin()], mode === "idsFail" ? { idsFail: true } :
    { concurrentWindow: other, makeThrows: mode === "makeThrows" })], cg: [{ owner: "Google Chrome" }] });
  holder();
  const { t } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.match(t, mode === "idsFail" ? /^error: no_browser:/ : /^error: window_ambiguous:/);
  if (mode === "idsFail") assert.equal(made().length, 0);
  else assert.equal(other.tabs[0].url, "https://other.test/");
  assert.equal(world.log.some(([k]) => k === "closeWindow"), false);
  assert.equal(loft.wins.size, 0);
});

test("loft leaves a newly chosen window of the same browser in front", async () => {
  install({ browsers: [chrome([userWin(), { ...userWin("other"), id: 2 }], { switchOnMake: true })], cg: [{ owner: "Google Chrome" }] });
  holder();
  const { o } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.ok(o.tabId);
  assert.equal(world.winSpec("Google Chrome", 0).id, 2);
  assert.equal(world.counts["win.index="], undefined);
});

for (const moved of [false, true]) test("loft keeps the user's latest window in front when it moved ahead just before the make" + (moved ? "" : " (control)"), async () => {
  install({ browsers: [chrome([userWin(), { ...userWin("other"), id: 2 }])], cg: [{ owner: "Google Chrome" }] });
  if (moved) world.state.beforeMake = (wins) => { wins.unshift(wins.splice(1, 1)[0]); };
  holder();
  const { r, o } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.equal(r.isError, undefined, JSON.stringify(o));
  assert.ok(o.tabId);
  assert.equal(made().length, 1);
  assert.equal(world.winSpec("Google Chrome", 0).id, moved ? 2 : 1);
});

test("a parked loft window is never the return target", async () => {
  install({ browsers: [chrome([userWin(), { ...userWin("parked"), id: 3 }, { ...userWin("other"), id: 2 }])],
    cg: [{ owner: "Google Chrome" }] });
  loft.ever = true;
  loft.wins.set("Google Chrome", new Set(["3"]));
  world.state.beforeMake = wins => wins.push(wins.shift());
  holder();
  const { o } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.ok(o.tabId);
  assert.equal(world.winSpec("Google Chrome", 0).id, 2);
  assert.equal(made().length, 1);
});

test("an ambiguous reorder of several user windows raises none of them", async () => {
  const wins = [1, 2, 3].map(id => ({ ...userWin(String(id)), id }));
  install({ browsers: [chrome(wins)], cg: [{ owner: "Google Chrome" }] });
  world.state.beforeMake = windows => windows.reverse();
  holder();
  const { o } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.ok(o.tabId);
  assert.match(o.warning, /could not verify/);
  assert.equal(world.counts["win.index="], undefined);
});

test("loft raises no other window when the original one closed just before the make", async () => {
  install({ browsers: [chrome([userWin(), { ...userWin("other"), id: 2 }])], cg: [{ owner: "Google Chrome" }] });
  world.state.beforeMake = (wins) => { wins.splice(0, 1); };
  holder();
  const { o } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.ok(o.tabId, JSON.stringify(o));
  assert.equal(made().length, 1);
  assert.equal(world.counts["win.index="], undefined, "no window raised");
  assert.notEqual(world.winSpec("Google Chrome", 0).id, 2);
  assert.match(o.warning, /could not verify/);
});

test("loft reports when the browser ignores restoring the original window", async () => {
  install({ browsers: [chrome([userWin()], { indexStuck: true })], cg: [{ owner: "Google Chrome" }] });
  holder();
  const { o } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.match(o.warning ?? "", /could not restore/);
});

test("R1 the browser in front gets the user's window back in front of the loft window", async () => {
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Google Chrome" }, { owner: "Terminal" }] });
  holder();
  const { r } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.equal(r.isError, undefined);
  assert.equal(world.winSpec("Google Chrome", 0).id, 1, "the user's window is the app's front window again");
  assert.deepEqual(activations(), []);
});

test("R1 a raise perch couldn't prevent is reported", async () => {
  install({ browsers: [chrome([userWin()], { raiseOnMake: true })], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] });
  holder();
  const { o } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.equal(o.warning, "creating the window brought the browser to the front");
});

test("R1 loft:true takes no from, label or room", async () => {
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Google Chrome" }] });
  holder();
  for (const extra of [{ from: "chrome:u" }, { label: "x" }, { app: "room:main" }]) {
    const { t } = await call("new_tab", { url: "https://a.test/", loft: true, ...extra });
    assert.match(t, /^error: bad_args: new_tab loft:true opens a browser window; it takes no from, label or room/, JSON.stringify(extra));
  }
  assert.deepEqual(world.aeLog, []);
});

// The loft window is the browser's front window and sits highest in CG's order,
// but the user can't see it: "the topmost window" is theirs.
for (const [label, make, app] of [["Chrome", chrome, "Google Chrome"], ["Safari", safari, "Safari"]]) {
  test(`R2 untargeted calls skip perch's loft window (${label})`, async () => {
    install({ browsers: [make([userWin()])], cg: [{ owner: "Terminal" }, { owner: app, wid: 1 }] });
    holder();
    const { r, o } = await call("new_tab", { app, url: "https://job.test/", loft: true });
    assert.equal(r.isError, undefined, JSON.stringify(o));
    assert.equal(world.winSpec(app, 0).id, 901, "the loft window is the browser's front window");
    // CG lists it above the user's app, which is in front.
    world.cg.unshift({ owner: app, wid: 9, ...RECT });
    world.state.displays = [];
    const e = await call("eval_js", { script: "return location.href" });
    assert.equal(e.t, "https://u.test/");
    const w = await call("wait", { expression: "location.href === 'https://u.test/'", timeout: 200 });
    assert.equal(w.r.isError, undefined, w.t);
    const n = await call("new_tab", { url: "https://other.test/" });
    assert.equal(n.r.isError, undefined, n.t);
    const at = (id) => [0, 1].find((i) => world.winSpec(app, i).id === id);
    assert.equal(world.tabsOf(app, at(901)).length, 1, "nothing added to the loft window");
    assert.deepEqual(world.tabsOf(app, at(1)).map((t) => t.page.url), ["https://u.test/", "https://other.test/"]);
    // Targeted, the loft tab is reachable as any other.
    const j = await call("eval_js", { script: "return location.href", target: { tabId: o.tabId } });
    assert.equal(j.t, "https://job.test/");
  });
}

test("R2 a browser whose only window is perch's loft window has no default tab", async () => {
  install({ browsers: [chrome([])], cg: [{ owner: "Google Chrome", wid: 9, ...RECT }] });
  holder();
  const { r } = await call("new_tab", { app: "Google Chrome", url: "https://job.test/", loft: true });
  assert.equal(r.isError, undefined);
  const e = await call("eval_js", { script: "return location.href" });
  assert.match(e.t, /^error: no_browser: /);
});

// Closing a loft window now parks it for the next loft tab (the desk): exiting closes it.
test("R3 close_tab on the last tab of perch's loft window parks that window, blank, and exiting closes it", async () => {
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] });
  holder();
  const { o } = await call("new_tab", { url: "https://job.test/", loft: true });
  const c = await call("close_tab", { tabId: o.tabId });
  assert.deepEqual(c.o, { ok: true, closed: o.tabId, window: true });
  assert.deepEqual(world.log.filter(([k]) => k === "closeWindow"), []);
  assert.equal(world.tabsOf("Google Chrome", 0)[0].page.url, "about:blank");
  assert.match((await call("eval_js", { script: "return 1", target: { tabId: o.tabId } })).t, /^error: stale_tab: /);
  // Exiting hands it to the desk for the next perch; past its time it closes.
  await loftShutdown();
  assert.deepEqual(world.log.filter(([k]) => k === "closeWindow"), []);
  assert.equal(loft.wins.size, 0, "perch forgets the window");
  await deskReap(Infinity);
  assert.deepEqual(world.log.filter(([k]) => k === "closeWindow").map(([, , id]) => id), [901]);
  // The user's last tab is still refused.
  const u = await call("close_tab", { tabId: "chrome:u" });
  assert.deepEqual(u.o, { ok: false, error: "last tab in its window; closing it would close the window" });
});

test("R3 Safari: close_tab closes perch's loft window with its last tab", async () => {
  install({ browsers: [safari([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Safari" }] });
  holder();
  const { o } = await call("new_tab", { app: "Safari", url: "https://job.test/", loft: true });
  const c = await call("close_tab", { tabId: o.tabId });
  assert.equal(c.o.window, true, c.t);
  assert.deepEqual(world.log.filter(([k]) => k === "closeWindow").map(([, , id]) => id), [901]);
});

test("T1 trusted input lands on perch's Safari loft window though NSScreen omits the loft, taking no focus", async () => {
  focus.granted = false;
  install({ browsers: [safari([userWin()])], cg: [{ owner: "Terminal", pid: 1, wid: 10 }, { owner: "Safari", pid: 7, wid: 5 }] });
  world.state.screens = [{ x: 0, y: 0, w: 1920, h: 1080 }];
  holder();
  const { o } = await call("new_tab", { app: "Safari", url: "https://job.test/", loft: true });
  const dom = page("", { url: "https://job.test/" });
  for (const [k, v] of Object.entries({ innerWidth: 1440, innerHeight: 820 })) Object.defineProperty(dom, k, { value: v, configurable: true });
  world.winSpec("Safari", 0).tabs[0].dom = dom;
  // The loft moved after the window was placed (another loft made beside it),
  // taking the window along: its live bounds count, not the ones at the make.
  world.state.displays = [{ ...LOFT_DISPLAY, x: 6000 }];
  world.winSpec("Safari", 0).x = 6000;
  world.cg.push({ owner: "Safari", pid: 7, wid: 901, x: 6000, y: 0, w: 1440, h: 900, ax: { web: [{ x: 6000, y: 80, w: 1440, h: 820 }] } });
  world.reset();
  const { r, t } = await call("click", { target: { tabId: o.tabId }, trusted: true, x: 6300, y: 300 });
  assert.equal(r.isError, undefined, t);
  assert.ok(world.posted.some((e) => e.kind === "mouse" && e.type === 1 && e.pid === 7 && e.fields[51] === 901), t);
  assert.ok(world.posted.every((e) => e.via === "skylight"), "no HID route, so no cursor move");
  assert.deepEqual(activations(), []);
  // A window outside every screen and off perch's lofts is still refused.
  world.cg.find((e) => e.wid === 901).x = -9000;
  world.winSpec("Safari", 0).x = -9000;
  const sent = world.posted.length;
  const off = await call("click", { target: { tabId: o.tabId }, trusted: true, x: -8700, y: 300 });
  assert.match(off.t, /^error: window_offscreen: .*outside every screen/);
  assert.equal(world.posted.length, sent);
});

test("R3 a loft window with more tabs loses only the tab", async () => {
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] });
  holder();
  const { o } = await call("new_tab", { url: "https://job.test/", loft: true });
  world.openTab("Google Chrome", 0, "https://pop.test/");
  const c = await call("close_tab", { tabId: o.tabId });
  assert.deepEqual(c.o, { ok: true, closed: o.tabId });
  assert.deepEqual(world.log.filter(([k]) => k === "closeWindow"), []);
  assert.equal(loft.wins.size, 1);
});

test("R4 errors that need the user's window name the loft beside rooms, live or not", async () => {
  const hint = "or new_tab {url, loft:true}";
  assert.ok(roomHint("tab_not_visible: hidden", {}).includes(hint));
  assert.ok(roomHint("window_offscreen: minimized", {}).includes(hint));
  assert.equal(roomHint("stale_tab: gone", {}), "stale_tab: gone");
  // Nothing on the loft has the keyboard.
  assert.ok(!roomHint("tab_not_visible: a background trusted press needs the keyboard in the target's page", {}).includes("loft"));
  assert.equal(roomHint("tab_not_visible: x", { target: { tabId: "room:main:T1" } }), "tab_not_visible: x");
  focus.granted = false;
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Google Chrome" }] });
  const a = await call("activate_tab", { target: { tabId: "chrome:u" } });
  assert.match(a.t, /^error: needs_focus: .*new_tab \{url, loft:true\}/);
  const n = await call("new_tab", { url: "https://a.test/" });
  assert.match(n.t, /^error: needs_focus: .*new_tab \{url, loft:true\}/);
  assert.match(INSTRUCTIONS, /tab_not_visible \([^)]*loft:true/);
});

// Named lofts (loft up WxH --id <name>): loft:"<name>" reads $LOFT_HOME/lofts/<name>.json
// and sizes the window to that loft.
const WIDE = { x: -1280, y: 0, w: 1280, h: 800 };
const WIDE_DISPLAY = { id: 79, ...WIDE, vendor: 0x6c66, product: 0x7466 };
function named(id, h = {}) {
  mkdirSync(join(home, "lofts"), { recursive: true });
  writeFileSync(join(home, "lofts", `${id}.json`), JSON.stringify({ pid: process.pid, cmd: "holder.js", displayId: 79, ...WIDE, serial: 2, started: "2026-11-10T10:00:00Z", ...h }));
}

test("M1 loft:\"<id>\" opens a window the size of that loft", async () => {
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, WIDE_DISPLAY] });
  holder();
  named("wide");
  const { r, o } = await call("new_tab", { url: "https://job.test/", loft: "wide" });
  assert.equal(r.isError, undefined, JSON.stringify(o));
  assert.deepEqual(made().map(([, , , p]) => p), [{ bounds: { x: -1280, y: 0, width: 1280, height: 800 } }]);
  assert.deepEqual(o, { app: "Google Chrome", tabId: "chrome:w901", note: "close_tab when you're done; unused for 60 minutes, perch closes it" });
});

test("M1 a named loft that is down says how to make it, before any Apple Event", async () => {
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY] });
  holder();
  focus.granted = false;
  const { t } = await call("new_tab", { url: "https://a.test/", loft: "wide" });
  assert.equal(t, "error: no_browser: loft wide is down; make it with loft up WIDTHxHEIGHT --id wide (github.com/sryo/loft), then retry");
  assert.deepEqual(world.aeLog, []);
});

test("M1 a bad loft id is bad_args", async () => {
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Google Chrome" }] });
  for (const loftArg of ["../x", "A", "", 3]) {
    const { t } = await call("new_tab", { url: "https://a.test/", loft: loftArg });
    assert.match(t, /^error: bad_args: new_tab loft takes true, a loft id or WxH/, JSON.stringify(loftArg));
  }
  assert.deepEqual(world.aeLog, []);
});

test("M2 untargeted calls skip perch's windows on every loft", async () => {
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome", wid: 1 }] }, { displays: [LOFT_DISPLAY, WIDE_DISPLAY] });
  holder();
  named("wide");
  const a = await call("new_tab", { url: "https://one.test/", loft: true });
  const b = await call("new_tab", { url: "https://two.test/", loft: "wide" });
  assert.equal(b.r.isError, undefined, b.t);
  world.cg.unshift({ owner: "Google Chrome", wid: 8, ...RECT }, { owner: "Google Chrome", wid: 9, ...WIDE });
  const e = await call("eval_js", { script: "return location.href" });
  assert.equal(e.t, "https://u.test/");
  for (const o of [a.o, b.o]) assert.equal((await call("close_tab", { tabId: o.tabId })).o.window, true);
  await loftShutdown();
  assert.equal(loft.wins.size, 0);
});

test("M3 the tool schema and instructions say when an agent makes a loft", () => {
  assert.match(INSTRUCTIONS, /Where: the user.s logins, localhost, a set size or unseen painting: new_tab \{url, loft:"1280x800"\}[^\n]*a login of its own, a phone or a locked Mac: a room. For the user: no loft. Blocked: take the next path. None left: tell the user and propose a session to find one./);
});

// new_tab {loft:"WxH"}: perch makes a loft that size itself (loft up WxH --new
// --owner <perch's pid>), reuses it for the same size, and removes it when its
// last window closes. The owner pid takes it down with perch however perch ends.
const FAKE_LOFT = join(import.meta.dirname, "fakes", "fake-loft.mjs");
const SIZED = { id: 81, x: -1280, y: 0, w: 1280, h: 800, vendor: 0x6c66, product: 0x7466 };
function sized() {
  const log = join(home, "loft.log");
  writeFileSync(log, "");
  process.env.LOFT_BIN = FAKE_LOFT;
  process.env.FAKE_LOFT_LOG = log;
  delete process.env.FAKE_LOFT;
  return () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
}

test("S1 loft:\"WxH\" makes a loft that size, owned by perch, and opens the window there", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  const { r, o } = await call("new_tab", { url: "https://job.test/", loft: "1280x800" });
  assert.equal(r.isError, undefined, JSON.stringify(o));
  // No --owner: the desk outlives this perch (see D8), so its reaper downs the loft.
  assert.deepEqual(runs(), [`up 1280x800 --new --label ${basename(process.cwd()).slice(0, 40)} --wait 60 --json`]);
  assert.deepEqual(made().map(([, , , p]) => p), [{ bounds: { x: -1280, y: 0, width: 1280, height: 800 } }]);
  assert.deepEqual(o, { app: "Google Chrome", tabId: "chrome:w901", loft: "loft-1", note: "loft-1 is this tab's alone: close_tab when you're done and it goes; unused for 60 minutes, perch closes it" });
});

test("S2 each loft:\"WxH\" call gets a loft of its own, so two windows of one size never share a frame; each goes with its window", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  const a = await call("new_tab", { url: "https://one.test/", loft: "1280x800" });
  const b = await call("new_tab", { url: "https://two.test/", loft: "1280x800" });
  assert.equal(b.r.isError, undefined, b.t);
  assert.deepEqual([a.o.loft, b.o.loft], ["loft-1", "loft-2"]);
  assert.equal(runs().length, 2, "a loft each");
  // Parked (the desk), each keeps its loft until exit.
  await call("close_tab", { tabId: a.o.tabId });
  await call("close_tab", { tabId: b.o.tabId });
  assert.deepEqual(runs().slice(2), []);
  await loftShutdown();
  await deskReap(Infinity);
  assert.deepEqual(runs().slice(2).sort(), ["down loft-1", "down loft-2"]);
});

// A filled form the user must submit: the agent hands its tab over, and perch neither
// closes the window when idle nor when it exits; the window moves onto the user's
// display (a bounds change, nothing raised) and its loft goes.
test("S7 notify {tabId} hands a loft window to the user: moved onto their display, never closed, its loft let go", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  world.state.screens = [{ x: 0, y: 0, w: 1710, h: 1107 }];
  const { o } = await call("new_tab", { url: "https://job.test/", loft: "1280x800" });
  const post = deps.post;
  deps.post = async () => {};
  let given;
  try { ({ o: given } = await call("notify", { message: "Ready: review and submit", tabId: o.tabId })); } finally { deps.post = post; }
  assert.deepEqual(given, { ok: true, handed: o.tabId, moved: true });
  assert.deepEqual(world.log.filter(([k]) => k === "bounds").at(-1), ["bounds", "Google Chrome", 901, { x: 60, y: 60, width: 1280, height: 800 }]);
  assert.deepEqual(runs().slice(1), ["down loft-1"]);
  assert.equal(loft.wins.size, 0, "perch forgets the window");
  await loftShutdown();
  assert.deepEqual(closedWins(), [], "exiting closes nothing of the user's");
  assert.deepEqual(activations(), []);
});

test("S9 with a handoff loft up, notify {tabId} leaves the window waiting there for that loft's holder, never on the user's display", async () => {
  const runs = sized();
  const HOLD = { id: 83, x: 8000, y: 0, w: 1600, h: 1000, vendor: 0x6c66, product: 0x7466 };
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED, HOLD] });
  world.state.screens = [{ x: 0, y: 0, w: 1710, h: 1107 }];
  named("handoff", { displayId: 83, x: 8000, y: 0, w: 1600, h: 1000 });
  const { o } = await call("new_tab", { url: "https://job.test/", loft: "1280x800" });
  const post = deps.post;
  deps.post = async () => {};
  let given;
  try { ({ o: given } = await call("notify", { message: "Ready: review and submit", tabId: o.tabId })); } finally { deps.post = post; }
  assert.deepEqual(given, { ok: true, handed: o.tabId, held: "handoff" });
  assert.deepEqual(world.log.filter(([k]) => k === "bounds").at(-1), ["bounds", "Google Chrome", 901, { x: 8060, y: 60, width: 1280, height: 800 }]);
  assert.deepEqual(runs().slice(1), ["down loft-1"]);
  assert.equal(loft.wins.size, 0, "perch forgets the window");
  await loftShutdown();
  assert.deepEqual(closedWins(), [], "exiting closes nothing waiting there");
  assert.deepEqual(activations(), []);
});

test("S5 calls for one size at once each get their own loft, and every one goes with its window", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  const tabs = await Promise.all([1, 2, 3].map((n) => call("new_tab", { url: `https://job${n}.test/`, loft: "1280x800" })));
  assert.deepEqual(tabs.map((x) => x.o.loft).sort(), ["loft-1", "loft-2", "loft-3"], tabs.map((x) => x.t).join(" "));
  for (const x of tabs) await call("close_tab", { tabId: x.o.tabId });
  await loftShutdown();
  await deskReap(Infinity);
  assert.deepEqual(runs().filter((l) => l.startsWith("down ")).sort(), ["down loft-1", "down loft-2", "down loft-3"]);
  assert.equal(loft.owned.size + loft.winLoft.size, 0);
});

test("S6 a loft perch's map lost still goes with its window: the desk names it", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  const { o } = await call("new_tab", { url: "https://job.test/", loft: "1280x800" });
  loft.owned.clear();
  await call("close_tab", { tabId: o.tabId });
  await loftShutdown();
  await deskReap(Infinity);
  assert.deepEqual(runs().slice(1), ["down loft-1"]);
});

test("S3 without loft installed, or when loft fails, the error says so and nothing is made", async () => {
  sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY] });
  process.env.LOFT_BIN = join(home, "no-such-loft");
  let { t } = await call("new_tab", { url: "https://a.test/", loft: "1280x800" });
  assert.equal(t, "error: no_browser: loft:\"1280x800\" makes a loft, which needs loft installed (github.com/sryo/loft)");
  process.env.LOFT_BIN = FAKE_LOFT;
  process.env.FAKE_LOFT = "fail";
  ({ t } = await call("new_tab", { url: "https://a.test/", loft: "1280x800" }));
  assert.equal(t, "error: no_browser: loft up 1280x800 failed: could not add the display: CGVirtualDisplay returned no display");
  process.env.FAKE_LOFT = "bad_size";
  ({ t } = await call("new_tab", { url: "https://a.test/", loft: "9999x9999" }));
  assert.equal(t, "error: bad_args: size must be WIDTHxHEIGHT, from 240x240 to 5120x2880 (got 9999x9999)");
  assert.deepEqual(made(), []);
  delete process.env.FAKE_LOFT;
});

test("S7 at macOS's display limit, perch waits a minute for a loft to go, then names the lofts up and how to free one", async () => {
  sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY] });
  process.env.FAKE_LOFT = "limit";
  const { t } = await call("new_tab", { url: "https://a.test/", loft: "1280x800" });
  assert.equal(t, "error: no_browser: macOS took no more displays and none went in 60s; 1 loft is up: loft-9 1280x800 (Documents, owner pid 1). close_tab a loft tab you're done with and retry, ask the user to free one (loft down loft-9), or use a room");
  assert.deepEqual(made(), []);
  delete process.env.FAKE_LOFT;
});

test("S9 a bad url is refused before any loft is made", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  const { t } = await call("new_tab", { url: "data:text/html,x", loft: "1280x800" });
  assert.match(t, /^error: bad_url: /);
  assert.deepEqual(runs(), []);
});

test("S8 a phone-sized loft is asked of loft as is", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, { ...SIZED, x: -390, w: 390, h: 844 }] });
  const { r, t } = await call("new_tab", { url: "https://job.test/", loft: "390x844" });
  assert.equal(r.isError, undefined, t);
  assert.match(runs()[0], /^up 390x844 --new /);
});

test("S4 loft ids follow rooms' pattern, so a size is never an id", async () => {
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Google Chrome" }] });
  const { t } = await call("new_tab", { url: "https://a.test/", loft: "9a" });
  assert.match(t, /^error: bad_args: new_tab loft takes true, a loft id or WxH/);
});

// A hidden app's windows don't paint, the loft's included, so a hidden Safari is no
// path: the call says so and makes nothing.
test("F4 a hidden Safari is no path for a loft window: no_browser, nothing made", async () => {
  focus.granted = false;
  install({ browsers: [chrome([userWin()]), safari([userWin("s")])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }, { owner: "Safari" }] });
  world.state.pids = { "com.apple.Safari": [4242] };
  world.state.hidden = [4242];
  holder();
  let { t } = await call("new_tab", { app: "Safari", url: "https://job.test/", loft: true });
  assert.match(t, /^error: no_browser: Safari is hidden \(Cmd-H\), so its window on the loft wouldn't paint/);
  assert.deepEqual(made(), []);
});

// A session that opened a loft window and went quiet leaves it there for good: the
// loft lives while perch does. After loftIdle.ms with no call to this server, perch
// closes the windows it made on a loft (only those still on one), and takes down a
// loft it made; the agent's old handle then says what happened and how to reopen.
const closedWins = () => world.log.filter(([k]) => k === "closeWindow").map(([, , id]) => id);
const until = async (f, ms = 1000) => { const t0 = Date.now(); while (!f() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 10)); return f(); };

test("I1 a loft window no call has used for loftIdle.ms is closed, and its handle says how to reopen it", async () => {
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] });
  holder();
  loftIdle.ms = 40;
  const { o } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.ok(await until(() => closedWins().length), "closed once idle");
  assert.deepEqual(closedWins(), [901]);
  assert.equal(loft.wins.size, 0, "perch forgets the window");
  const e = await call("eval_js", { script: "return 1", target: { tabId: o.tabId } });
  assert.match(e.t, /^error: stale_tab: perch closed this tab's loft window after it went unused; reopen it with new_tab \{url, loft\}/);
  assert.deepEqual(world.log.filter(([k, a]) => k === "closeWindow" && a !== "Google Chrome"), [], "nothing else closed");
});

test("I2 calls to a loft tab keep its window open; idle counts from the last one", async () => {
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] });
  holder();
  loftIdle.ms = 80;
  const { o } = await call("new_tab", { url: "https://job.test/", loft: true });
  for (let i = 0; i < 6; i++) { await new Promise((r) => setTimeout(r, 30)); await call("get_text", { target: { tabId: o.tabId } }); }
  assert.deepEqual(closedWins(), [], "used every 30ms");
  assert.ok(await until(() => closedWins().length), "closed once the calls stop");
});

test("I7 a loft window nobody calls is closed even while other calls keep reaching perch", async () => {
  // Subagents share one perch: one agent's calls kept every other agent's loft up.
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] });
  holder();
  loftIdle.ms = 80;
  await call("new_tab", { url: "https://job.test/", loft: true });
  const t0 = Date.now();
  while (!closedWins().length && Date.now() - t0 < 1000) { await new Promise((r) => setTimeout(r, 20)); await call("list_tabs", {}); }
  assert.deepEqual(closedWins(), [901], "closed though list_tabs ran every 20ms");
});

test("I8 the module's idle default is ten minutes; a short one is said in seconds", async () => {
  assert.equal(LOFT_IDLE_MS, 600000);
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] });
  holder();
  loftIdle.ms = 8000;
  const { o } = await call("new_tab", { url: "https://job.test/", loft: true });
  assert.equal(o.note, "close_tab when you're done; unused for 8 seconds, perch closes it");
});

test("I3 a loft perch made goes down with its idle windows", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  loftIdle.ms = 3600000;
  await call("new_tab", { url: "https://job.test/", loft: "1280x800" });
  await loftIdleClose();
  assert.deepEqual(closedWins(), [901]);
  assert.deepEqual(runs().slice(1), ["down loft-1"]);
});

test("I4 a window no longer on a loft is never closed for idle, and perch stops counting it as its own", async () => {
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] });
  holder();
  await call("new_tab", { url: "https://job.test/", loft: true });
  world.run('Application("Google Chrome").windows.byId(901).bounds = {x: 0, y: 0, width: 800, height: 600}');
  await loftIdleClose();
  assert.deepEqual(closedWins(), []);
  assert.equal(loft.wins.size, 0);
});

test("I5 PERCH_LOFT_IDLE_MS=0 never closes a loft window for idle", async () => {
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] });
  holder();
  loftIdle.ms = 0;
  await call("new_tab", { url: "https://job.test/", loft: true });
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(closedWins(), []);
});

// perch exiting (its client gone) takes down the lofts it made, as their owner;
// a window left on one would land on the user's display, so it closes them first,
// mid-call too, since nothing will answer for them after.
test("X1 on exit perch closes its loft windows the desk doesn't take, then downs their lofts, even mid-call", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  loftIdle.ms = 3600000;
  await call("new_tab", { url: "https://job.test/", loft: "1280x800" });
  world.state.jsOff = true;
  loftIdle.busy++;
  try { await loftShutdown(); } finally { loftIdle.busy--; }
  assert.deepEqual(closedWins(), [901]);
  assert.deepEqual(runs().slice(1), ["down loft-1"]);
  assert.equal(loft.wins.size + loft.owned.size, 0);
  assert.deepEqual(world.log.filter(([k, a]) => k === "closeWindow" && a !== "Google Chrome"), [], "nothing else closed");
});

test("I6 a loft perch made goes down after idle even when its window was closed some other way", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  await call("new_tab", { url: "https://job.test/", loft: "1280x800" });
  world.run('Application("Google Chrome").windows.byId(901).close()');
  await loftIdleClose();
  assert.deepEqual(runs().slice(1), ["down loft-1"]);
  assert.equal(loft.wins.size + loft.owned.size, 0);
});

// The desk: making a window raises Chromium (live, Canary) and loading a url from a
// page doesn't, so a loft window perch is done with is parked blank and the next
// new_tab {loft} of that browser and size loads its url from that window's page.
const deskTab = () => world.tabsOf("Google Chrome", 0)[0];
test("D1 the next loft tab of the same size takes the parked window: no window made, url loaded from the page, a new handle", async () => {
  sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  const a = await call("new_tab", { url: "https://one.test/", loft: "1280x800" });
  await call("close_tab", { tabId: a.o.tabId });
  world.reset();
  const b = await call("new_tab", { url: "https://two.test/", loft: "1280x800" });
  assert.equal(b.r.isError, undefined, b.t);
  assert.deepEqual(made(), []);
  assert.equal(world.counts["tab.url="], undefined, "no url set from outside the page");
  assert.equal(deskTab().page.url, "https://two.test/");
  assert.deepEqual(b.o, { app: "Google Chrome", tabId: "chrome:w901~1", loft: "loft-1", note: "loft-1 is this tab's alone: close_tab when you're done and it goes; unused for 60 minutes, perch closes it" });
  assert.deepEqual(activations(), []);
  // The first job's handle never reaches the second job's tab.
  assert.match((await call("eval_js", { script: "return location.href", target: { tabId: a.o.tabId } })).t, /^error: stale_tab: /);
  assert.equal((await call("eval_js", { script: "return location.href", target: { tabId: b.o.tabId } })).t, "https://two.test/");
  await call("close_tab", { tabId: b.o.tabId });
  const c = await call("new_tab", { url: "https://three.test/", loft: "1280x800" });
  assert.equal(c.o.tabId, "chrome:w901~2");
  assert.match((await call("eval_js", { script: "return 1", target: { tabId: b.o.tabId } })).t, /^error: stale_tab: /);
});

test("D2 another size closes the parked window, which holds a display, then makes its own", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  const a = await call("new_tab", { url: "https://one.test/", loft: "1280x800" });
  await call("close_tab", { tabId: a.o.tabId });
  const b = await call("new_tab", { url: "https://two.test/", loft: "390x844" });
  assert.equal(b.r.isError, undefined, b.t);
  assert.deepEqual(closedWins(), [901]);
  assert.equal(made().length, 2);
  assert.deepEqual(runs().filter((l) => l.startsWith("down ")), ["down loft-1"]);
});

test("D3 a tab handed to the user is never parked or reused", async () => {
  sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  world.state.screens = [{ x: 0, y: 0, w: 1710, h: 1107 }];
  const a = await call("new_tab", { url: "https://job.test/", loft: "1280x800" });
  const post = deps.post;
  deps.post = async () => {};
  try { await call("notify", { message: "Ready", tabId: a.o.tabId }); } finally { deps.post = post; }
  const c = await call("close_tab", { tabId: a.o.tabId });
  assert.deepEqual(c.o, { ok: false, error: "last tab in its window; closing it would close the window" });
  assert.equal(deskTab().page.url, "https://job.test/", "the user's page stays");
  await call("new_tab", { url: "https://two.test/", loft: "1280x800" });
  assert.equal(made().length, 2);
});

test("D4 a parked window that isn't as perch left it is closed, and a fresh one made", async () => {
  sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  const a = await call("new_tab", { url: "https://one.test/", loft: "1280x800" });
  await call("close_tab", { tabId: a.o.tabId });
  deskTab().page.url = "https://elsewhere.test/";
  const b = await call("new_tab", { url: "https://two.test/", loft: "1280x800" });
  assert.equal(b.r.isError, undefined, b.t);
  assert.deepEqual(closedWins(), [901]);
  assert.equal(made().length, 2);
  assert.equal(b.o.tabId, "chrome:w902");
});

test("D5 a page JS can't run in is closed, not parked", async () => {
  sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  const a = await call("new_tab", { url: "https://one.test/", loft: "1280x800" });
  world.state.jsOff = true;
  const c = await call("close_tab", { tabId: a.o.tabId });
  assert.deepEqual(c.o, { ok: true, closed: a.o.tabId, window: true });
  assert.deepEqual(closedWins(), [901]);
  assert.equal(loft.wins.size, 0);
});

test("D6 unused, a loft window parks; unused again, it closes", async () => {
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] });
  holder();
  loftIdle.ms = 3600000;
  const { o } = await call("new_tab", { url: "https://job.test/", loft: true });
  await loftIdleClose(["Google Chrome\u0000901"]);
  assert.deepEqual(closedWins(), []);
  assert.equal(deskTab().page.url, "about:blank");
  assert.match((await call("eval_js", { script: "return 1", target: { tabId: o.tabId } })).t, /^error: stale_tab: perch closed this tab's loft window after it went unused/);
  await loftIdleClose(["Google Chrome\u0000901"]);
  assert.deepEqual(closedWins(), [901]);
});

test("D7 at most two windows wait parked; the oldest closes past that", async () => {
  sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  const tabs = [];
  for (const n of [1, 2, 3]) tabs.push(await call("new_tab", { url: `https://job${n}.test/`, loft: "1280x800" }));
  for (const x of tabs) await call("close_tab", { tabId: x.o.tabId });
  assert.deepEqual(closedWins(), [901]);
  assert.equal(loft.parked.size, 2);
});

// A loft page's popup (window.open, a _blank link the browser puts in a new window)
// lands on the user's display; perch moves it onto the opener's loft and owns it.
function loftPopup(popTabs = [{ url: "https://job.test/job/1", id: "pop1" }]) {
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] });
  holder();
  return call("new_tab", { url: "https://job.test/", loft: true }).then(({ o }) => {
    const dom = page(`<a id=a href="/job/1" target=_blank>Apply</a>`, { url: "https://job.test/" });
    world.winSpec("Google Chrome", 0).tabs[0].dom = dom;
    dom.document.getElementById("a").addEventListener("click", () => world.openWindow("Google Chrome", { id: 950, active: 0, tabs: popTabs, x: 100, y: 100, w: 500, h: 600 }));
    world.reset();
    return o;
  });
}

test("P1 a loft page's popup window is moved onto its loft, raising nothing, and is perch's loft window", async () => {
  const o = await loftPopup();
  const c = await call("click", { target: { tabId: o.tabId }, selector: "#a" });
  assert.equal(c.r.isError, undefined, c.t);
  assert.equal(c.o.opened.tabId, "chrome:pop1");
  assert.equal(c.o.warning, undefined);
  const w = world.winSpec("Google Chrome", 0);
  assert.equal(w.id, 950);
  assert.deepEqual([w.x, w.y, w.w, w.h], [4470, 150, 500, 600]);
  assert.deepEqual(activations(), []);
  assert.equal(world.counts["win.index="], undefined, "no window raised");
  assert.deepEqual([...loft.wins.get("Google Chrome")].sort(), ["901", "950"]);
  assert.equal(loft.tabWin.get("chrome:pop1"), "Google Chrome\u0000950");
  // Closed with perch like its other loft windows.
  await loftIdleClose(undefined, true);
  assert.deepEqual(world.log.filter(([k]) => k === "closeWindow").map(([, , id]) => id).sort(), [901, 950]);
});

test("P1 a popup window holding other tabs is left where it is, with a warning", async () => {
  const o = await loftPopup([{ url: "https://x.test/", id: "x9" }, { url: "https://job.test/job/1", id: "pop1" }]);
  const c = await call("click", { target: { tabId: o.tabId }, selector: "#a" });
  assert.equal(c.o.opened.tabId, "chrome:pop1");
  assert.match(c.o.warning, /not moved onto the loft/);
  assert.equal(world.counts["win.bounds="], undefined, "nothing moved");
  assert.equal(loft.tabWin.has("chrome:pop1"), false);
  assert.deepEqual([...loft.wins.get("Google Chrome")], ["901"]);
});

test("P1 a tab opened in the loft window itself needs no move", async () => {
  const o = await loftPopup();
  const dom = world.winSpec("Google Chrome", 0).tabs[0].dom;
  const fresh = dom.document.getElementById("a").cloneNode(true);
  dom.document.getElementById("a").replaceWith(fresh);
  fresh.addEventListener("click", () => world.openTab("Google Chrome", 0, "https://job.test/job/1"));
  const c = await call("click", { target: { tabId: o.tabId }, selector: "#a" });
  assert.equal(c.o.opened.tabId, "chrome:pop1");
  assert.equal(c.o.warning, undefined);
  assert.equal(world.counts["win.bounds="], undefined);
  assert.deepEqual([...loft.wins.get("Google Chrome")], ["901"]);
});

test("P1 Safari: a loft page's popup window is moved onto its loft too", async () => {
  install({ browsers: [safari([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Safari" }] });
  holder();
  const { o } = await call("new_tab", { app: "Safari", url: "https://job.test/", loft: true });
  const dom = page(`<a id=a href="/job/1" target=_blank>Apply</a>`, { url: "https://job.test/" });
  world.winSpec("Safari", 0).tabs[0].dom = dom;
  dom.document.getElementById("a").addEventListener("click", () => world.openWindow("Safari", { id: 950, active: 0, tabs: [{ url: "https://job.test/job/1" }], x: 100, y: 100, w: 500, h: 600 }));
  const c = await call("click", { target: { tabId: o.tabId }, selector: "#a" });
  assert.match(c.o.opened?.tabId || "", /^safari:950\.0\./, c.t);
  assert.equal(c.o.warning, undefined);
  const w = world.winSpec("Safari", 0);
  assert.deepEqual([w.id, w.x, w.y], [950, 4470, 150]);
  assert.equal(loft.tabWin.get(c.o.opened.tabId), "Safari\u0000950");
  assert.deepEqual(activations(), []);
});

// Across servers (one perch per agent stage): exiting hands parked windows to the
// desk (run/loft-desk.json); the next server's loft tab adopts one.
const deskFile = () => join(rooms.home, "run", "loft-desk.json");
const desk = () => { try { return JSON.parse(readFileSync(deskFile(), "utf8")).wins; } catch { return []; } };
function nextServer() {
  for (const m of [loft.wins, loft.owned, loft.winLoft, loft.tabWin, loft.parked, loft.winInfo, loft.gens]) m.clear();
  loft.rects.length = 0;
  loft.displays.length = 0;
  loft.ever = false;
}
test("D8 the next perch adopts the window the last one parked on exit: one window made, the url loaded from its page", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  let reapers = 0;
  const reaper = deps.reaper;
  deps.reaper = () => { reapers++; };
  try {
    const a = await call("new_tab", { url: "https://one.test/", loft: "1280x800" });
    await loftShutdown();
    assert.deepEqual(closedWins(), []);
    assert.deepEqual(runs().filter((l) => l.startsWith("down ")), [], "its loft stays up for the next perch");
    assert.deepEqual(desk().map((w) => [w.id, w.pid, w.lid]), [["901", null, "loft-1"]]);
    assert.ok(reapers >= 1, "a reaper is left to close it if no perch comes");
    nextServer();
    world.reset();
    const b = await call("new_tab", { url: "https://two.test/", loft: "1280x800" });
    assert.equal(b.r.isError, undefined, b.t);
    assert.deepEqual(made(), []);
    assert.equal(world.counts["tab.url="], undefined);
    assert.equal(deskTab().page.url, "https://two.test/");
    assert.deepEqual([b.o.tabId, b.o.loft], ["chrome:w901~1", "loft-1"]);
    assert.notEqual(b.o.tabId, a.o.tabId);
    assert.deepEqual(desk().map((w) => [w.id, w.pid]), [["901", process.pid]], "claimed by this perch");
    await call("close_tab", { tabId: b.o.tabId });
    await loftShutdown();
    await deskReap(Infinity);
    assert.deepEqual(closedWins(), [901]);
    assert.deepEqual(runs().filter((l) => l.startsWith("down ")), ["down loft-1"]);
    assert.deepEqual(desk(), []);
  } finally { deps.reaper = reaper; }
});

test("D9 a desk window whose perch died is closed and its loft downed; a live perch's is left alone", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  await call("new_tab", { url: "https://one.test/", loft: "1280x800" });
  await call("new_tab", { url: "https://two.test/", loft: "1280x800" });
  const wins = desk();
  wins[0].pid = 2 ** 22 + 12345; // no such process
  writeFileSync(deskFile(), JSON.stringify({ wins }));
  assert.equal(await deskReap(), 1);
  assert.deepEqual(closedWins(), [Number(wins[0].id)]);
  assert.deepEqual(runs().filter((l) => l.startsWith("down ")), [`down ${wins[0].lid}`]);
  assert.deepEqual(desk().map((w) => w.id), [wins[1].id]);
});

test("D10 a desk window whose display is no longer a loft's is never closed", async () => {
  sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  await call("new_tab", { url: "https://one.test/", loft: "1280x800" });
  await loftShutdown();
  world.state.displays = [LOFT_DISPLAY];
  await deskReap(Infinity);
  assert.deepEqual(closedWins(), []);
  assert.deepEqual(desk(), []);
});

test("D11 the desk keeps at most four parked; an exit past that closes its own", async () => {
  sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  // Sizes no parked window has, so each server makes its own.
  for (const n of [1, 2, 3, 4, 5]) {
    await call("new_tab", { url: `https://job${n}.test/`, loft: `${1280 + n}x800` });
    await loftShutdown();
    nextServer();
  }
  await deskReap();
  assert.equal(desk().filter((w) => w.pid == null).length, 4);
  assert.equal(closedWins().length, 1);
});

test("D12 the reaper closes what is due and stops once the desk is empty", async () => {
  sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  loftIdle.ms = 1;
  await call("new_tab", { url: "https://one.test/", loft: "1280x800" });
  await loftShutdown();
  await new Promise((r) => setTimeout(r, 5));
  await deskReaperLoop();
  assert.deepEqual(closedWins(), [901]);
  assert.deepEqual(desk(), []);
});

test("D13 loft reuses ids: a desk entry downs its loft only while that id is still the loft it was made on", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  await call("new_tab", { url: "https://one.test/", loft: "1280x800" });
  await loftShutdown();
  const f = join(home, "lofts", "loft-1.json");
  const rec = JSON.parse(readFileSync(f, "utf8"));
  writeFileSync(f, JSON.stringify({ ...rec, started: "2026-12-11T20:00:00Z" }));
  await deskReap(Infinity);
  assert.deepEqual(runs().filter((l) => l.startsWith("down ")), []);
});

test("D14 another perch's parked window is skipped by untargeted calls, and never this perch's to close", async () => {
  sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome", wid: 1 }] }, { displays: [LOFT_DISPLAY, SIZED] });
  const a = await call("new_tab", { url: "https://one.test/", loft: "1280x800" });
  await loftShutdown();
  nextServer();
  world.cg.unshift({ owner: "Google Chrome", wid: 901, x: -1280, y: 0, w: 1280, h: 800 });
  const e = await call("eval_js", { script: "return location.href" });
  assert.equal(e.t, "https://u.test/");
  const c = await call("close_tab", { tabId: a.o.tabId });
  assert.deepEqual(c.o, { ok: false, error: "last tab in its window; closing it would close the window" });
  assert.deepEqual(closedWins(), []);
});

test("D15 at macOS's display limit, parked desk windows (which hold displays) close before perch waits", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  await call("new_tab", { url: "https://one.test/", loft: "1280x800" });
  await loftShutdown();
  nextServer();
  process.env.FAKE_LOFT = "limit";
  try {
    const { t } = await call("new_tab", { url: "https://two.test/", loft: "390x844" });
    assert.match(t, /^error: no_browser: macOS took no more displays/);
  } finally { delete process.env.FAKE_LOFT; }
  assert.deepEqual(closedWins(), [901]);
  assert.deepEqual(runs().filter((l) => /^up 390x844/.test(l)).map((l) => /--wait (\d+)/.exec(l)[1]), ["0", "60"]);
  assert.deepEqual(desk(), []);
});

// macOS shifts a loft display, and the windows on it, when another loft comes or goes;
// taking a loft down moves the windows still on it onto the user's screen.
const shiftLoft = (id, dx) => { const f = join(home, "lofts", `${id}.json`), r = JSON.parse(readFileSync(f, "utf8")); writeFileSync(f, JSON.stringify({ ...r, x: r.x + dx })); };
const moveWin = (id, x) => world.run(`Application("Google Chrome").windows.byId(${id}).bounds = {x: ${x}, y: 0, width: 1280, height: 800}`);

test("D16 a loft display that moved still has perch's window there closed before the loft goes down", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  await call("new_tab", { url: "https://job.test/", loft: "1280x800" });
  shiftLoft("loft-1", -2560);
  moveWin(901, -3840);
  await loftIdleClose(undefined, true);
  assert.deepEqual(closedWins(), [901]);
  assert.deepEqual(runs().slice(1), ["down loft-1"]);
});

test("D17 unused, a loft window whose display moved parks there, its loft kept", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  await call("new_tab", { url: "https://job.test/", loft: "1280x800" });
  shiftLoft("loft-1", -2560);
  moveWin(901, -3840);
  await loftIdleClose(["Google Chrome\u0000901"]);
  assert.deepEqual(closedWins(), []);
  assert.deepEqual(runs().slice(1), []);
  assert.equal(deskTab().page.url, "about:blank");
});

test("D18 a loft with a window still on it stays up, so that window never lands on the user's screen", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  await call("new_tab", { url: "https://job.test/", loft: "1280x800" });
  moveWin(1, -1280);
  await loftIdleClose(undefined, true);
  assert.deepEqual(closedWins(), [901]);
  assert.deepEqual(runs().slice(1), []);
  assert.deepEqual([...loft.owned], ["loft-1"]);
});

test("D19 perch's loft window that macOS moved onto another loft's display is still closed there", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  await call("new_tab", { url: "https://job.test/", loft: "1280x800" });
  writeFileSync(join(home, "lofts", "loft-9.json"), JSON.stringify({ pid: process.pid, cmd: "holder.js", displayId: 90, x: -9000, y: 0, w: 1280, h: 800, started: "2026-11-10T10:00:00Z" }));
  moveWin(901, -9000);
  await loftIdleClose(undefined, true);
  assert.deepEqual(closedWins(), [901]);
  assert.deepEqual(runs().slice(1), ["down loft-1"]);
});

test("D20 a loft kept up for a window on it goes down once that window leaves", async () => {
  const runs = sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [LOFT_DISPLAY, SIZED] });
  await call("new_tab", { url: "https://job.test/", loft: "1280x800" });
  moveWin(1, -1280);
  await loftIdleClose(undefined, true);
  await deskReap();
  assert.deepEqual(runs().slice(1), []);
  moveWin(1, 0);
  await deskReap();
  assert.deepEqual(runs().slice(1), ["down loft-1"]);
  assert.deepEqual(existsSync(deskFile()) ? JSON.parse(readFileSync(deskFile(), "utf8")) : null, null);
});

for (const adopted of [false, true]) test("lost loft reuse reply never opens a second window, adopted=" + adopted, async () => {
  sized();
  install({ browsers: [chrome([userWin()])], cg: [{ owner: "Terminal" }, { owner: "Google Chrome" }] }, { displays: [SIZED] });
  const args = { loft: "1280x800", url: "https://one.test/" };
  const a = await call("new_tab", args);
  await call("close_tab", { tabId: a.o.tabId });
  if (adopted) { await loftShutdown(); nextServer(); }
  world.reset();
  DAEMONS.fast = { async run(script, ...rest) {
    const result = await world.daemon.run(script, ...rest);
    if (script.includes("loftReuse(")) throw new Error("timeout: lost reply");
    return result;
  } };
  const b = await call("new_tab", { ...args, url: "https://two.test/" });
  assert.match(b.t, /^error: timeout: /);
  assert.deepEqual(made(), []);
  assert.equal(deskTab().page.url, "https://two.test/");
  if (adopted) assert.equal(desk()[0].pid, null);
});
