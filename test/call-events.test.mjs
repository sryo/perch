// Per-call Apple Event trims: each event to a browser costs about one display
// frame live, so these pin the events a single page call sends (world.aeBy) and,
// where the spacing of polls matters, the time on the fake clock.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { JXA_PRELUDE, DAEMONS, handleCall } from "../server.js";
import { makeWorld } from "./fakes/jxa-world.mjs";

const chrome = (windows, extra = {}) => ({ name: "Google Chrome", kind: "chrome", windows, ...extra });
const safari = (windows, extra = {}) => ({ name: "Safari", kind: "safari", windows, ...extra });
const tabs = (n, p = "t") => Array.from({ length: n }, (_, i) => ({ url: `https://${p}${i}.test/`, title: `${p}${i}`, id: `${p}${i}` }));

let world;
function install(spec) {
  world = makeWorld(spec);
  world.run(JXA_PRELUDE);
  DAEMONS.fast = world.daemon;
  DAEMONS.slow = world.daemon;
  world.reset();
  return world;
}
const call = async (name, args) => {
  const r = await handleCall(name, args);
  const t = r.content.find((c) => c.type === "text")?.text;
  return { r, t, o: (() => { try { return JSON.parse(t); } catch { return t; } })() };
};
const rt = (fn, args) => world.run(`JSON.stringify(__perch.${fn}(${JSON.stringify(args)}))`);

beforeEach(() => { world = null; });

// ---- default target ----

test("the default target is one read of the front window's shown tab on Chrome", () => {
  for (const [spec, owner, id] of [
    [chrome([{ id: 1, active: 1, tabs: tabs(3, "c") }, { id: 2, active: 0, tabs: tabs(1, "d") }]), "Google Chrome", "c1"],
  ]) {
    install({ browsers: [spec], cg: [{ owner: "Terminal" }, { owner }] });
    const g = JSON.parse(rt("activate", {}));
    assert.equal(g, true);
    // activate: resolve, then focus (window id, select check, raise, activate).
    assert.equal(world.aeBy(owner)[0], "tab.id", owner + " " + JSON.stringify(world.aeBy(owner)));
    assert.equal(world.aeBy(owner).filter((k) => /length|activeTabIndex\(\)/.test(k)).length, 0, owner + " " + JSON.stringify(world.aeBy(owner)));
    assert.equal(world.winSpec(owner, 0).active, 1, "the shown tab stays shown");
  }
});

test("a front window showing no tab still falls back to the next window", async () => {
  install({ browsers: [safari([{ id: 1, active: null, tabs: [] }, { id: 2, active: 0, tabs: tabs(1, "b") }])], cg: [{ owner: "Safari" }] });
  const { o } = await call("eval_js", { script: "return location.href" });
  assert.equal(o, "https://b0.test/");
});

// ---- wait, awaitPromise: quickExec first, lazy Chrome handles ----

test("wait on the default Chrome tab of a loaded page is one Apple Event", async () => {
  install({ browsers: [chrome([{ id: 1, active: 0, tabs: tabs(2, "c") }])], cg: [{ owner: "Google Chrome" }] });
  const { o } = await call("wait", { readyState: "complete" });
  assert.equal(o.ok, true);
  assert.deepEqual(world.aeBy("Google Chrome"), ["tab.execute"]);
});

test("wait on a listed Chrome handle polls every 50ms and reads nothing but the page", async () => {
  install({ browsers: [chrome([{ id: 1, active: 0, tabs: tabs(1, "a") }, { id: 2, active: 0, tabs: tabs(2, "c") }])], cg: [{ owner: "Google Chrome" }] });
  const h = (await call("list_tabs", {})).o.tabs.find((t) => t.url === "https://c1.test/").tabId;
  world.state.loadTicks = 0;
  world.tabsOf("Google Chrome", 1)[1].page.ticks = 3;
  world.reset();
  const t0 = world.clock.t;
  const { o } = await call("wait", { readyState: "complete", target: { tabId: h } });
  assert.equal(o.ok, true);
  assert.deepEqual(world.aeBy("Google Chrome"), ["tab.execute", "tab.execute", "tab.execute", "tab.execute"]);
  assert.ok(world.clock.t - t0 <= 3 * 50, `took ${world.clock.t - t0}ms`);
});

test("eval_js awaitPromise on a listed Chrome handle is the kick and one poll", async () => {
  install({ browsers: [chrome([{ id: 1, active: 0, tabs: tabs(2, "c") }])], cg: [{ owner: "Google Chrome" }] });
  const h = (await call("list_tabs", {})).o.tabs[1].tabId;
  world.reset();
  const { o } = await call("eval_js", { script: "return 5", awaitPromise: true, target: { tabId: h } });
  assert.equal(o, 5);
  assert.deepEqual(world.aeBy("Google Chrome"), ["tab.execute", "tab.execute"]);
});

test("a lazy Chrome handle whose tab moved window re-finds it once and runs the kick once", async () => {
  install({ browsers: [chrome([{ id: 1, active: 0, tabs: tabs(2, "a") }, { id: 2, active: 0, tabs: tabs(3, "c") }])], cg: [{ owner: "Google Chrome" }] });
  const h = (await call("list_tabs", {})).o.tabs.find((t) => t.url === "https://c1.test/").tabId;
  const [moved] = world.tabsOf("Google Chrome", 1).splice(1, 1);
  world.tabsOf("Google Chrome", 0).push(moved);
  const { r, o } = await call("eval_js", { script: "window.kicks = (window.kicks || 0) + 1; return location.href", awaitPromise: true, target: { tabId: h } });
  assert.equal(r.isError, undefined, JSON.stringify(o));
  assert.equal(o, "https://c1.test/");
  assert.equal(moved.page.ctx.kicks, 1);
});

test("a lazy Chrome handle retries only a missing tab, never another failure", async () => {
  install({ browsers: [chrome([{ id: 1, active: 0, tabs: tabs(2, "c") }])], cg: [{ owner: "Google Chrome" }] });
  const h = (await call("list_tabs", {})).o.tabs[1].tabId;
  world.state.jsOff = true;
  world.reset();
  const { r } = await call("eval_js", { script: "return 5", awaitPromise: true, target: { tabId: h } });
  assert.equal(r.isError, true);
  // A bounded execute that fails fast is sent once more on the plain path, which
  // reports the real error; the fake counts NSAppleScript's execute as tab.execute.
  assert.equal(world.counts.NSAppleScript, 1);
  assert.equal(world.counts["tab.execute"] - world.counts.NSAppleScript, 1);
  assert.equal(world.counts["tabs.id()"] || 0, 0);
});

test("a lazy Chrome handle whose tab closed is stale", async () => {
  install({ browsers: [chrome([{ id: 1, active: 0, tabs: tabs(3, "c") }])], cg: [{ owner: "Google Chrome" }] });
  const h = (await call("list_tabs", {})).o.tabs[2].tabId;
  world.tabsOf("Google Chrome", 0).pop();
  const { r, t } = await call("eval_js", { script: "return 5", awaitPromise: true, target: { tabId: h } });
  assert.equal(r.isError, true);
  assert.match(t, /stale_tab/);
});

test("select and click readback on a listed Chrome handle read nothing but the page", async () => {
  install({ browsers: [chrome([{ id: 1, active: 0, tabs: tabs(1, "a") }, { id: 2, active: 0, tabs: tabs(2, "c") }])], cg: [{ owner: "Google Chrome" }] });
  const h = (await call("list_tabs", {})).o.tabs.find((t) => t.url === "https://c1.test/").tabId;
  const done = "JSON.stringify({ok: false, error: location.href})";
  for (const [fn, args] of [["select", { start: done }], ["click", { click: done }]]) {
    world.reset();
    assert.deepEqual(JSON.parse(rt(fn, { target: { tabId: h }, ...args })), { ok: false, error: "https://c1.test/" }, fn);
    assert.deepEqual(world.aeBy("Google Chrome"), ["tab.execute"], fn);
  }
});

// eval_js {world:"main"} runs its kick on Chrome's default tab unread (as eval_js
// does; see test/eval-main.test.mjs); Safari still resolves and guards first.
test("untargeted world main on Safari still resolves the tab first", async () => {
  for (const [spec, owner, first, x] of [
    [safari([{ id: 3, active: 1, tabs: tabs(3, "s") }]), "Safari", ["windows.length(Safari)", "tabs.length", "win.currentTab.index()"], "doJavaScript"],
  ]) {
    install({ browsers: [spec], cg: [{ owner }] });
    await call("eval_js", { script: "return 1", world: "main" });
    assert.deepEqual(world.aeBy(owner), [...first, x], owner);
  }
});

// ---- navigate ----

test("navigate's load check polls every 50ms", () => {
  install({ browsers: [safari([{ id: 3, active: 0, tabs: tabs(1, "s") }])], cg: [{ owner: "Safari" }], loadTicks: 4 });
  world.page("Safari", 0, 0).__ready = () => "complete";
  const t0 = world.clock.t;
  const r = JSON.parse(rt("navigate", { target: null, url: "https://next.test/", timeout: 15000 }));
  assert.equal(r.waited, true);
  // Four checks read the new page loading, the fifth complete: four sleeps.
  assert.ok(world.clock.t - t0 <= 4 * 50, `took ${world.clock.t - t0}ms`);
});

// Chrome reads the tab's loading and url before the stamp in one properties() event.
test("navigate that loads is 5 events on Chrome, 7 on Safari", async () => {
  for (const [spec, app, n] of [
    [chrome([{ id: 1, active: 0, tabs: tabs(1) }]), "Google Chrome", 5],
    [safari([{ id: 3, active: 0, tabs: tabs(1, "s") }]), "Safari", 7],
  ]) {
    install({ browsers: [spec], cg: [{ owner: app }] });
    const { o } = await call("navigate", { url: "https://next.test/" });
    assert.equal(o.waited, true);
    assert.equal(world.aeBy(app).length, n, `${app}: ${world.aeBy(app)}`);
  }
});
