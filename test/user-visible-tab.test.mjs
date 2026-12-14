// A tab the user must see is never opened on, or left on, a loft. A new_tab with
// no loft (or loft:false) opens in a window of the user's that sits on one of
// their screens, or answers an error saying why; it is never routed to a loft or
// a room. activate_tab brings a window off the user's screens (a loft's zone)
// onto their main screen before raising it, or answers window_offscreen. A
// close_tab of a loft tab never touches a window of the user's.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { JXA_PRELUDE, DAEMONS, handleCall, focus, loft, loftIdle, rooms, roomsReset, createServer } from "../server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { makeWorld } from "./fakes/jxa-world.mjs";
import { makeRooms } from "./fakes/cdp-room.mjs";
import { tempDir } from "../scripts/temp-dirs.mjs";

// The loft's display sits left of and below the user's screen, as live (CG coordinates).
const RECT = { x: -1280, y: 1112, w: 1280, h: 800 };
const LOFT_DISPLAY = { id: 77, ...RECT, vendor: 0x6c66, product: 0x7466 };
const SCREEN = { x: 0, y: 0, w: 1710, h: 1112 };
const onScreen = (s) => s.x + (s.w ?? 800) / 2 >= 0 && s.x + (s.w ?? 800) / 2 < 1710 && s.y + (s.h ?? 600) / 2 >= 0 && s.y + (s.h ?? 600) / 2 < 1112;
const tab = (p) => ({ url: `https://${p}.test/`, title: p, id: p });
const userWin = (id, p, extra = {}) => ({ id, active: 0, x: 0, y: 38, w: 900, h: 900, tabs: [tab(p)], ...extra });

let world, home;
const holder = () => writeFileSync(join(home, "holder.json"), JSON.stringify({ pid: process.pid, cmd: "osascript -l JavaScript holder.js", displayId: 77, ...RECT, started: "2026-12-14T04:00:00Z" }));
function install(windows, extra = {}) {
  const browsers = [{ name: "Google Chrome Canary", kind: "chrome", windows, ...extra }];
  world = makeWorld({ browsers, cg: [{ owner: "Terminal" }, { owner: "Google Chrome Canary" }] });
  world.state.displays = [LOFT_DISPLAY];
  world.state.screens = [SCREEN];
  world.run(JXA_PRELUDE);
  DAEMONS.fast = world.daemon;
  DAEMONS.slow = world.daemon;
  world.reset();
}
const call = async (name, args) => {
  const r = await handleCall(name, args);
  const t = r.content[0].text;
  let o = t; try { o = JSON.parse(t); } catch {}
  return { r, t, o };
};
const made = () => world.log.filter(([k]) => k === "makeWindow");
const activations = () => Object.keys(world.counts).filter((k) => /^activate\(/.test(k));
function winOf(id) {
  for (let i = 0; i < world.winCount("Google Chrome Canary"); i++) { const s = world.winSpec("Google Chrome Canary", i); if (s.id === id) return s; }
  return null;
}

beforeEach((t) => {
  home = tempDir("perch-visible-", t);
  process.env.LOFT_HOME = home;
  process.env.LOFT_BIN = join(home, "no-such-loft");
  roomsReset({ home: join(home, "rooms") });
  focus.granted = true;
  createServer();
  for (const k of ["wins", "owned", "winLoft", "tabWin", "parked", "winInfo", "gens"]) loft[k].clear();
  loft.displays.length = 0;
  loftIdle.closed.clear();
  loftIdle.ms = 3600000;
});
afterEach(() => { focus.granted = true; });

// Case 1: a bare new_tab went to a loft, where the user can't see it.
test("without the grant, a bare new_tab answers needs_focus, with no loft or room made", async () => {
  focus.granted = false;
  holder();
  const R = makeRooms({ rooms: { work: {}, mail: { registeredSites: [{ origin: "https://mail.test" }] } } });
  roomsReset({ home: R.home, fetch: R.fetch, WebSocket: R.WebSocket });
  install([userWin(1, "u")]);
  for (const url of ["http://localhost:8090/", "https://mail.test/inbox", "https://job.test/"]) {
    const { r, t } = await call("new_tab", { url });
    assert.equal(r.isError, true, url);
    assert.match(t, /^error: needs_focus: new_tab would bring the browser to the front/, url);
    assert.doesNotMatch(t, /routed|opened on the loft/, url);
  }
  assert.deepEqual(made(), []);
  assert.deepEqual(world.aeLog, []);
  assert.equal(R.room("work").connects + R.room("mail").connects, 0);
});

test("under a confirming client, a bare new_tab opens in the user's window, never on the loft", async () => {
  focus.granted = false;
  holder();
  install([userWin(1, "u")]);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer().connect(a);
  const client = new Client({ name: "claude-code", version: "0" });
  await client.connect(b);
  const { r, o } = await call("new_tab", { url: "http://localhost:8090/" });
  assert.equal(r.isError, undefined, JSON.stringify(o));
  assert.equal(o.app, "Google Chrome Canary");
  assert.equal(o.routed, undefined);
  assert.equal(o.loft, undefined);
  assert.deepEqual(made(), []);
  assert.equal(world.tabsOf("Google Chrome Canary", 0).length, 2);
  await client.close();
});

test("a bad url is bad_url before anything else", async () => {
  focus.granted = false;
  install([userWin(1, "u")]);
  const { t } = await call("new_tab", { url: "javascript:alert(1)" });
  assert.match(t, /^error: bad_url: /);
});

// Case 2: the user's windows were minimized and perch's parked loft window wasn't,
// so the error said the browser's only windows were perch's own.
test("with the user's windows minimized beside a loft window, new_tab says they are minimized and opens nothing", async () => {
  holder();
  install([userWin(1, "gmail", { minimized: true }), userWin(2, "taller", { minimized: true })]);
  const { o: l } = await call("new_tab", { url: "https://a.test/", loft: true });
  assert.equal(l.loft !== undefined || l.app !== undefined, true, JSON.stringify(l));
  const before = made().length;
  const { r, t } = await call("new_tab", { url: "http://localhost:8090/", loft: false });
  assert.equal(r.isError, true);
  assert.match(t, /^error: no_browser: every Google Chrome Canary window of the user's is minimized/);
  assert.doesNotMatch(t, /only windows are perch's own/);
  assert.equal(made().length, before, "no window made");
  assert.equal(world.tabsOf("Google Chrome Canary", 0).length, 1);
  assert.equal(world.tabsOf("Google Chrome Canary", 1).length, 1);
});

// Case 3: a window another program opened landed in the loft's zone; new_tab must
// not pick it, since the user can't see it.
test("new_tab skips a user window that sits off their screens, in a loft's zone", async () => {
  holder();
  install([userWin(9, "stray", { x: -1280, y: 1142, w: 1280, h: 770 }), userWin(1, "u")]);
  const { r, o } = await call("new_tab", { url: "http://localhost:8090/", loft: false });
  assert.equal(r.isError, undefined, JSON.stringify(o));
  assert.equal(world.tabsOf("Google Chrome Canary", 0).length, 1, "nothing added to the stray window");
  assert.equal(world.tabsOf("Google Chrome Canary", 1).length, 2);
});

test("new_tab with only a window in the loft's zone says so and opens nothing", async () => {
  holder();
  install([userWin(9, "stray", { x: -1280, y: 1142, w: 1280, h: 770 })]);
  const { r, t } = await call("new_tab", { url: "http://localhost:8090/" });
  assert.equal(r.isError, true);
  assert.match(t, /^error: no_browser: .*off the user's screens/);
  assert.equal(world.tabsOf("Google Chrome Canary", 0).length, 1);
});

test("activate_tab brings a window in the loft's zone onto the user's screen before raising it", async () => {
  holder();
  install([userWin(1, "u"), userWin(9, "stray", { x: -1280, y: 1142, w: 1280, h: 770 })]);
  const { r, o } = await call("activate_tab", { target: { tabId: "canary:stray" } });
  assert.equal(r.isError, undefined, JSON.stringify(o));
  assert.equal(o.ok, true);
  const w = winOf(9);
  assert.ok(onScreen(w), `${w.x},${w.y} ${JSON.stringify(world.log.filter(([k]) => k === "bounds"))}`);
  assert.equal(o.moved, true);
  assert.deepEqual(activations(), ["activate(Google Chrome Canary)"]);
});

test("activate_tab never answers ok when the window won't leave the loft's zone", async () => {
  holder();
  install([userWin(1, "u"), userWin(9, "stray", { x: -1280, y: 1142, w: 1280, h: 770 })], { boundsStuck: true });
  const { r, t } = await call("activate_tab", { target: { tabId: "canary:stray" } });
  assert.equal(r.isError, true);
  assert.match(t, /^error: window_offscreen: /);
  assert.doesNotMatch(t, /loft:true/, "a window the user must see is never pointed at a loft");
  assert.deepEqual(activations(), []);
});

test("activate_tab restores a minimized window, so the user sees the tab", async () => {
  install([userWin(1, "u", { minimized: true })]);
  const { o } = await call("activate_tab", { target: { tabId: "canary:u" } });
  assert.equal(o.ok, true);
  assert.equal(winOf(1).minimized, false);
});

test("activate_tab on a window already on the user's screen moves nothing", async () => {
  install([userWin(1, "u")]);
  const { o } = await call("activate_tab", { target: { tabId: "canary:u" } });
  assert.deepEqual(o, { ok: true });
  assert.deepEqual(world.log.filter(([k]) => k === "bounds"), []);
});

test("activate_tab on a perch loft tab hands its window to the user: off the loft and out of perch's lists", async () => {
  holder();
  install([userWin(1, "u")]);
  const { o: l } = await call("new_tab", { url: "https://a.test/", loft: true });
  assert.ok(loft.tabWin.has(l.tabId), JSON.stringify(l));
  const { r, o } = await call("activate_tab", { target: { tabId: l.tabId } });
  assert.equal(r.isError, undefined, JSON.stringify(o));
  assert.equal(o.ok, true);
  assert.equal(loft.tabWin.has(l.tabId), false);
  const ids = [...Array(world.winCount("Google Chrome Canary")).keys()].map((i) => world.winSpec("Google Chrome Canary", i).id).filter((id) => id !== 1);
  assert.equal(ids.length, 1);
  const w = winOf(ids[0]);
  assert.ok(onScreen(w), `${w.x},${w.y}`);
});

// The Gmail window closed near a close_tab of a loft tab: a loft tab's close only
// ever reaches perch's own window.
test("close_tab of a loft tab leaves the user's windows untouched", async () => {
  holder();
  install([userWin(1, "gmail", { minimized: true })]);
  const { o: l } = await call("new_tab", { url: "https://a.test/", loft: true });
  const { o } = await call("close_tab", { tabId: l.tabId });
  assert.equal(o.ok, true, JSON.stringify(o));
  assert.equal(world.tabsOf("Google Chrome Canary", 0).length, 1);
  assert.equal(winOf(1) != null, true);
  assert.deepEqual(world.log.filter(([k, , id]) => (k === "closeWindow" || k === "bounds") && id === 1), []);
});
