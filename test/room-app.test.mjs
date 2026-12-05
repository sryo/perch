// A room is named by a tab handle, never by a bare app:"room:<name>" on a page tool:
// those tools take no top-level app, so it was dropped and the call ran on the
// user's frontmost browser (live: a screenshot of a room was the user's Safari).
// And Chrome's own UI pages (the omnibox popup, chrome://*.top-chrome/) are no tabs.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { handleCall, roomsReset } from "../server.js";
import { makeRooms } from "./fakes/cdp-room.mjs";

beforeEach(() => roomsReset());
const use = (opts) => { const R = makeRooms(opts); roomsReset({ home: R.home, fetch: R.fetch, WebSocket: R.WebSocket }); return R; };

test("B1 a page tool given app:'room:<name>' and no tab is bad_args naming list_tabs, and touches no browser", async () => {
  use({ rooms: { work: { tabs: [{ url: "https://a.test/", html: "<title>A</title><p>hi" }] } } });
  for (const name of ["screenshot", "get_text", "eval_js", "accessibility_snapshot", "click", "navigate", "wait"]) {
    const r = await handleCall(name, { app: "room:work", script: "return 1", selector: "p", url: "https://a.test/" });
    assert.equal(r.isError, true, name);
    assert.equal(r.content[0].text, `error: bad_args: ${name} on a room needs target.tabId, a room:<name>:<id> handle from list_tabs {app:"room:work"}`, name);
  }
});

test("B2 list_tabs in a room leaves out Chrome's own UI pages", async () => {
  use({ rooms: { work: { tabs: [
    { url: "chrome://omnibox-popup.top-chrome/omnibox_popup_aim.html", html: "" },
    { url: "https://a.test/", html: "<title>A</title>" },
    { url: "chrome://omnibox-popup.top-chrome/", html: "" },
    { url: "chrome://newtab/", html: "<title>New Tab</title>" },
  ] } } });
  const r = await handleCall("list_tabs", { app: "room:work" });
  const o = JSON.parse(r.content[0].text);
  assert.deepEqual(o.tabs.map((t) => t.url), ["https://a.test/", "chrome://newtab/"]);
  assert.equal(o.total, 2);
});
