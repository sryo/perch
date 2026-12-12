// A room that is down costs a whole VM to start, and at the memory limit it can't. new_tab
// on it opens the tab in a room that is up and holds the site's cookies (any room for a page
// on the Mac), keeps the down room's screen size on that tab, and says which room it used.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { handleCall, rooms, roomsReset } from "../server.js";
import { makeRooms } from "./fakes/cdp-room.mjs";

let R;
const use = (opts) => { R = makeRooms(opts); roomsReset({ home: R.home, fetch: R.fetch, WebSocket: R.WebSocket }); rooms.cli = "rooms"; return R; };
beforeEach(() => roomsReset());
const call = async (name, args) => {
  const r = await handleCall(name, args);
  assert.equal(r.isError, undefined, r.content[0].text);
  return JSON.parse(r.content[0].text);
};
const fails = async (name, args) => {
  const r = await handleCall(name, args);
  assert.equal(r.isError, true, r.content[0].text);
  return r.content[0].text;
};
const FIGMA = [{ domain: ".figma.com", name: "figma.session", value: "x" }];
const FILE = "https://www.figma.com/design/abc/File";
const sent = (room, method) => R.room(room).log.filter((l) => l.method === method);

test("R1 new_tab on a room that is down opens in an up room holding the site's cookies, and says which", async () => {
  use({ rooms: { quadra: {}, plain: {}, figma: { cookies: FIGMA } }, down: ["quadra"] });
  const o = await call("new_tab", { app: "room:quadra", url: FILE });
  assert.equal(o.app, "room:figma");
  assert.equal(o.instead_of, "room:quadra");
  assert.match(o.tabId, /^room:figma:T\d+$/);
  assert.ok([...R.room("figma").targets.values()].some((t) => t.url === FILE));
  assert.equal(R.room("plain").targets.size, 1, "the room without the cookies got nothing");
});

test("R1 among rooms with the cookies, one short of memory is skipped and the one with the most free wins", async () => {
  use({ rooms: { quadra: {}, low: { cookies: FIGMA }, some: { cookies: FIGMA }, most: { cookies: FIGMA } }, down: ["quadra"] });
  R.room("low").memory = { totalMb: 3000, availableMb: 200 };
  R.room("some").memory = { totalMb: 3000, availableMb: 1500 };
  R.room("most").memory = { totalMb: 6000, availableMb: 4000 };
  assert.equal((await call("new_tab", { app: "room:quadra", url: FILE })).app, "room:most");
});

test("R1 a page on the Mac or a blank tab needs no sign-in, so any up room takes it", async () => {
  use({ rooms: { quadra: {}, plain: {} }, down: ["quadra"] });
  assert.equal((await call("new_tab", { app: "room:quadra", url: "http://192.168.64.1:8000/" })).app, "room:plain");
  assert.equal((await call("new_tab", { app: "room:quadra", url: "about:blank" })).app, "room:plain");
});

test("R1 with no up room holding the cookies, the error is the down room's and says none had them", async () => {
  use({ rooms: { quadra: {}, plain: {} }, down: ["quadra"] });
  const e = await fails("new_tab", { app: "room:quadra", url: FILE });
  assert.match(e, /^error: no_browser: room 'quadra' is not up; start it: rooms up quadra; no room that is up has www\.figma\.com's cookies/);
});

test("R1 a room that is up is used as asked, with no fallback", async () => {
  use({ rooms: { quadra: {}, figma: { cookies: FIGMA } } });
  const o = await call("new_tab", { app: "room:quadra", url: FILE });
  assert.equal(o.app, "room:quadra");
  assert.equal(o.instead_of, undefined);
});

test("R2 the tab takes the down room's screen size, and a phone room's touch, scale and user agent", async () => {
  use({ rooms: { q390: { size: "390x844" }, phone: { flags: ["--user-agent=Mozilla/5.0 (Linux; Android 14) Mobile", "--touch-events=enabled", "--window-size=412,915", "--force-device-scale-factor=2.63"] }, figma: { cookies: FIGMA } }, down: ["q390", "phone"] });
  await call("new_tab", { app: "room:q390", url: FILE });
  assert.deepEqual(sent("figma", "Emulation.setDeviceMetricsOverride").map((l) => l.params), [{ width: 390, height: 844, deviceScaleFactor: 0, mobile: false }]);
  await call("new_tab", { app: "room:phone", url: FILE });
  assert.deepEqual(sent("figma", "Emulation.setDeviceMetricsOverride")[1].params, { width: 412, height: 915, deviceScaleFactor: 2.63, mobile: true });
  assert.equal(sent("figma", "Emulation.setUserAgentOverride")[0].params.userAgent, "Mozilla/5.0 (Linux; Android 14) Mobile");
  assert.equal(sent("figma", "Emulation.setTouchEmulationEnabled")[0].params.enabled, true);
});

test("R2 a down room the size of the up one sets no size", async () => {
  use({ rooms: { quadra: {}, figma: { cookies: FIGMA } }, down: ["quadra"] });
  await call("new_tab", { app: "room:quadra", url: FILE });
  assert.equal(sent("figma", "Emulation.setDeviceMetricsOverride").length, 0);
});

test("R3 two agents falling back at once each get their own tab", async () => {
  use({ rooms: { quadra: {}, figma: { cookies: FIGMA } }, down: ["quadra"] });
  const [a, b] = await Promise.all([1, 2].map(() => call("new_tab", { app: "room:quadra", url: FILE })));
  assert.equal(a.app, "room:figma");
  assert.equal(b.app, "room:figma");
  assert.notEqual(a.tabId, b.tabId);
});

test("a label belongs to its named room even when a different room has cookies", async () => {
  use({ rooms: { quadra: {}, figma: { cookies: FIGMA } }, down: ["quadra"] });
  assert.match(await fails("new_tab", { app: "room:quadra", label: "design", url: FILE }), /^error: no_browser:/);
  assert.equal(R.room("figma").connects, 0);
});

test("public hosts with a local-looking prefix still need matching cookies", async () => {
  for (const host of ["localhost.example.com", "10.example.com", "192.168.example.com"]) {
    use({ rooms: { offline: {}, other: { cookies: [] } }, down: ["offline"] });
    assert.match(await fails("new_tab", { app: "room:offline", url: "https://" + host }), /^error: no_browser:/);
  }
});

test("same public suffix or sibling host is not evidence of a session for the requested host", async () => {
  for (const domain of [".other.co.uk", "jobs.example.co.uk"]) {
    use({ rooms: { offline: {}, other: { cookies: [{ domain, name: "test", value: "x" }] } }, down: ["offline"] });
    assert.match(await fails("new_tab", { app: "room:offline", url: "https://design.example.co.uk/a" }), /^error: no_browser:/);
    assert.equal(R.room("other").targets.size, 1);
  }
  use({ rooms: { offline: {}, match: { cookies: [{ domain: ".example.co.uk", name: "test", value: "x" }] } }, down: ["offline"] });
  assert.equal((await call("new_tab", { app: "room:offline", url: "https://design.example.co.uk/a" })).app, "room:match");
});
