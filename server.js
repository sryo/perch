#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ListResourcesRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { execFile, execFileSync, spawn } from "node:child_process";
import { readFile, stat, unlink } from "node:fs/promises";
import { accessSync, constants as fsConstants, existsSync, readFileSync, readdirSync, realpathSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { isIPv4 } from "node:net";
import { fileURLToPath } from "node:url";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, join, resolve as resolvePath } from "node:path";
import { promisify } from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";

const exec = promisify(execFile);

// `key` prefixes tab handles; `bundle` maps the system default browser to an app.
export const BROWSERS = [
  { app: "Google Chrome",        kind: "chrome", key: "chrome",      bundle: "com.google.Chrome" },
  { app: "Google Chrome Beta",   kind: "chrome", key: "chrome-beta", bundle: "com.google.Chrome.beta" },
  { app: "Google Chrome Canary", kind: "chrome", key: "canary",      bundle: "com.google.Chrome.canary" },
  { app: "Brave Browser",        kind: "chrome", key: "brave",       bundle: "com.brave.Browser" },
  { app: "Microsoft Edge",       kind: "chrome", key: "edge",        bundle: "com.microsoft.edgemac" },
  { app: "Vivaldi",              kind: "chrome", key: "vivaldi",     bundle: "com.vivaldi.Vivaldi" },
  { app: "Helium",               kind: "chrome", key: "helium",      bundle: "net.imput.helium" },
  { app: "Safari",               kind: "safari", key: "safari",      bundle: "com.apple.Safari" },
];

// ---- JXA runtime ----
//
// Everything that runs inside osascript lives in this one function. Its source
// (not a template) is shipped once per daemon as the prelude, so each tool call
// sends only `__perch.<fn>(<json args>)`. It must stay self-contained (no Node
// scope) and ES2019; test/runtime.test.mjs runs it under node:vm with a fake
// JXA world and compiles it with real osascript.
//
// JXA access rules (see AGENTS.md): collections are read lazily (`windows[i]`,
// never `windows()`), multi-tab reads use bulk property access (`tabs.url()`).
function jxaRuntime(BROWSERS, HANG) {
  ObjC.import("CoreGraphics");
  ObjC.import("Foundation");
  const KIND = {}, KEY = {}, BY_KEY = {}, BUNDLE = {};
  BROWSERS.forEach((b) => { KIND[b.app] = b.kind; KEY[b.app] = b.key; BY_KEY[b.key] = b.app; BUNDLE[b.app] = b.bundle; });

  // Errors start with a stable, browser-neutral code that clients branch on.
  const notVisible = (what) => "tab_not_visible: " + what + " needs the tab its window shows; retry later, new_tab {url, loft:true}, new_tab {from, app:\"room:<name>\"}, or activate_tab (takes focus)";
  const OFFSCREEN = "window_offscreen: the browser window isn't on screen (minimized or on another Space)";
  const AMBIGUOUS = "window_ambiguous: another window of this browser has the same frame, so perch can't tell which is the target's; move or resize one";
  const TWINS = "window_ambiguous: two instances of this browser have windows on screen, so perch can't tell which is the target's; quit the other one";

  // Tab handles are opaque to clients: "<key>:<raw id>". Chromium ids are
  // per-process counters, so the key keeps two Chromium apps from colliding.
  // Safari tabs have no id, so theirs is "safari:<windowId>.<index>.<url hash>",
  // re-found by URL when the index moved; a navigation makes it stale.
  function fp(url) {
    // Safari reports a blank tab's URL as null; treat null, "" and about:blank alike.
    const str = !url || url === "about:blank" ? "" : String(url).split("#")[0];
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return h.toString(36);
  }
  // A parked loft window keeps its tab id (the desk), so each reuse gives the tab a
  // generation, `<key>:<raw>~<n>`, from loftArm's gens: a handle of an earlier job
  // in that tab is stale_tab, never the new job's tab.
  let gens = {};
  const handle = (name, raw) => { const h = KEY[name] + ":" + raw; return gens[h] ? h + "~" + gens[h] : h; };
  const safariHandle = (winId, i, url) => "safari:" + winId + "." + i + "." + fp(url);
  function parseHandle(h) {
    const m = /^([a-z-]+):(.+?)(?:~(\d+))?$/.exec(String(h));
    if (!m || !BY_KEY[m[1]]) return null;
    if ((gens[m[1] + ":" + m[2]] || 0) !== (m[3] ? Number(m[3]) : 0)) throw new Error("stale_tab: tab " + h + " is gone (closed); re-run list_tabs");
    return { app: BY_KEY[m[1]], raw: m[2] };
  }
  // `count`: the caller issues the handle (navigate), so its window's counts go in the note.
  function handleOf(t, count) {
    try {
      if (t.kind === "safari") {
        const id = t.win.id();
        if (t.idx == null || !count) return safariHandle(id, t.idx, t.tab.url());
        const urls = t.win.tabs.url(), h = safariHandle(id, t.idx, urls[t.idx]);
        counted(h, urls, t.idx);
        return h;
      }
      if (t.tabId != null) return handle(t.app, t.tabId);
    } catch (e) {}
    return null;
  }
  const apps = {};
  const app = (name) => apps[name] || (apps[name] = Application(name));

  // Touching a quit app's windows relaunches it; on screen means running.
  function alive(name, P) {
    if (P && P.z.indexOf(name) >= 0) return true;
    try { return app(name).running(); } catch (e) { return false; }
  }

  // The windows perch made on the loft (new_tab {loft:true}), as Node knows them:
  // {wins: {app: [window id]}, rects: [every loft they sit on]}, armed on every call once there was one. The
  // user never sees them, so no untargeted call picks one as "the topmost window".
  // `hide`: other perches' windows on the desk, skipped the same way but never this
  // server's to close (mineIds).
  let loftOwn = null;
  const mineIds = (name) => (loftOwn && loftOwn.wins[name] && loftOwn.wins[name].length ? loftOwn.wins[name] : null);
  const ownedIds = (name) => {
    const h = loftOwn && loftOwn.hide && loftOwn.hide[name];
    if (!h || !h.length) return mineIds(name);
    return (mineIds(name) || []).concat(h);
  };
  const centerIn = (r, b) => !!r && b.x + b.w / 2 >= r.x && b.x + b.w / 2 < r.x + r.w && b.y + b.h / 2 >= r.y && b.y + b.h / 2 < r.y + r.h;
  // The position of the app's front window that isn't perch's on the loft: 0 at
  // no cost while it has none there, -1 when every window is perch's.
  function userWin(name) {
    const own = ownedIds(name);
    if (!own) return 0;
    let ids; try { ids = app(name).windows.id().map(String); } catch (e) { return 0; }
    for (let i = 0; i < ids.length; i++) if (own.indexOf(ids[i]) < 0) return i;
    return -1;
  }

  // Each Apple Event to a browser costs about one display frame (~16ms live),
  // while CGWindowList and running() cost well under that, so the hot paths
  // below count events. errAENoSuchObject (or a bad index) means the specifier
  // matched nothing, so the page script never ran and a slower path may retry.
  const noSuchObject = (e) => !!e && (e.errorNumber === -1728 || e.errorNumber === -1719);
  // A running browser whose tabs couldn't be read (Automation denied, no answer,
  // its handler failed), as opposed to one that quit or has no windows.
  const UNLISTED = [-1743, -1712, -10000, -1708];
  // Of those, a running browser that failed or didn't understand the event:
  // busy, starting up or behind a modal dialog, so it says nothing of any tab.
  const UNREAD = [-10000, -1708];
  // The browser quit, or dropped the connection, during the call.
  const QUIT = [-600, -609];

  // Chromium handle -> {w: window position, id: the tab's native id}, learned
  // from list_tabs, new_tab and resolve. `windows[w].tabs.byId(id)` pins the
  // exact tab, so a wrong hint can only miss (errAENoSuchObject), never mis-target.
  let hints = {}, hintCount = 0;
  function hint(name, id, w) {
    if (KIND[name] !== "chrome" || id == null) return;
    if (++hintCount > 5000) { hints = {}; hintCount = 0; }
    hints[handle(name, id)] = { w: w, id: id };
  }

  // AppKit's classes (NSRunningApplication, NSWorkspace, NSBitmapImageRep) exist
  // only once it is imported. Only DAEMON_LOOP touches NSApplication, to keep the
  // lanes out of the Dock.
  let appKitReady = false;
  function appKit() {
    if (appKitReady) return;
    ObjC.import("AppKit");
    appKitReady = true;
  }

  // A browser's CG windows go by owner name, which a second instance of the same
  // app shares (another tool's headless copy). Only a regular app (activation
  // policy 0, a Dock icon) is the user's; a pid's policy is read once, over ObjC.
  // A failed read counts as the user's but is not remembered.
  const userPid = {};
  function isUserPid(pid) {
    if (pid in userPid) return userPid[pid];
    try {
      appKit();
      const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
      return (userPid[pid] = a.isNil() || Number(a.activationPolicy) === 0);
    } catch (e) { return true; }
  }

  // One CGWindowList read replaces System Events: z-order of on-screen browsers,
  // the frontmost app, pids and CGWindowIDs. ~4ms vs ~60ms for a System Events
  // `frontmost` query, and it needs no extra permission.
  function procs() {
    // `byPid` keeps every layer-0 window of a pid, small ones too, front to back.
    // `dupe[owner]`: windows of two regular instances, which geometry can't separate.
    const out = { front: null, frontPid: null, frontWid: null, z: [], pid: {}, wins: {}, byPid: {}, dupe: {} };
    let list = [];
    const loftOnly = [];
    try { list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))) || []; } catch (e) {}
    for (const w of list) {
      const b = w.kCGWindowBounds || {};
      if (w.kCGWindowLayer !== 0) continue;
      (out.byPid[w.kCGWindowOwnerPID] = out.byPid[w.kCGWindowOwnerPID] || []).push({ wid: w.kCGWindowNumber, x: b.X, y: b.Y, w: b.Width, h: b.Height });
      if (b.Width < 100 || b.Height < 100) continue;
      const owner = w.kCGWindowOwnerName;
      if (KIND[owner] && !isUserPid(w.kCGWindowOwnerPID)) continue;
      // perch's loft window sets neither the front app nor the browsers' order;
      // a browser showing only those goes last.
      const parked = !!(KIND[owner] && ownedIds(owner) && (loftOwn.rects || []).some(function (r) { return centerIn(r, { x: b.X, y: b.Y, w: b.Width, h: b.Height }); }));
      if (out.front === null && !parked) { out.front = owner; out.frontPid = w.kCGWindowOwnerPID; out.frontWid = w.kCGWindowNumber; }
      if (!KIND[owner]) continue;
      if (out.wins[owner] && out.pid[owner] !== w.kCGWindowOwnerPID) out.dupe[owner] = true;
      if (!out.wins[owner]) { out.pid[owner] = w.kCGWindowOwnerPID; out.wins[owner] = []; }
      if (parked) { if (loftOnly.indexOf(owner) < 0) loftOnly.push(owner); }
      else if (out.z.indexOf(owner) < 0) out.z.push(owner);
      out.wins[owner].push({ wid: w.kCGWindowNumber, name: w.kCGWindowName || "", x: b.X, y: b.Y, w: b.Width, h: b.Height });
    }
    loftOnly.forEach(function (n) { if (out.z.indexOf(n) < 0) out.z.push(n); });
    return out;
  }

  // Browsers on screen first (topmost first), then the rest in declared order.
  function candidates(P, onlyApp) {
    const names = P.z.concat(BROWSERS.map((b) => b.app).filter((n) => P.z.indexOf(n) < 0));
    return names.filter((n) => {
      if (onlyApp && n !== onlyApp) return false;
      if (P.z.indexOf(n) >= 0) return true;
      try { return app(n).running(); } catch (e) { return false; }
    });
  }

  // -1 when the window shows no tab or the read fails.
  function activeIndex(kind, win, tabs) {
    try {
      if (kind === "chrome") return win.activeTabIndex() - 1;
      return win.currentTab.index() - 1;
    } catch (e) { return -1; }
  }

  function resolveById(want, P, shownFirst) {
    const key = String(want.raw);
    // A hinted Chromium window first: one event instead of a window walk. A caller
    // that needs the shown tab reads that first, so the shown tab costs just it.
    const hn = want.windowId == null && hints[want.tabId];
    if (hn && alive(want.app, P)) {
      try {
        const win = app(want.app).windows[hn.w];
        let shown = null;
        if (shownFirst) { try { shown = String(win.activeTab.id()); } catch (e) {} }
        if (shown === key) return { tab: win.tabs.byId(hn.id), idx: null, tabId: hn.id, kind: "chrome", app: want.app, win, w: hn.w, P, shown: true };
        const i = win.tabs.id().map(String).indexOf(key);
        if (i >= 0) return { tab: win.tabs.byId(hn.id), idx: i, tabId: hn.id, kind: "chrome", app: want.app, win, w: hn.w, P, hidden: shown != null };
      } catch (e) {}
      delete hints[want.tabId];
    }
    for (const name of candidates(P, want.app)) {
      const a = app(name), kind = KIND[name];
      if (kind === "safari") continue;
      let n;
      try { n = a.windows.length; } catch (e) { continue; }
      for (let w = 0; w < n; w++) {
        const win = a.windows[w];
        if (want.windowId != null) {
          let id; try { id = win.id(); } catch (e) { id = w; }
          if (String(id) !== String(want.windowId)) continue;
        }
        let ids;
        try { ids = win.tabs.id(); } catch (e) { continue; }
        const i = ids.map(String).indexOf(key);
        if (i < 0) continue;
        const t = { tab: win.tabs.byId(ids[i]), idx: i, tabId: ids[i], kind, app: name, win, w, P };
        hint(name, ids[i], w);
        return t;
      }
    }
    throw new Error("stale_tab: tab " + want.tabId + " is gone; re-run list_tabs");
  }

  // strict (close_tab): only the recorded window, and only the tab at the recorded index.
  function resolveSafari(want, raw, P, strict) {
    const parts = raw.split("."), winId = parts[0], idx = Number(parts[1]), hash = parts.slice(2).join(".");
    if (!alive("Safari", P)) throw new Error("stale_tab: tab " + want.tabId + " is gone (its browser quit); re-run list_tabs");
    const a = app("Safari");
    const matches = function (urls) {
      const m = [];
      urls.forEach(function (u, i) { if (fp(u) === hash) m.push(i); });
      return m;
    };
    const nearest = function (m) {
      return m.reduce(function (best, i) { return Math.abs(i - idx) < Math.abs(best - idx) ? i : best; });
    };
    const record = function (win, i, w) { return { tab: win.tabs[i], idx: i, tabId: null, kind: "safari", app: "Safari", win, w, P }; };
    // Which candidate is the handle's own is settled by the stamp on the first page JS (pickRun).
    const picking = function (t, m, id, away, total) {
      t.pick = { tabId: want.tabId, raw: raw, hash: hash, idx: away ? -1 : idx, winId: id, cands: m, total: total, cnt: want.cnt, own: !!want.own, mine: ours(want, raw), foreign: want.foreign };
      return t;
    };
    // The recorded window by id: one event when the tab is still in it.
    let searched = false;
    if (/^\d+$/.test(winId)) {
      try {
        const win = a.windows.byId(Number(winId)), urls = win.tabs.url(), m = matches(urls);
        searched = true;
        if (m.length) {
          // A tab at another index with the URL may be the user's, once the agent's is gone.
          if (strict && m.indexOf(idx) < 0) throw new Error("stale_tab: can't tell which tab " + want.tabId + " is; re-run list_tabs");
          if (strict) return record(win, idx, null);
          return picking(record(win, nearest(m), null), m, winId, false, urls.length);
        }
      } catch (e) { if (isStale(e)) throw e; }
    }
    if (strict) throw new Error("stale_tab: tab " + want.tabId + " is no longer in its window; re-run list_tabs");
    let n = 0; try { n = a.windows.length; } catch (e) {}
    // The tab may have been dragged out, but only a URL no other tab shows says which.
    let found = null, count = 0;
    for (let w = 0; w < n && count < 2; w++) {
      const win = a.windows[w];
      let id = null;
      if (searched) {
        try { id = String(win.id()); } catch (e) {}
        if (id === winId) continue;
      }
      let urls; try { urls = win.tabs.url(); } catch (e) { continue; }
      const m = matches(urls);
      count += m.length;
      if (m.length === 1 && count === 1) {
        if (id == null) { try { id = String(win.id()); } catch (e) {} }
        found = picking(record(win, m[0], w), m, id, true, urls.length);
      }
    }
    if (count > 1) throw new Error("stale_tab: tab " + want.tabId + " is gone; several tabs show its URL; re-run list_tabs");
    if (found) return found;
    throw new Error("stale_tab: tab " + want.tabId + " is gone (closed or navigated); re-run list_tabs");
  }

  // Tabs are pinned by id where the browser has one: `tabs[i]` is positional and
  // re-evaluated on every use, so a long poll could drift to another tab.
  function resolve(want, strict, shownFirst) {
    want = want || {};
    const P = procs();
    if (want.tabId != null) {
      const h = parseHandle(want.tabId);
      if (h && KIND[h.app] === "safari") return resolveSafari(want, h.raw, P, strict);
      // A bare id (from before handles) is searched across browsers, narrowed by `app`.
      return resolveById({ tabId: want.tabId, raw: h ? h.raw : String(want.tabId), app: h ? h.app : want.app, windowId: want.windowId }, P, shownFirst);
    }
    const names = candidates(P, want.app);
    // A browser that couldn't be read is why nothing matched, if one was.
    let blocked = null, blockedApp = null;
    const note = function (e, name) { if (!blocked && e && (UNLISTED.indexOf(e.errorNumber) >= 0 || QUIT.indexOf(e.errorNumber) >= 0)) { blocked = e; blockedApp = name; } };
    // The front window's shown tab in one event; a window showing no tab (or no
    // window) falls through to the walk.
    const w0 = want.windowId == null && want.tabIndex == null && KIND[names[0]] === "chrome" ? userWin(names[0]) : -1;
    if (w0 >= 0) {
      try {
        const win = app(names[0]).windows[w0], id = win.activeTab.id();
        if (id != null) return { tab: win.tabs.byId(id), idx: null, tabId: id, kind: KIND[names[0]], app: names[0], win, w: w0, P, shown: true };
      } catch (e) { note(e, names[0]); }
    }
    for (const name of names) {
      const a = app(name), kind = KIND[name], own = want.windowId == null ? ownedIds(name) : null;
      let n, wids = null;
      try { n = a.windows.length; } catch (e) { note(e, name); continue; }
      if (own) { try { wids = a.windows.id().map(String); } catch (e) {} }
      for (let w = 0; w < n; w++) {
        if (wids && own.indexOf(wids[w]) >= 0) continue;
        const win = a.windows[w];
        if (want.windowId != null) {
          let id; try { id = win.id(); } catch (e) { id = w; }
          if (String(id) !== String(want.windowId)) continue;
        }
        let tabs, len;
        try { tabs = win.tabs; len = tabs.length; if (!len) continue; } catch (e) { note(e, name); continue; }
        const idx = want.tabIndex != null ? want.tabIndex : activeIndex(kind, win, tabs);
        if (idx < 0 || idx >= len) {
          if (want.tabIndex != null) throw new Error("stale_tab: tabIndex " + want.tabIndex + " out of range; window has " + len + " tabs");
          continue;
        }
        let tab = tabs[idx], tabId = null;
        if (kind === "chrome") { try { tabId = tab.id(); tab = tabs.byId(tabId); } catch (e) {} }
        return { tab, idx, tabId, kind, app: name, win, w, P };
      }
    }
    if (want.app && !KIND[want.app]) throw new Error("no_browser: unknown browser " + want.app);
    // No tab was ever matched, so a browser that didn't answer is a transient timeout, not stale_tab.
    if (blocked && UNREAD.indexOf(blocked.errorNumber) >= 0) {
      throw new Error("timeout: no browser window with an open tab answered; " + blockedApp + " did not answer (busy, starting up or showing a dialog), so retry in a moment or target another app (AppleScript " + blocked.errorNumber + ")");
    }
    if (blocked) throw blocked;
    throw new Error("no_browser: no browser window with an open tab" + (want.app ? " in " + want.app : ""));
  }

  // Chrome tabs have no `index` property (it throws), so positions come from resolve.
  // `shown`/`hidden`: resolve just read whether the tab is its window's shown tab.
  function isActive(t) {
    if (t.shown) return true;
    if (t.hidden) return false;
    // A Safari handle with more than one possible tab settles which first, so the
    // tab checked is the one its page JS will run in.
    if (t.pick && !(t.pick.cands.length === 1 && t.pick.cands[0] === t.idx)) execOnce(t, "1");
    try {
      if (t.kind === "chrome") {
        if (t.tabId != null) return String(t.win.activeTab.id()) === String(t.tabId);
        return t.win.activeTabIndex() === t.idx + 1;
      }
      return t.win.currentTab.index() === t.idx + 1;
    } catch (e) { return false; }
  }

  // Switches the window's visible tab without raising the window or the app.
  function selectTab(t) {
    if (isActive(t)) return false;
    try {
      // Chrome has no tab `select` verb; re-read the position, since it may have moved.
      if (t.kind === "chrome") t.win.activeTabIndex = (t.tabId != null ? t.win.tabs.id().map(String).indexOf(String(t.tabId)) : t.idx) + 1;
      else t.win.currentTab = t.tab;
    } catch (e) { return false; }
    return true;
  }

  // windows[w] is a by-position specifier and raising reorders the list, so pin the
  // window (and tab) by id first; afterwards it is the app's front window.
  function focus(t) {
    try {
      t.win = app(t.app).windows.byId(t.win.id());
      t.tab = t.tabId != null ? t.win.tabs.byId(t.tabId) : t.win.tabs[t.idx];
    } catch (e) {}
    try { t.win.index = 1; t.w = 0; } catch (e) {}
    selectTab(t);
    app(t.app).activate();
  }

  // For tools that only run page JS: a hinted Chromium handle costs no Apple
  // Event here, and an execute that finds no tab in that window re-resolves it
  // (onTab). `once`: the call's first page JS may run before its tab is read, as
  // quickExec's does, and pinFront reads the tab before any more: untargeted, with
  // a Chromium browser on top, it goes to the front window's shown tab (`front`).
  // Anything else resolves and is guarded as usual.
  function pageTarget(want, tool, once) {
    const h = hintedTab(want);
    if (h) return h;
    want = want || {};
    if (once && want.tabId == null && want.windowId == null && want.tabIndex == null && want.app == null) {
      const P = procs(), top = P.z[0];
      if (KIND[top] === "chrome" && !ownedIds(top)) {
        const win = app(top).windows[0];
        return { tab: win.activeTab, idx: null, tabId: null, kind: "chrome", app: top, win, w: 0, P, shown: true, front: want };
      }
    }
    return resolve(want);
  }
  // A hinted Chromium handle's tab, read nothing yet: the first read or execute
  // through onTab finds it, or re-finds it once the hint misses.
  function hintedTab(want) {
    const hn = want && want.windowId == null && want.tabId != null && hints[want.tabId];
    if (!hn) return null;
    const name = parseHandle(want.tabId).app, P = procs();
    if (!alive(name, P)) return null;
    const win = app(name).windows[hn.w];
    return { tab: win.tabs.byId(hn.id), idx: null, tabId: hn.id, kind: "chrome", app: name, win, w: hn.w, P, lazy: want };
  }
  // Pins a front target to the tab its window shows now, by id. One closed or
  // left since the first page JS is another tab by then, where the call's own
  // page state is missing, so the call fails closed.
  function pinFront(t) {
    if (!t.front) return;
    let id;
    try { id = t.win.activeTab.id(); } catch (e) { if (noSuchObject(e)) throw staleError(null); throw e; }
    Object.assign(t, { tab: t.win.tabs.byId(id), tabId: id, front: null });
  }

  const isStale = (e) => !!e && /^stale_tab:/.test(e.message);
  function staleError(h) {
    return new Error("stale_tab: " + (h ? "tab " + h : "the tab") + " is gone (closed during the call); re-run list_tabs");
  }

  // Runs `f`, a read or command on t's tab. A specifier that names nothing
  // (errAENoSuchObject: the tab closed, or its window moved in the app's
  // positional window list) is re-resolved by the tab's id once and `f` runs
  // again; a tab found nowhere, or missing again, is stale_tab. Safari tabs have
  // no id to re-find them by, so theirs is stale_tab at once. A front target
  // with no window to run in resolves the default target afresh.
  function onTab(t, f) {
    try { return f(); } catch (e) {
      if (!noSuchObject(e)) throw e;
    }
    const h = t.lazy ? t.lazy.tabId : t.tabId != null ? handle(t.app, t.tabId) : null;
    if (t.lazy) delete hints[h];
    if (t.kind === "safari" || (h == null && !t.front)) throw staleError(h);
    const r = resolve(h != null ? { tabId: h } : t.front);
    t.lazy = t.winId = t.shown = t.front = null;
    Object.assign(t, r);
    try { return f(); } catch (e) {
      if (noSuchObject(e)) throw staleError(h);
      throw e;
    }
  }

  function exec(t, js) {
    return onTab(t, function () { return execOnce(t, js); });
  }
  function execOnce(t, js) {
    const w = lateWrap(js);
    let x;
    if (t.kind === "safari") x = t.pick ? pickRun(t, w) : safariJs(t, w);
    else x = t.tab.execute({ javascript: w });
    return w === js ? x : lateOut(x);
  }

  function safariJs(t, js) {
    try { return app(t.app).doJavaScript(js, { in: t.tab }); }
    catch (e) {
      if (noSuchObject(e)) throw e;
      if (!isActive(t)) throw new Error(notVisible("page JS"));
      throw e;
    }
  }

  // Safari tabs have no id, so the page keeps the raw id of the handle perch last
  // ran it under in window.__perch_h; a tab at a handle's URL that carries another
  // handle's stamp is some other tab. The guard runs `s` only on a page at `hash`
  // whose stamp `mode` allows, and rewrites the stamp to `set`:
  //   any: any stamp but those in `foreign` (a handle perch hasn't stamped with,
  //        fresh from a listing; `foreign` are handles that stamped since it was issued)
  //   free: one of `ours` or none
  //   ours: one of `ours` only; an unstamped page answers UNSTAMPED
  // `ours` is the handle's raw id and those of the handles perch refreshed it to.
  const WRONG_TAB = "__perch_wrong_tab__", UNSTAMPED = "__perch_unstamped__";
  const ours = function (want, raw) { return [raw].concat(want.next || []); };
  function stampGuard(s, hash, mine, set, mode, foreign) {
    const q = JSON.stringify;
    const refuse = mode !== "any" ? "h!==undefined&&" + q(mine) + ".indexOf(h)<0"
      : foreign && foreign.length ? q(foreign) + ".indexOf(h)>=0" : "";
    return "(function(){if((" + fp + ")(location.href)!==" + q(hash) + ")return " + q(WRONG_TAB) + ";var h=window.__perch_h;" +
      (refuse ? "if(" + refuse + ")return " + q(WRONG_TAB) + ";" : "") +
      (mode === "ours" ? "if(h===undefined)return " + q(UNSTAMPED) + ";" : "") +
      "window.__perch_h=" + q(set) + ";return (\n" + s + "\n)})()";
  }
  // What a call reports beside its result: the handle it stamped a page with (s),
  // and that handle again as m when it differs from the one the call came with.
  let note = null;
  function noted(raw, set) {
    note = note || {};
    note.s = "safari:" + set;
    if (set !== raw) note.m = note.s;
  }
  // Node's check of this server's pending late records (lateTemplate): the
  // template runs the check, then the page JS put in place of LATE_JS, in one
  // execute. The first page JS a runtime call sends carries it until one answers
  // with the check's mark (\u0002{l, f, h?}\u0002 ahead of the result), which
  // rides the call's note as l, and on an error thrown later in the call rides
  // ahead of the error's message. A held answer (h) ran nothing else: it
  // throws, and so does every later send in the call, with no Apple Event.
  const LATE_JS = "@perch_late_js@", LATE_HOLD = "perch-late-hold";
  let late = null, lateHeld = null;
  function lateWrap(js) {
    if (lateHeld) throw lateHeld;
    return late ? late.split(LATE_JS).join(js) : js;
  }
  function lateOut(v) {
    if (typeof v !== "string" || v.charCodeAt(0) !== 2) return v;
    const e = v.indexOf("\u0002", 1), o = JSON.parse(v.slice(1, e));
    late = null;
    note = note || {};
    note.l = o;
    if (o.h) {
      lateHeld = new Error(LATE_HOLD);
      lateHeld.perchHeld = true;
      throw lateHeld;
    }
    return v.slice(e + 1);
  }
  const held = function (e) { return !!e && e.perchHeld === true; };
  // A function sending page JS through `send`, with the late check.
  function lateRun(send) {
    return function (s) { const w = lateWrap(s), r = send(w); return w === s ? r : lateOut(r); };
  }
  // A Safari handle's window as last read: [tabs at its URL, tabs in all], as
  // note.c. For a handle that has stamped, an unstamped page at its recorded index
  // is its own reload only while both still match (pickRun). `urls[i]` is the URL
  // the handle hashes; `tally` (tallyOf(urls)) saves recounting a whole window.
  function tallyOf(urls) {
    const t = {};
    urls.forEach(function (u) { const h = fp(u); t[h] = (t[h] || 0) + 1; });
    return t;
  }
  function counted(handle, urls, i, tally) {
    note = note || {};
    (note.c = note.c || {})[handle] = [(tally || tallyOf(urls))[fp(urls[i])] || 0, urls.length];
  }

  // The first page JS on a resolved Safari handle picks its tab among the
  // candidates at its URL. The tab at the recorded index is tried first, then the
  // nearest; each costs one event, so an ambiguous window costs one per candidate.
  function pickRun(t, js) {
    const P = t.pick, c = P.cands;
    t.pick = null;
    if (P.winId == null) { try { P.winId = String(t.win.id()); } catch (e) {} }
    const run = function (i, mode) {
      // A window whose id can't be read has no handle to refresh to; the page keeps the one the call came with.
      const set = P.winId == null ? P.raw : P.winId + "." + i + "." + P.hash;
      t.idx = i;
      t.tab = t.win.tabs[i];
      const r = safariJs(t, stampGuard(js, P.hash, P.mine, set, mode, P.foreign));
      if (r === WRONG_TAB || r === UNSTAMPED) return r;
      noted(P.raw, set);
      if (P.total != null) (note.c = note.c || {})["safari:" + set] = [c.length, P.total];
      return { v: r };
    };
    const one = function (r) {
      if (r === WRONG_TAB || r === UNSTAMPED) throw new Error("stale_tab: tab " + P.tabId + " is gone; the tab at its URL is another one; re-run list_tabs");
      return r.v;
    };
    // A handle that has stamped (own) never adopts an unstamped page off its index:
    // once its tab is gone, that is the user's tab. At the index, an unstamped page
    // is its reload, or a tab that slid in; only unchanged counts say reload.
    const same = P.own && P.cnt != null && P.cnt[0] === c.length && P.cnt[1] === P.total && c.indexOf(P.idx) >= 0;
    if (c.length === 1 && (!P.own || same)) return one(run(c[0], c[0] === P.idx && !P.own ? "any" : "free"));
    // A stamp written since the listing (P.foreign) refuses the tab at the index;
    // another candidate may still carry this handle's own stamp.
    let refused = -1;
    if (!P.own && c.indexOf(P.idx) >= 0) {
      const r = run(P.idx, "any");
      if (r !== WRONG_TAB) return r.v;
      refused = P.idx;
    }
    const order = c.filter(function (i) { return i !== refused; }).sort(function (x, y) { return (x !== P.idx) - (y !== P.idx) || Math.abs(x - P.idx) - Math.abs(y - P.idx) || x - y; });
    for (const i of order) {
      const r = run(i, "ours");
      if (r !== WRONG_TAB && r !== UNSTAMPED) return r.v;
    }
    if (same) return one(run(P.idx, "free"));
    throw new Error("stale_tab: can't tell which tab " + P.tabId + " is; " + (c.length > 1 ? "several tabs show its URL" : "the tab at its URL may be another one") + "; re-run list_tabs");
  }

  // One-event page JS for a target that needs no guard: a Chromium handle with a
  // window hint, a Safari handle (the page checks its own URL hash and stamp
  // first), or the default target when the topmost browser is Chromium or Safari.
  // Returns {v}, or null (only when the script cannot have run) for the full
  // resolve path.
  // `at`, if given, gets the tab's window (app, kind, win, w, winId) and `run`,
  // which sends more page JS the same way.
  function quickExec(want, js, at) {
    want = want || {};
    if (want.windowId != null || want.tabIndex != null) return null;
    if (want.tabId != null) {
      const h = parseHandle(want.tabId);
      if (!h) return null;
      if (KIND[h.app] === "safari") {
        const m = /^(\d+)\.(\d+)\.(.+)$/.exec(h.raw);
        if (!m || !alive("Safari", procs())) return null;
        // A page stamped under another handle, or (for a handle that has stamped
        // before) not stamped at all, is left to pickRun, which sees the other candidates.
        const guard = function (s, mode) { return stampGuard(s, m[3], ours(want, h.raw), h.raw, mode, want.foreign); };
        const win = app("Safari").windows.byId(Number(m[1])), tab = win.tabs[Number(m[2])];
        const w = lateWrap(js);
        let v;
        try { v = app("Safari").doJavaScript(guard(w, want.own ? "ours" : "any"), { in: tab }); }
        catch (e) { if (e && e.errorNumber === -1712) throw e; return null; }
        if (v === WRONG_TAB || v === UNSTAMPED) return null;
        noted(h.raw, h.raw);
        if (at) Object.assign(at, { app: "Safari", kind: "safari", win: win, winId: m[1], run: lateRun(function (s) {
          const r = app("Safari").doJavaScript(guard(s, "ours"), { in: tab });
          if (r === WRONG_TAB || r === UNSTAMPED) throw staleError(want.tabId);
          return r;
        }) });
        return { v: w === js ? v : lateOut(v) };
      }
      const hn = hints[want.tabId];
      if (KIND[h.app] !== "chrome" || !hn || !alive(h.app, procs())) return null;
      const win = app(h.app).windows[hn.w], tab = win.tabs.byId(hn.id);
      const w = lateWrap(js);
      let v;
      try { v = tab.execute({ javascript: w }); }
      catch (e) { if (noSuchObject(e)) { delete hints[want.tabId]; return null; } throw e; }
      if (at) Object.assign(at, { app: h.app, kind: "chrome", win: win, w: hn.w, tabId: hn.id, run: lateRun(function (s) { return tab.execute({ javascript: s }); }) });
      return { v: w === js ? v : lateOut(v) };
    }
    if (want.app != null) return null;
    const top = procs().z[0], kind = KIND[top];
    if (!top || (kind !== "chrome" && kind !== "safari") || ownedIds(top)) return null;
    const win = app(top).windows[0];
    const send = kind === "chrome"
      ? function (s) { return win.activeTab.execute({ javascript: s }); }
      : function (s) { return app(top).doJavaScript(s, { in: win.currentTab }); };
    if (at) Object.assign(at, { app: top, kind: kind, win: win, w: 0, run: lateRun(send) });
    const w = lateWrap(js);
    let v;
    try {
      v = send(w);
    } catch (e) {
      if (noSuchObject(e) || (kind === "safari" && !(e && e.errorNumber === -1712))) return null;
      throw e;
    }
    return { v: w === js ? v : lateOut(v) };
  }

  // exec with an Apple Event timeout of `secs`. Chrome never replies to an
  // execute that lands while a navigation is replacing the document, and JXA
  // commands take no timeout, so a plain execute then blocks for the 2-minute
  // Apple Event default. AppleScript's `with timeout` bounds the wait; the
  // abandoned reply is harmless. Only Chrome tabs pinned by id take this path.
  // The error Ref is never read: after a timeout it can hold a freed
  // dictionary, and reading it segfaults osascript.
  // navigate's page JS answers in tens of ms; a dropped reply costs at most this.
  const NAV_EXEC_SECS = 0.5;
  // Schemes of Chromium browsers' own pages (new tab, settings, devtools).
  const BROWSER_PAGE = /^(chrome|chrome-untrusted|chrome-search|devtools|edge|brave|vivaldi|helium|opera):/i;
  // The only urls the runtime hands a browser, checked before any Apple Event
  // for callers that skip Node's checkUrl.
  const loadable = function (tool, u) {
    if (typeof u === "string" && /^(https?:\/\/|file:\/\/|about:blank$)/i.test(u)) return;
    const m = typeof u === "string" ? /^([a-z][a-z0-9+.-]*):/i.exec(u) : null;
    throw new Error("bad_url: " + tool + " takes an absolute http(s) or file URL, or about:blank; got " + (typeof u !== "string" ? "a " + typeof u : m ? m[1].toLowerCase() : "no scheme"));
  };
  // How long navigate holds page JS while the tab reports loading.
  const NAV_GATE_MS = 2000;
  // navigate's gate and commit poll keep their rate for NAV_FAST_MS of the call,
  // where most loads land, then double each round up to NAV_POLL_MAX seconds: a
  // slow load is seen at most that late, and a 15s timeout costs tens of reads.
  const NAV_FAST_MS = 1000, NAV_POLL_MAX = 0.4;
  const ERR_SETTLE_MS = 500;
  // A poll's page JS answers in tens of ms, or seconds on a loaded machine; a reply
  // dropped mid-navigation costs at most this.
  const POLL_EXEC_SECS = 2;
  // Where fill {fields}' re-read script takes the token its write answered with.
  const FR_TOK = '"@perch_fr_tok@"';
  // Where eval_js {world:"main"}'s read takes the offset to read from, and how
  // long reading a long result's parts may run past the call's timeout.
  const MW_OFF = '"@perch_off@"', MW_READ_MS = 60000;
  // A wait polls every 50ms for its first 3s, then pauses 5% of the time waited, at
  // most 1s: a job of minutes costs about one Apple Event a second, not 20, and its
  // result is seen at most 5% late. A background tab's timers run about once a
  // second anyway.
  const pace = function (waited) { return waited < 3000 ? 50 : Math.min(1000, Math.round(waited / 20)); };
  const MW_BLOCKED = {
    csp: "its Content-Security-Policy blocks inline scripts",
    tt: "its Trusted Types policy (require-trusted-types-for 'script') blocks injected scripts",
    xml: "it isn't an HTML document",
  };
  const asQuote = function (s) { return '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"'; };
  const NO_REPLY = "timeout: " + HANG.noReply;
  const isNoReply = function (e) { return !!e && e.message.indexOf(NO_REPLY) === 0; };
  // NSAppleScript compiles on its first run, which live costs about as much as
  // the execute itself, so each (browser, tab, window) gets one compiled handler
  // taking the JS and the timeout as parameters, kept across calls. A few
  // entries cover a session's tabs; the cache starts over past AS_CACHE_MAX.
  const AS_CACHE_MAX = 32;
  let asScripts = {}, asCount = 0;
  function asScript(app, tabId, win) {
    const key = app + "\n" + tabId + "\n" + win;
    if (asScripts[key]) return asScripts[key];
    if (++asCount > AS_CACHE_MAX) { asScripts = {}; asCount = 1; }
    // No tabId: the window's active tab, as the untargeted plain path runs page JS.
    const src = "on perch_exec(js, ms)\nwith timeout of (ms / 1000) seconds\ntell application " + asQuote(app) +
      " to execute " + (tabId == null ? "active tab" : "tab id " + asQuote(tabId)) + " of " + win + " javascript js\nend timeout\nend perch_exec";
    const s = $.NSAppleScript.alloc.initWithSource(src);
    if (!s.compileAndReturnError(Ref())) return null;
    return (asScripts[key] = s);
  }
  // A subroutine Apple Event ('ascr'/'psbr') calling perch_exec with {js, ms};
  // 'snam' names the handler and '----' holds the arguments.
  function asCall(js, ms) {
    const D = $.NSAppleEventDescriptor;
    const ev = D.appleEventWithEventClassEventIDTargetDescriptorReturnIDTransactionID(0x61736372, 0x70736272, D.nullDescriptor, -1, 0);
    ev.setParamDescriptorForKeyword(D.descriptorWithString("perch_exec"), 0x736e616d);
    const args = D.listDescriptor;
    args.insertDescriptorAtIndex(D.descriptorWithString(js), 1);
    args.insertDescriptorAtIndex(D.descriptorWithInt32(ms), 2);
    ev.setParamDescriptorForKeyword(args, 0x2d2d2d2d);
    return ev;
  }
  // `win` is an AppleScript window specifier.
  function asExecute(t, js, secs, win) {
    const w = lateWrap(js);
    const s = asScript(t.app, t.tabId, win);
    if (!s) throw new Error("page JS failed");
    const start = Date.now();
    const d = s.executeAppleEventError(asCall(w, Math.round(secs * 1000)), Ref());
    if (d.isNil()) throw new Error(Date.now() - start >= secs * 900 ? NO_REPLY + secs + "s; the page may be navigating; retry" : "page JS failed");
    const v = ObjC.unwrap(d.stringValue);
    return w === js ? v : lateOut(v);
  }
  // AppleScript's `tell application "Name"` may reach another instance of the
  // browser (another tool's headless copy), while JXA's Application(name) reaches
  // the user's. With several running, the bounded path is off and page JS takes
  // the plain one. One ObjC read per call, no Apple Event.
  function soleInstance(t) {
    if (t.solo == null) {
      // Fails closed: a count that can't be read takes the plain path.
      t.solo = false;
      try { appKit(); t.solo = Number($.NSRunningApplication.runningApplicationsWithBundleIdentifier(BUNDLE[t.app]).count) <= 1; } catch (e) {}
    }
    return t.solo;
  }
  // The window goes by the position the call found the tab at (`window N` is
  // JXA's windows[N-1]), which costs no window id read. The tab id pins the tab,
  // so a window moved since makes the execute miss, never land elsewhere: a fast
  // failure with the tab no longer at that position never ran, so the tab is
  // found again, its window pinned by id, and the script sent there once.
  function execWithin(t, js, secs) {
    if (t.kind !== "chrome" || t.tabId == null || !soleInstance(t)) return exec(t, js);
    if (t.winId == null && t.w == null) t.winId = t.win.id();
    try { return asExecute(t, js, secs, namedWindow(t)); }
    catch (e) {
      let moved = false;
      if (t.winId == null && !isNoReply(e) && !held(e)) { try { moved = !inNamedWindow(t); } catch (x) {} }
      if (!moved) throw e;
    }
    const r = resolve({ tabId: handle(t.app, t.tabId) });
    Object.assign(t, r, { lazy: null, front: null });
    t.winId = t.win.id();
    return asExecute(t, js, secs, namedWindow(t));
  }
  // execWithin for polls and the reads after them, one Apple Event like exec: with
  // no window id at hand the window goes by position (`window N` is JXA's
  // windows[N-1], the window the plain path's specifier names). A fast failure (a
  // raised window moved the tab's window, JS from Apple Events off) takes the
  // plain path, which re-finds a moved tab and reports the real error.
  // A front target names the window's active tab, as the plain path's specifier does.
  const pinned = function (t) { return t.kind === "chrome" && (t.tabId != null || !!t.front) && (t.winId != null || t.w != null) && soleInstance(t); };
  const namedWindow = function (t) { return t.winId != null ? "window id " + asQuote(t.winId) : "window " + (t.w + 1); };
  function pollExec(t, js, secs) {
    if (!pinned(t)) return exec(t, js);
    try { return asExecute(t, js, secs, namedWindow(t)); }
    catch (e) { if (isNoReply(e) || held(e)) throw e; }
    return exec(t, js);
  }
  // pollExec for quickExec's Chromium tab (`at`, sole instance): by id, or the
  // window's active tab when untargeted. A fast failure takes the plain path.
  function boundedAt(at, js) {
    try { return asExecute(at, js, POLL_EXEC_SECS, "window " + (at.w + 1)); }
    catch (e) { if (isNoReply(e) || held(e)) throw e; }
    return at.run(js);
  }
  // A one-shot read, sent once more with twice the cap after a dropped reply: it
  // is read-only, and after a navigation drop the new document answers at once.
  function readExec(t, js) {
    let r;
    try { r = pollExec(t, js, POLL_EXEC_SECS); }
    catch (e) { if (!isNoReply(e)) throw e; r = pollExec(t, js, 2 * POLL_EXEC_SECS); }
    return JSON.parse(String(r));
  }
  // A step with side effects (opening, typing, pressing) is never sent twice: a
  // dropped reply may mean it ran and the page is leaving.
  const MAY_HAVE_RUN = "; it may have run, and the page may be navigating; retry after checking the page";
  const NAV_SPLIT = "; don't await across a click that navigates: click, then wait {url} or wait {quiet}, then read in a new call";
  // A step may run long synchronously (a click handler, a picker opening), and a
  // loaded machine answers late; a step's dropped reply costs at most this.
  const STEP_EXEC_SECS = 5;
  // Reads that follow a `tool` step which ran: their dropped reply must not read as
  // "retry", which would repeat the step.
  function afterStep(tool, f) {
    try { return f(); } catch (e) {
      if (!isNoReply(e) || e.message.indexOf(MAY_HAVE_RUN) >= 0) throw e;
      throw new Error("timeout: the " + tool + HANG.ranNoReply + "; the page may be navigating; don't " + tool + " again, check the page");
    }
  }
  // pollExec for steps. A fast failure's error is never read (see asExecute), so the
  // step is resent on the plain path only when that failure proves it never ran:
  // the tab is not in the window named (a raised window moved it), or page JS is
  // off, which the plain probe reports as its own error. Anything else may have run.
  function stepExec(t, js, secs) {
    if (!pinned(t)) return exec(t, js);
    try { return asExecute(t, js, secs, namedWindow(t)); }
    catch (e) { if (held(e)) throw e; if (isNoReply(e)) throw new Error(NO_REPLY + secs + "s" + MAY_HAVE_RUN); }
    if (!inNamedWindow(t)) return exec(t, js);
    exec(t, "1");
    throw new Error("timeout: " + HANG.failed + MAY_HAVE_RUN);
  }
  function inNamedWindow(t) {
    const w = t.winId != null ? app(t.app).windows.byId(t.winId) : app(t.app).windows[t.w];
    try { w.tabs.byId(t.tabId).id(); return true; } catch (e) { if (noSuchObject(e)) return false; throw e; }
  }
  const stepRead = function (t, js, secs) { return JSON.parse(String(stepExec(t, js, secs || STEP_EXEC_SECS))); };

  function pollValue(r) {
    try { return r != null && r !== "" ? JSON.parse(String(r)) : null; } catch (e) { return null; }
  }
  // Re-runs `js` (which returns a JSON string) until it yields non-null/non-false.
  // A failed run counts as not yet, except a closed tab. A dropped reply doubles
  // the next run's cap, so a slow read still answers while a navigation costs
  // one POLL_EXEC_SECS. `step`: `js` has side effects, so a dropped reply ends it.
  // `done(v)`, if given, decides instead and sees every run, a failed one as null.
  // `start` (default now) is when the caller's clock began: the deadline is
  // start + timeout, and the first run happens even if setup already spent it.
  // `js` may be a function giving each run's script, and `interval` one giving
  // the pause after a run from the time waited so far.
  function poll(t, js, timeout, interval, step, done, start) {
    if (start == null) start = Date.now();
    const deadline = start + timeout;
    let cap = POLL_EXEC_SECS, silent = false, answered = null;
    pollSilent = false;
    for (;;) {
      let v = null;
      silent = false;
      // A step run gets the full cap even near the deadline: cutting it short would
      // turn a pick that answered null in time into "may have run".
      const secs = step ? STEP_EXEC_SECS : Math.max(0.1, Math.min(cap, (deadline - Date.now()) / 1000));
      const src = typeof js === "function" ? js() : js;
      try { v = pollValue(step ? stepExec(t, src, secs) : pollExec(t, src, secs)); } catch (e) {
        if (isStale(e) || held(e) || (step && isNoReply(e))) throw e;
        if (isNoReply(e)) { cap *= 2; silent = true; }
      }
      if (!silent) answered = Date.now();
      if (done ? done(v) : v !== null && v !== false) return { value: v, waited: Date.now() - start };
      const left = deadline - Date.now();
      if (left > 0) delay(Math.min(typeof interval === "function" ? interval(Date.now() - start) : interval, left) / 1000);
      if (Date.now() >= deadline) { pollSilent = silent && (answered == null || Date.now() - answered >= SILENT_MS); return null; }
    }
  }
  // Whether the last poll ran out with the page unanswered since it began, or for
  // SILENT_MS: the page may be blocked (a dialog), not merely not there yet. Node
  // probes for a dialog then. One lost reply after answered runs is load, not a hang.
  let pollSilent = false;
  const SILENT_MS = 1000;
  const UNANSWERED = HANG.unanswered;
  const ranOut = function (msg) { return new Error(msg + (pollSilent ? UNANSWERED : "")); };
  // A timed-out wait {expression}'s last answer: what it threw, or a falsy value
  // other than false (the plain "not yet").
  function lastSeen(v) {
    if (!v) return "";
    if (v.x != null) return "; the expression threw " + v.x;
    return v.n === false ? "" : "; last value: " + JSON.stringify(v.n);
  }


  // Window geometry plus the pid and CGWindowID that screencapture -l and CGEvent
  // routing need. Chromium and Safari answer bounds() (Chromium fails position(), and a
  // failed read costs a full Apple Event); a window whose bounds can't be read is
  // matched to its own CG entry by title. AppleScript reports inner-content bounds while CG
  // includes the titlebar, so the closest CG entry wins, if it is close enough:
  // only y and h may differ by the titlebar and toolbar. A minimized window has no
  // entry, and the nearest one is then another window.
  function ids(t) {
    if (t.P.dupe && t.P.dupe[t.app]) throw new Error(TWINS);
    let geom = null;
    try { const b = t.win.bounds(); geom = { x: b.x, y: b.y, w: b.width, h: b.height }; } catch (e) {}
    const cands = t.P.wins[t.app] || [];
    let best = null, tied = [];
    if (geom) {
      const score = function (c) { return Math.abs(c.x - geom.x) + Math.abs(c.y - geom.y) + Math.abs(c.w - geom.w) + Math.abs(c.h - geom.h); };
      let bestScore = Infinity;
      cands.forEach(function (c) { if (score(c) < bestScore) { bestScore = score(c); best = c; } });
      // Another entry about as close: geometry can't say which CGWindowID is ours.
      tied = cands.filter(function (c) { return score(c) <= bestScore + 2; });
      if (best && (Math.abs(best.x - geom.x) > 4 || Math.abs(best.w - geom.w) > 4 || Math.abs(best.y - geom.y) > 120 || Math.abs(best.h - geom.h) > 120)) { best = null; tied = []; }
    } else {
      best = byTitle(t, cands);
      if (best) geom = { x: best.x, y: best.y, w: best.w, h: best.h };
    }
    if (!geom) throw new Error(OFFSCREEN);
    const I = {
      geom: geom,
      pid: t.P.pid[t.app] == null ? null : t.P.pid[t.app],
      windowNumber: best ? best.wid : null,
      cgBounds: best ? { x: best.x, y: best.y, w: best.w, h: best.h } : null,
    };
    if (tied.length > 1) { I.ambiguous = true; I.tied = tied; }
    return I;
  }

  // Input and frame reads need the one window that is ours; screenshots refuse
  // too, unless Accessibility names the window (axNamed).
  function ownWindow(I) {
    if (I.windowNumber == null) throw new Error(OFFSCREEN);
    if (I.ambiguous) throw new Error(AMBIGUOUS);
    const r = I.cgBounds || I.geom;
    if (!onAnyScreen(r) && !onOwnLoft(r)) throw new Error("window_offscreen: the browser window is outside every screen (at " + Math.round(r.x) + "," + Math.round(r.y) + "); move it onto a screen");
    return I;
  }
  // A window dragged off every display keeps its CG entry, but nothing there can
  // be hit or focused. Any overlap counts: a window partly above the screen still
  // takes input on its visible part. NSScreen frames are bottom-left based, from
  // the main (first) screen; CG's are top-left. An unreadable frame never refuses.
  function onAnyScreen(r) {
    try {
      appKit();
      const s = $.NSScreen.screens, n = Number(s.count);
      if (!n) return true;
      const mainH = s.objectAtIndex(0).frame.size.height;
      for (let i = 0; i < n; i++) {
        const f = s.objectAtIndex(i).frame, x = f.origin.x, y = mainH - f.origin.y - f.size.height;
        if (r.x < x + f.size.width && r.x + r.w > x && r.y < y + f.size.height && r.y + r.h > y) return true;
      }
      return false;
    } catch (e) { return true; }
  }

  // Whether the user can see a window at r ({x, y, width, height}, CG coordinates):
  // its center on one of their screens and on no loft (a.lofts: every loft's
  // display). An unreadable screen list never refuses.
  function userSees(r, lofts) {
    const c = { x: r.x, y: r.y, w: r.width, h: r.height };
    if (displayRects(lofts).some(function (R) { return centerIn(R, c); })) return false;
    try {
      appKit();
      const s = $.NSScreen.screens, n = Number(s.count);
      if (!n) return true;
      const mainH = s.objectAtIndex(0).frame.size.height;
      for (let i = 0; i < n; i++) {
        const f = s.objectAtIndex(i).frame;
        if (centerIn({ x: f.origin.x, y: mainH - f.origin.y - f.size.height, w: f.size.width, h: f.size.height }, c)) return true;
      }
      return false;
    } catch (e) { return true; }
  }
  // The main screen's frame, where a window handed to the user goes.
  function mainScreen() {
    try { appKit(); const f = $.NSScreen.screens.objectAtIndex(0).frame; return { x: 0, y: 0, w: Number(f.size.width), h: Number(f.size.height) }; } catch (e) { return null; }
  }

  // NSScreen leaves out loft's display, yet a window on it takes posted input
  // like any other; only the lofts perch made windows on count, at their live
  // bounds (live: a loft made beside another moved after the window was placed).
  function onOwnLoft(r) {
    return ((loftOwn && loftOwn.displays) || []).some(function (d) {
      try { return centerIn(loftRect({ displayId: d }), r); } catch (e) { return false; }
    });
  }

  // A window with no readable bounds is matched to a CG entry by title.
  // Both lists run front to back, so same-titled windows pair up in order, but
  // only while each of them is on screen (a minimized one has no entry). CG titles
  // are empty without the Screen Recording grant; then every window must be.
  // t.win is windows[t.w], so one bulk name read covers the target and the rest.
  function byTitle(t, cands) {
    try {
      const names = app(t.app).windows.name(), name = names[t.w];
      const count = function (list, n) { return list.filter(function (x) { return x === n; }).length; };
      if (name && count(cands.map(function (c) { return c.name; }), name) === count(names, name)) {
        return cands.filter(function (c) { return c.name === name; })[count(names.slice(0, t.w), name)];
      }
      return names.length === cands.length ? cands[t.w] || null : null;
    } catch (e) { return null; }
  }

  // Only the active tab of a window is rendered. Never switch tabs implicitly:
  // that can put Chrome's window into focus even without app.activate().
  function shotTarget(a) {
    const t = resolve(a.target, false, !a.raise);
    if (a.raise) { focus(t); delay(0.25); t.P = procs(); }
    else if (a.target && (a.target.tabIndex != null || a.target.tabId != null) && !isActive(t)) {
      throw new Error(notVisible("a background screenshot") + ", or pass raise:true");
    }
    const I = ids(t);
    if (I.windowNumber == null && !a.clip && !a.noSky && minimizedWindow(t, I)) {
      I.warning = "the window is not on screen (minimized, hidden, on another Space or locked): the image is the last frame the window server holds for it, not a live render";
    }
    if (I.windowNumber == null) throw new Error(offscreenMsg(t, I));
    if (I.ambiguous) axNamed(t, I);
    return { t: t, I: I };
  }
  // A minimized window has no on-screen CG entry, so no CGWindowID from procs().
  // Accessibility still lists it (AXMinimized) with the id: the one minimized AX
  // window framed like the target's, among those titled like it. The browser's pid
  // is read from the running apps, as it has no on-screen window either. None or
  // several, no Accessibility grant, or two instances: not found, I is untouched.
  function minimizedWindow(t, I) {
    try {
      if (!I.geom) return false;
      const pid = I.pid != null ? I.pid : regularPid(t.app);
      if (pid == null) return false;
      const wid = minimizedByAx(t, I, pid) || minimizedByCg(t, I, pid);
      if (wid == null) return false;
      I.pid = pid;
      I.windowNumber = wid;
      I.minimized = true;
      return true;
    } catch (e) { return false; }
  }
  const nearGeom = function (f, g) { return Math.abs(f.x - g.x) <= 4 && Math.abs(f.w - g.w) <= 4 && Math.abs(f.y - g.y) <= 120 && Math.abs(f.h - g.h) <= 120; };
  // One of several look-alikes, by the tab's window title: AppleScript's name is
  // the page title, Accessibility's and CG's may carry the app name after it.
  function titled(t, list, title, orUntitled) {
    const name = String(t.win.name() || "");
    return list.filter(function (w) { const x = title(w); return x === name || x.indexOf(name + ": ") === 0 || (orUntitled && !x); });
  }
  function byWindowTitle(t, list, title) {
    const hit = titled(t, list, title, false);
    return hit.length === 1 ? hit[0] : null;
  }
  // The id Accessibility reports for the one minimized AX window framed like the
  // target's. Null when Accessibility is off or redacted (a locked screen lists
  // windows with no AXMinimized and no id), or the window can't be told apart.
  function minimizedByAx(t, I, pid) {
    ObjC.import("ApplicationServices");
    if (!$.AXIsProcessTrusted()) return null;
    const ax = axInit();
    const near = ax.list(ax.attr($.AXUIElementCreateApplication(pid), "AXWindows")).filter(function (w) {
      const f = ax.frame(w), m = ax.attr(w, "AXMinimized");
      return !!f && m != null && ObjC.unwrap(m) === true && nearGeom(f, I.geom);
    });
    const hit = near.length > 1 ? byWindowTitle(t, near, function (w) { return ax.str(w, "AXTitle"); }) : near[0];
    return hit ? ax.wid(hit) : null;
  }
  // The same through CG's all-windows list (about 50ms, so only after Accessibility
  // found nothing): the pid's off-screen layer-0 windows framed like the target's.
  // Needs the Screen Recording grant for titles when several look alike.
  function minimizedByCg(t, I, pid) {
    let list = [];
    try { list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(0, 0))) || []; } catch (e) { return null; }
    const near = list.filter(function (w) {
      const b = w.kCGWindowBounds || {};
      return w.kCGWindowOwnerPID === pid && w.kCGWindowLayer === 0 && !w.kCGWindowIsOnscreen && b.Width >= 100 && b.Height >= 100
        && nearGeom({ x: b.X, y: b.Y, w: b.Width, h: b.Height }, I.geom);
    });
    // A titled row must carry the tab's title, even when it is the only one; the
    // title is an Apple Event, read only when some row has one.
    if (!near.length) return null;
    const hit = near.some(function (w) { return w.kCGWindowName; }) ? titled(t, near, function (w) { return w.kCGWindowName || ""; }, true) : near;
    return hit.length === 1 ? Number(hit[0].kCGWindowNumber) : null;
  }
  // The pid of the one regular instance of a browser, whether or not it has a
  // window on screen; null for none, or two (a twin can't be told apart).
  function regularPid(name) {
    try {
      appKit();
      const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(BUNDLE[name]), n = Number(apps.count), pids = [];
      for (let i = 0; i < n; i++) {
        const a = apps.objectAtIndex(i);
        if (Number(a.activationPolicy) === 0) pids.push(Number(a.processIdentifier));
      }
      return pids.length === 1 ? pids[0] : null;
    } catch (e) { return null; }
  }
  // window_offscreen, with the cause when the window server knows it: the app is
  // hidden, or the pid has a window on a Space that isn't showing. Read only on
  // this error path, from SkyLight's Space and window queries.
  function offscreenMsg(t, I) {
    try {
      const pid = I && I.pid != null ? I.pid : regularPid(t.app);
      if (pid == null) return OFFSCREEN;
      appKit();
      const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(BUNDLE[t.app]);
      for (let i = 0; i < Number(apps.count); i++) {
        const a = apps.objectAtIndex(i);
        if (Number(a.processIdentifier) === pid && a.isHidden) return "window_offscreen: the browser is hidden (Cmd-H); unhide it";
      }
      if (onOtherSpace(pid)) return "window_offscreen: the browser window is on another Space (or a full-screen one); switch to it";
    } catch (e) {}
    return OFFSCREEN;
  }

  // Tied CG entries (identical frames, say) leave the frame no use, so the
  // window is the one AX window titled like the target's whose CGWindowID is
  // among the tied ones. None, several, or no Accessibility: refused.
  function axNamed(t, I) {
    let trusted = false, name = "";
    try { ObjC.import("ApplicationServices"); trusted = !!$.AXIsProcessTrusted(); } catch (e) {}
    if (trusted && I.pid != null) { try { name = String(t.win.name() || ""); } catch (e) {} }
    if (!name) throw new Error(AMBIGUOUS);
    const ax = axInit(), tiedWid = function (n) { return I.tied.some(function (c) { return c.wid === n; }); };
    const hits = axWindowsAt(I.pid, I.cgBounds || I.geom).filter(function (w) { return w.wid != null && tiedWid(w.wid) && ax.str(w.el, "AXTitle") === name; });
    if (hits.length !== 1) throw new Error(AMBIGUOUS);
    const c = I.tied.filter(function (e) { return e.wid === hits[0].wid; })[0];
    I.windowNumber = c.wid;
    I.cgBounds = { x: c.x, y: c.y, w: c.w, h: c.h };
    delete I.ambiguous;
    delete I.tied;
  }
  function shotGeom(a) { return shotTarget(a).I; }

  // screenshot {ref|selector}: a.clip brings the element into view and measures
  // it, the capture is cut to it, and a.restore puts every scroll position back
  // before the call returns, whatever the capture did. Only the Accessibility
  // page area places the viewport in the window: the page's own screenX and
  // outer size can't tell browser chrome from a docked DevTools or side panel.
  // A refusal carries only its error, none of the window's geometry.
  const SHOT_NO_AX = "screenshot: cropping to an element needs the Accessibility grant to place the page in the window; grant it, or screenshot without ref or selector";
  const SHOT_NO_AREA = "screenshot: Accessibility shows no page area matching this tab's viewport; nothing was captured; screenshot without ref or selector";
  const SHOT_OUTSIDE = "screenshot: the element is outside the visible page even after scrolling it into view; nothing was captured";
  // Without the grant Node's screencapture has the same responsible process and
  // no grant either: its prompt would take the user's key focus mid-call, and a
  // capture could come back as wallpaper or a bare frame.
  const SHOT_NO_GRANT = "screenshot: needs the Screen Recording grant for the app running perch (System Settings > Privacy & Security > Screen Recording; a new grant applies once that app restarts); nothing was captured";
  // A capture with the grant that still gave no usable image (both screencapture runs
  // failed or wrote nothing readable, or the crop or downscale failed).
  const SHOT_NO_CAPTURE = "screenshot: the window capture gave no image; nothing was captured";
  // A window the browser stopped painting (covered, hidden, or too slow) still
  // holds the frame from before the scroll.
  const SHOT_UNPAINTED = "screenshot: the window isn't painting (covered or hidden); show the window or scroll the element into view and call again; nothing was captured";
  // Every page call of a crop is bounded where the tab is pinned (pollExec): the
  // clip and the restore get SHOT_STEP_SECS each, and the clip, the page area and
  // the paint poll together SHOT_BUDGET_MS, past which the crop is refused with
  // a coded timeout, so a page or browser that stops answering costs seconds, not
  // the lane's timeout, and the restore still runs.
  const SHOT_BUDGET_MS = 3000, SHOT_STEP_SECS = 1, SHOT_READ_SECS = 0.5;
  const SHOT_LEFT = "; the scroll may be left moved (its restore got no answer)";
  const SHOT_TAKEN = "screenshot: another perch call on this tab took over this screenshot's scroll record, so the image may not show the element; nothing was captured";
  const shotTimeout = function (secs, note) { return new Error("timeout: screenshot: " + HANG.noReply + secs + "s; nothing was captured" + note); };
  // After a scroll, a.painted is polled until the page has run two animation
  // frames, the second after the scroll's frame was painted, on this call's own
  // record (its token). Frames still missing when the page's timer fired (the
  // record reads late), another call's record, or none: unproven. A page that
  // stops answering: null, for the coded timeout.
  const SHOT_POLLS = 6;
  function shotPainted(t, fn, token, deadline) {
    let answered = false;
    for (let i = 0; i < SHOT_POLLS; i++) {
      delay(0.05);
      const left = deadline - Date.now();
      if (left <= 0) break;
      let p = null;
      try { p = JSON.parse(String(pollExec(t, fn, Math.max(0.1, Math.min(SHOT_READ_SECS, left / 1000))))); }
      catch (e) { if (isStale(e)) throw e; }
      if (!p) continue;
      answered = true;
      if (p.token !== token) return false;
      if (p.painted === true) return true;
      if (p.late === true) return false;
    }
    return answered ? false : null;
  }
  // Runs a.restore, bounded, and says what the caller must add: nothing when
  // this call's record (or, with no token, whatever was recorded) was put back
  // or there was none to put back, else SHOT_LEFT. `seen` gets the reply.
  function shotRestore(t, fn, token, seen) {
    let back = null;
    try { back = JSON.parse(String(pollExec(t, fn, SHOT_STEP_SECS))); } catch (e) {}
    if (seen) seen.back = back;
    if (!back) return SHOT_LEFT;
    if (back.ok !== true) return token == null ? "" : SHOT_LEFT;
    return token == null || back.token === token ? "" : SHOT_LEFT;
  }
  function shotClip(a) {
    const s = shotTarget(a), t = s.t, I = s.I;
    let trusted = false;
    try { ObjC.import("ApplicationServices"); trusted = !!$.AXIsProcessTrusted(); } catch (e) {}
    if (!trusted) return { ok: false, error: SHOT_NO_AX };
    const deadline = Date.now() + SHOT_BUDGET_MS;
    let c;
    // The clip scrolls, so a dropped reply may mean it did: restore, then refuse.
    try { c = JSON.parse(String(pollExec(t, a.clip, SHOT_STEP_SECS))); }
    catch (e) {
      if (!isNoReply(e)) throw e;
      throw shotTimeout(SHOT_STEP_SECS, shotRestore(t, a.restore, null));
    }
    // Every exit short of ok:true put its own scroll back in the page.
    if (!c || c.ok !== true) {
      if (c && c.unpainted) return { ok: false, error: SHOT_UNPAINTED };
      if (!threw(c)) return c;
      // PerchStaleRef stays raw for handleCall, which maps it to the call's ref miss.
      return faultName(c) === "PerchStaleRef" ? c : { ok: false, error: "screenshot: the page script failed on this page (" + faultName(c) + "); nothing was captured" };
    }
    let err = null, refused = null, silent = false, early = null;
    // An element that did not move is captured while Accessibility places it.
    // With the helper up (launched here, so its start overlaps the walk too) the
    // capture waits for the map instead.
    if (!c.moved) { try { if (shotGranted() && !helperUp()) early = startShot(I.windowNumber, "tiff"); } catch (e) {} }
    try {
      const m = shotMap(I, c, deadline);
      if (typeof m === "string") refused = m;
      else {
        const painted = c.moved ? shotPainted(t, a.painted, c.token, deadline) : true;
        if (painted === null) silent = true;
        else if (!painted) refused = SHOT_UNPAINTED;
        else {
          const run = early;
          early = null;
          const cap = capture(I.windowNumber, a.format, a.maxWidth, m, run);
          if (cap.data) Object.assign(I, { data: cap.data, image: cap.image, clip: cap.clip });
          else if (cap.noGrant) refused = SHOT_NO_GRANT;
          // Node's screencapture fallback runs after the restore, so it would
          // see the page as it was, not the rect measured after the scroll.
          else if (c.moved) refused = SHOT_NO_CAPTURE;
          else I.map = m;
          I.aim = "ax";
          if (m.clipped || cap.cut) I.clipped = true;
        }
      }
    } catch (e) { err = e; }
    if (early) dropShot(early);
    const seen = {}, left = shotRestore(t, a.restore, c.token, seen);
    if (err && err.message === SHOT_NO_IMAGE) throw new Error(SHOT_NO_IMAGE + left);
    if (err) throw err;
    if (silent) throw shotTimeout(Math.round(SHOT_BUDGET_MS / 1000), left);
    if (refused) return { ok: false, error: refused + left };
    // Another call's record where this one's should be: the scroll under the
    // capture was not provably this call's.
    if (seen.back && seen.back.ok === true && seen.back.token !== c.token) return { ok: false, error: SHOT_TAKEN + left };
    if (left) I.warning = left.slice(2);
    return I;
  }

  // Where the clip's CSS box lands in the capture: pixel = k * (ox + s*v) for a
  // CSS coordinate v, k being capture pixels per window point, (ox, oy) the
  // Accessibility page area's origin in window points and s its points per CSS
  // px (zoom included). The box is the element plus SHOT_MARGIN CSS px, cut at
  // the viewport. A string is the refusal when there is no box or no area.
  const SHOT_MARGIN = 8;
  function shotMap(I, c, until) {
    const r = I.cgBounds || I.geom, g = SHOT_MARGIN;
    const box = { x0: Math.max(0, c.x - g), y0: Math.max(0, c.y - g), x1: Math.min(c.iw, c.x + c.w + g), y1: Math.min(c.ih, c.y + c.h + g) };
    if (!(box.x1 > box.x0 && box.y1 > box.y0)) return SHOT_OUTSIDE;
    const w = axPageArea(I, { iw: c.iw, ih: c.ih }, until);
    if (!w) return SHOT_NO_AREA;
    return { ox: w.x - r.x, oy: w.y - r.y, s: w.scale, box: box, cw: r.w, clipped: c.x < 0 || c.y < 0 || c.x + c.w > c.iw || c.y + c.h > c.ih };
  }
  // A shot map's box in pixels of a W x H capture, kept inside it (cut if it had
  // to be). Node's clipPixels does the same for the screencapture fallback.
  function clipPixels(m, W, H) {
    const k = W / m.cw, px = function (o, v) { return k * (o + m.s * v); };
    const x0 = Math.floor(px(m.ox, m.box.x0) + 1e-6), y0 = Math.floor(px(m.oy, m.box.y0) + 1e-6);
    const x1 = Math.ceil(px(m.ox, m.box.x1) - 1e-6), y1 = Math.ceil(px(m.oy, m.box.y1) - 1e-6);
    const x = Math.max(0, x0), y = Math.max(0, y0);
    return { x: x, y: y, w: Math.min(W, x1) - x, h: Math.min(H, y1) - y, cut: x0 < 0 || y0 < 0 || x1 > W || y1 > H };
  }

  // The window's own pixels, cropped, scaled and encoded here, so a crop happens
  // inside the runtime call that scrolled and restores. CGPreflightScreenCaptureAccess
  // never prompts; without the grant it returns NO_GRANT, which the call refuses
  // (see SHOT_NO_GRANT). With the grant the capture helper (helperShot) takes it
  // first; when it can't, screencapture does, and two of its runs that give no
  // usable image return NO_IMAGE, which Node's screencapture and sips also take
  // over unless the page had to scroll. With a shot map it keeps only the map's
  // box, cut before any downscale. A capture that gives no image in time is a
  // coded timeout, which the crop's restore still follows. `run` is a
  // screencapture startShot already began, which this call then owns; `points`
  // is the window's {w, h}, for a shot with no map.
  const NO_IMAGE = { noImage: true }, NO_GRANT = { noGrant: true };
  function capture(wid, format, maxWidth, map, run, points) {
    let granted = !!run;
    try {
      if (!run) {
        if (!shotGranted()) return NO_GRANT;
        granted = true;
        const until = Date.now() + SHOT_CAPTURE_SECS * 1000;
        const fast = helperShot({ wid: wid, format: format, maxWidth: maxWidth, map: map, noSky: skyOffCall }, until);
        if (fast) return fast;
        run = launchShot({ wid: wid, type: !map && format !== "jpeg" && fitsAsIs(points, maxWidth) ? "png" : "tiff", until: until });
      }
      const src = awaitShot(run);
      if (!src) return NO_IMAGE;
      if (run.type === "png" && !(maxWidth > 0 && Math.max(Number($.CGImageGetWidth(src.CGImage)), Number($.CGImageGetHeight(src.CGImage))) > maxWidth)) {
        const file = $.NSData.dataWithContentsOfFile(run.path);
        if (!file || file.isNil() || !Number(file.length)) return NO_IMAGE;
        return { data: file.base64EncodedStringWithOptions(0).js, image: { w: Number($.CGImageGetWidth(src.CGImage)), h: Number($.CGImageGetHeight(src.CGImage)) } };
      }
      return encodeShot(src.CGImage, format, maxWidth, map);
    } catch (e) {
      if (e && e.message === SHOT_NO_IMAGE) throw e;
      return granted ? NO_IMAGE : NO_GRANT;
    } finally { if (run) dropFile(run.path); }
  }
  // A captured image cut to the map's box (before any downscale), scaled so its
  // long edge is maxWidth when longer, and encoded as PNG or JPEG at 0.8; NO_IMAGE when any
  // step gives nothing.
  function encodeShot(img, format, maxWidth, map) {
    let w = Number($.CGImageGetWidth(img)), h = Number($.CGImageGetHeight(img));
    if (!w || !h) return NO_IMAGE;
    let clip = null;
    if (map) {
      clip = clipPixels(map, w, h);
      if (!(clip.w > 0 && clip.h > 0)) return NO_IMAGE;
      img = $.CGImageCreateWithImageInRect(img, $.CGRectMake(clip.x, clip.y, clip.w, clip.h));
      w = Number($.CGImageGetWidth(img)); h = Number($.CGImageGetHeight(img));
      if (w !== clip.w || h !== clip.h) return NO_IMAGE;
    }
    if (maxWidth > 0 && Math.max(w, h) > maxWidth) {
      const k = maxWidth / Math.max(w, h);
      const sw = Math.max(1, Math.round(w * k)), sh = Math.max(1, Math.round(h * k));
      // kCGImageAlphaPremultipliedLast, kCGInterpolationHigh.
      const ctx = $.CGBitmapContextCreate(null, sw, sh, 8, 0, $.CGImageGetColorSpace(img), 1);
      $.CGContextSetInterpolationQuality(ctx, 3);
      $.CGContextDrawImage(ctx, $.CGRectMake(0, 0, sw, sh), img);
      const small = $.CGBitmapContextCreateImage(ctx);
      // A failed downscale hands the shot to screencapture and sips, which
      // always shrink it, rather than returning one larger than asked.
      if (Number($.CGImageGetWidth(small)) !== sw || Number($.CGImageGetHeight(small)) !== sh) return NO_IMAGE;
      img = small; w = sw; h = sh;
    }
    const rep = $.NSBitmapImageRep.alloc.initWithCGImage(img);
    const data = format === "jpeg"
      ? rep.representationUsingTypeProperties($.NSBitmapImageFileTypeJPEG, $({ NSImageCompressionFactor: 0.8 }))
      : rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $());
    if (!data || !Number(data.length)) return NO_IMAGE;
    const out = { data: data.base64EncodedStringWithOptions(0).js, image: { w: w, h: h } };
    if (clip) { out.clip = { x: clip.x, y: clip.y, w: clip.w, h: clip.h }; if (clip.cut) out.cut = true; }
    return out;
  }

  // The capture helper: a second osascript this runtime launches, running this
  // same runtime's shotHelper, which captures in process with
  // CGWindowListCreateImage (about 15ms for the image against screencapture's
  // 150) and crops, scales and encodes it with encodeShot. That call is proxied
  // through replayd, which serves one live process per executable: while
  // another osascript that has captured is alive, every other osascript's
  // capture waits 30s and gets no image, and the one served stalls as well
  // while another asks. It can't be bounded in the process that makes it (a
  // native call holds the JS lock), so the helper, never the daemon, makes it.
  // Only one perch helper runs per user: it holds an flock on
  // $TMPDIR/perch-capture.lock for its life and registers itself in
  // $TMPDIR/perch-capture.helper as {prefix, pid}. A runtime that finds the
  // lock held sends its shots to the registered helper (another perch
  // server's), whose pid it checks with kill(pid, 0); with none registered
  // alive it uses screencapture and checks again after HELPER_LOCKED_MS. The
  // daemon waits HELPER_WAIT_MS for the reply, then takes screencapture inside
  // the same SHOT_CAPTURE_SECS and leaves the helper off for HELPER_STALL_MS;
  // only the helper's own runtime kills it, never another server's. The helper
  // exits HELPER_IDLE_MS after its last shot, or once its daemon is gone, so
  // it holds replayd only while shots come.
  // Requests and replies are files. `<prefix>.req` is a one-request slot: a
  // client writes its request to its own `.w` file and moves it there, which
  // fails while another client's request waits, so none is ever replaced, and
  // retries until its wait runs out. A request's `until` falls HELPER_GRACE_MS
  // before its client stops waiting: the helper skips a request taken past it
  // and drops a reply finished past it, so a client that gave up finds no
  // reply left behind. The reply is written to `<out>.w` and renamed to `out`,
  // so a file at `out` is always whole. Every file is removed on every path; a
  // request left in a stalled helper's slot is skipped by the helper or
  // removed by its owner.
  const HELPER_WAIT_MS = 1000, HELPER_STALL_MS = 60000, HELPER_LOCKED_MS = 10000, HELPER_GONE_MS = 5000, HELPER_IDLE_MS = 30000, HELPER_GRACE_MS = 20;
  // The helper's poll for a request and for its parent: 10ms costs it about 2.5%
  // of a core while idle, 2ms cost 9%, and a shot waits 5ms more on average.
  const HELPER_POLL_SECS = 0.01;
  // helper: where shots go, this runtime's own ({task, prefix}) or another
  // server's ({pid, prefix}). helperOffCall: this call's noHelper
  // (PERCH_CAPTURE_HELPER=0 in Node). skyOffCall: this call's noSky
  // (PERCH_CAPTURE_SKYLIGHT=0), which keeps a minimized window from being captured.
  let helper = null, helperOff = 0, helperGen = 0, helperSeq = 0, helperOffCall = false, skyOffCall = false, killBound = false;
  const tmpPath = (name) => $.NSTemporaryDirectory().js + name;
  function shotLock() {
    const fm = $.NSFileManager.defaultManager, path = tmpPath("perch-capture.lock");
    if (!fm.fileExistsAtPath(path)) fm.createFileAtPathContentsAttributes(path, $(), $());
    const h = $.NSFileHandle.fileHandleForUpdatingAtPath(path);
    if (!h || h.isNil()) return null;
    ObjC.bindFunction("flock", ["int", ["int", "int"]]);
    // LOCK_EX | LOCK_NB
    if (Number($.flock(h.fileDescriptor, 6)) !== 0) { h.closeFile; return null; }
    return h;
  }
  function pidAlive(pid) {
    if (!killBound) { ObjC.bindFunction("kill", ["int", ["int", "int"]]); killBound = true; }
    return Number($.kill(pid, 0)) === 0;
  }
  const helperAlive = (h) => (h.task ? !!h.task.isRunning : pidAlive(h.pid));
  // The helper another perch server registered, while its pid is alive.
  function hostedHelper() {
    try {
      const text = $.NSString.stringWithContentsOfFileEncodingError(tmpPath("perch-capture.helper"), 4, $());
      if (!text || text.isNil()) return null;
      const r = JSON.parse(text.js);
      if (!r || typeof r.prefix !== "string" || r.prefix.indexOf(tmpPath("perch-")) !== 0 || !(r.pid > 0) || Math.floor(r.pid) !== r.pid) return null;
      return pidAlive(r.pid) ? { pid: r.pid, prefix: r.prefix, answered: false } : null;
    } catch (e) { return null; }
  }
  // Whether a helper can take a shot now: this runtime's, launched if needed
  // while the lock is free, else another server's.
  function helperUp() {
    if (helperOffCall || Date.now() < helperOff) return false;
    if (helper && helperAlive(helper)) return true;
    if (helper) { dropHelper(); }
    const lock = shotLock();
    if (!lock) {
      helper = hostedHelper();
      if (helper) return true;
      helperOff = Date.now() + HELPER_LOCKED_MS;
      return false;
    }
    // LOCK_UN: the helper takes it for itself.
    $.flock(lock.fileDescriptor, 8);
    lock.closeFile;
    const prefix = tmpPath("perch-" + $.NSProcessInfo.processInfo.processIdentifier + "-h" + (++helperGen));
    // A request left under this prefix by an earlier daemon with the same pid.
    dropFile(prefix + ".req");
    const task = $.NSTask.alloc.init;
    task.executableURL = $.NSURL.fileURLWithPath("/usr/bin/osascript");
    task.arguments = $(["-l", "JavaScript", "-e", "(" + jxaRuntime + ")(" + JSON.stringify(BROWSERS) + ", " + JSON.stringify(HANG) + ");__perch.shotHelper(" + JSON.stringify(prefix) + ", " + $.NSProcessInfo.processInfo.processIdentifier + ")"]);
    task.standardInput = $.NSFileHandle.fileHandleWithNullDevice;
    task.standardOutput = $.NSFileHandle.fileHandleWithNullDevice;
    task.standardError = $.NSFileHandle.fileHandleWithNullDevice;
    let launched = false;
    try { launched = !!task.launchAndReturnError($()); } catch (e) {}
    if (!launched) { helperOff = Date.now() + HELPER_LOCKED_MS; return false; }
    helper = { task: task, prefix: prefix, answered: false };
    return true;
  }
  // Forgets the helper; this runtime's own is stopped and its slot cleared.
  function dropHelper() {
    if (helper.task) {
      if (helper.task.isRunning) stopTask(helper.task);
      dropFile(helper.prefix + ".req");
    }
    helper = null;
  }
  // The helper's shot of q ({wid, format, maxWidth, map}), or null when it
  // can't take one or gave no image; screencapture then takes it.
  function helperShot(q, until) {
    let out = null, w = null;
    try {
      if (!helperUp()) return null;
      const h = helper, fm = $.NSFileManager.defaultManager, slot = h.prefix + ".req";
      const me = $.NSProcessInfo.processInfo.processIdentifier + "-" + (++helperSeq);
      const stop = Math.min(until, Date.now() + HELPER_WAIT_MS);
      out = h.prefix + "." + me + ".json";
      w = slot + "." + me + ".w";
      q.out = out;
      q.until = stop - HELPER_GRACE_MS;
      if (!$(JSON.stringify(q)).writeToFileAtomicallyEncodingError(w, false, 4, $())) return null;
      let placed = false;
      for (;;) {
        // The move fails while another client's request holds the slot.
        if (!placed) placed = !!fm.moveItemAtPathToPathError(w, slot, $());
        if (placed && fm.fileExistsAtPath(out)) break;
        if (!helperAlive(h)) {
          // Gone without an answer: the idle exit at the same moment, or a
          // helper that lost the lock or never ran, which is left off a while.
          if (!h.answered) helperOff = Date.now() + HELPER_GONE_MS;
          if (placed && !h.task) takeBack(slot, out);
          dropHelper();
          return null;
        }
        if (Date.now() >= stop) {
          // A request still in the slot has expired, so the helper skips it.
          if (h.task) dropHelper(); else helper = null;
          helperOff = Date.now() + HELPER_STALL_MS;
          return null;
        }
        delay(SHOT_POLL_SECS);
      }
      h.answered = true;
      const text = $.NSString.stringWithContentsOfFileEncodingError(out, 4, $());
      const r = text && !text.isNil() ? JSON.parse(text.js) : null;
      return r && r.data ? r : null;
    } catch (e) {
      return null;
    } finally {
      // `<out>.w` first: a reply the helper renames after this finds no file.
      if (w) dropFile(w);
      if (out) { dropFile(out + ".w"); dropFile(out); }
    }
  }
  // This client's request, out of the slot of a helper that is gone. Nothing
  // else empties that slot, so it can't have become another client's.
  function takeBack(slot, out) {
    try {
      const text = $.NSString.stringWithContentsOfFileEncodingError(slot, 4, $());
      if (text && !text.isNil() && JSON.parse(text.js).out === out) dropFile(slot);
    } catch (e) {}
  }
  // One request, served by the helper: skipped once past q.until, and its
  // reply dropped rather than renamed into place when finished past it.
  function helperServe(q) {
    if (!(Date.now() < q.until)) return;
    let r = NO_IMAGE;
    try {
      // kCGWindowListOptionIncludingWindow, kCGWindowImageBoundsIgnoreFraming (no shadow, as screencapture -o).
      let img = $.CGWindowListCreateImage($.CGRectNull, 8, q.wid, 1);
      // CG answers a window it can't draw (minimized) with an image 0 pixels wide.
      if (!q.noSky && !Number($.CGImageGetWidth(img))) img = skyShot(q.wid) || img;
      r = encodeShot(img, q.format, q.maxWidth, q.map);
    } catch (e) {}
    const w = q.out + ".w";
    if ($(JSON.stringify(r)).writeToFileAtomicallyEncodingError(w, false, 4, $()) && Date.now() < q.until) $.NSFileManager.defaultManager.moveItemAtPathToPathError(w, q.out, $());
    dropFile(w);
  }
  // The helper's own loop (run by the osascript helperUp launches): serves
  // `<prefix>.req` until HELPER_IDLE_MS pass without one or `parent` (the
  // daemon) is gone. It captures, and stays registered, only while it holds
  // the lock.
  function shotHelper(prefix, parent) {
    const lock = shotLock();
    if (!lock) return;
    ObjC.import("CoreGraphics");
    appKit();
    ObjC.bindFunction("getppid", ["int", []]);
    // access(2) costs about half of fileExistsAtPath's bridge per idle poll.
    ObjC.bindFunction("access", ["int", ["char *", "int"]]);
    const req = prefix + ".req", reg = tmpPath("perch-capture.helper");
    const entry = JSON.stringify({ prefix: prefix, pid: $.NSProcessInfo.processInfo.processIdentifier });
    $(entry).writeToFileAtomicallyEncodingError(reg, true, 4, $());
    let last = Date.now();
    try {
      // The parent is read every poll: a helper left behind by a daemon that
      // exited holds the lock, and a new daemon's shots go to screencapture
      // until it is gone.
      while (Date.now() - last < HELPER_IDLE_MS && Number($.getppid()) === parent) {
        if (Number($.access(req, 0)) !== 0) { delay(HELPER_POLL_SECS); continue; }
        let q = null;
        try { q = JSON.parse($.NSString.stringWithContentsOfFileEncodingError(req, 4, $()).js); } catch (e) {}
        dropFile(req);
        if (q && typeof q.out === "string") helperServe(q);
        last = Date.now();
      }
    } finally {
      dropFile(req);
      try {
        const text = $.NSString.stringWithContentsOfFileEncodingError(reg, 4, $());
        if (text && !text.isNil() && text.js === entry) dropFile(reg);
      } catch (e) {}
    }
  }
  function shotGranted() {
    ObjC.import("CoreGraphics");
    appKit();
    ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);
    return !!$.CGPreflightScreenCaptureAccess();
  }
  // Whether a window of `points` {w, h} comes back with no edge longer than
  // maxWidth on the densest screen, so screencapture's own PNG can go back as
  // it is. A wrong guess costs time, never the result: a PNG that turns out
  // larger is scaled.
  function fitsAsIs(points, maxWidth) {
    if (!(maxWidth > 0)) return true;
    let k = 0;
    try {
      const s = $.NSScreen.screens;
      for (let i = 0; i < Number(s.count); i++) k = Math.max(k, Number(s.objectAtIndex(i).backingScaleFactor));
    } catch (e) { return false; }
    const edge = points ? Math.max(points.w, points.h) : 0;
    return k > 0 && edge > 0 && edge * k <= maxWidth;
  }
  // When the capture helper can't take a shot, the screencapture binary does:
  // it exits after each shot, so it never holds replayd's proxy (see the
  // helper), and one that hangs is killed at the capture's deadline,
  // SHOT_CAPTURE_SECS. A run that ends without an image (nonzero exit, a file
  // that won't load or is empty) is run once more inside the same
  // SHOT_CAPTURE_SECS, so the retry never lengthens the worst case; a run
  // killed at the deadline, or one that failed to launch, is not retried.
  // -o leaves out the window shadow, -r the dpi metadata. A shot perch decodes
  // is taken as TIFF, which screencapture writes about 40ms sooner than a PNG
  // it would compress only for perch to decode again.
  const SHOT_CAPTURE_SECS = 3;
  const SHOT_POLL_SECS = 0.002;
  const SHOT_NO_IMAGE = "timeout: screenshot: the window capture gave no image within " + SHOT_CAPTURE_SECS + "s; nothing was captured";
  let shotSeq = 0;
  function startShot(wid, type) {
    return launchShot({ wid: wid, type: type, until: Date.now() + SHOT_CAPTURE_SECS * 1000 });
  }
  // Starts a screencapture run into a new temp file on `run`, keeping its
  // deadline, so a retry shares the first run's.
  function launchShot(run) {
    const path = $.NSTemporaryDirectory().js + "perch-" + $.NSProcessInfo.processInfo.processIdentifier + "-" + (++shotSeq) + "." + run.type;
    const task = $.NSTask.alloc.init;
    task.executableURL = $.NSURL.fileURLWithPath("/usr/sbin/screencapture");
    task.arguments = $(["-l", String(run.wid), "-x", "-o", "-r", "-t", run.type, path]);
    task.standardOutput = $.NSFileHandle.fileHandleWithNullDevice;
    task.standardError = $.NSFileHandle.fileHandleWithNullDevice;
    let launched = false;
    try { launched = !!task.launchAndReturnError($()); } catch (e) {}
    run.task = launched ? task : null;
    run.path = path;
    return run;
  }
  // The run's image, from a second run when the first gave none, or null when
  // neither did (their files removed); a run still going at the deadline is
  // stopped and refused as a coded timeout. After a retry, `run` names the
  // second run and its file.
  function awaitShot(run) {
    const rep = shotImage(run);
    if (rep || !run.task || Date.now() >= run.until) return rep;
    return shotImage(launchShot(run));
  }
  function shotImage(run) {
    const task = run.task;
    if (!task) return null;
    while (task.isRunning) {
      if (Date.now() >= run.until) { stopTask(task); dropFile(run.path); throw new Error(SHOT_NO_IMAGE); }
      delay(SHOT_POLL_SECS);
    }
    const rep = task.terminationStatus === 0 ? $.NSBitmapImageRep.imageRepWithContentsOfFile(run.path) : null;
    const img = rep && !rep.isNil() ? rep.CGImage : null;
    if (!img || !Number($.CGImageGetWidth(img)) || !Number($.CGImageGetHeight(img))) { dropFile(run.path); return null; }
    return rep;
  }
  function dropShot(run) {
    if (run.task && run.task.isRunning) stopTask(run.task);
    dropFile(run.path);
  }
  // SIGTERM, then SIGKILL if it is still running after SHOT_TERM_MS, so no run
  // outlives the call to write its file after dropFile.
  const SHOT_TERM_MS = 200;
  function stopTask(task) {
    task.terminate;
    const until = Date.now() + SHOT_TERM_MS;
    while (task.isRunning && Date.now() < until) delay(0.01);
    if (!task.isRunning) return;
    try { ObjC.bindFunction("kill", ["int", ["int", "int"]]); $.kill(task.processIdentifier, 9); } catch (e) {}
    const hard = Date.now() + SHOT_TERM_MS;
    while (task.isRunning && Date.now() < hard) delay(0.01);
  }
  function dropFile(path) { try { $.NSFileManager.defaultManager.removeItemAtPathError(path, $()); } catch (e) {} }

  function requireAccessibility() {
    ObjC.import("ApplicationServices");
    // Read-only permission check; AXIsProcessTrusted never triggers the grant prompt.
    if (!$.AXIsProcessTrusted()) {
      throw new Error("Accessibility permission required: System Settings > Privacy & Security > Accessibility, enable the app running perch, then retry.");
    }
  }

  // Resolves the target for trusted input: permission, optional foreground, ids.
  function trustedTarget(a, what, resolved) {
    const t = resolved || resolve(a.target, false, !a.raise);
    requireAccessibility();
    if (a.raise) { focus(t); delay(0.2); t.P = procs(); }
    else if (!isActive(t)) throw new Error(what ? notVisible(what) : notVisible("a background trusted click") + ", or pass raise:true");
    const I = ownWindow(ids(t));
    if (a.raise && t.P.front !== t.app) throw new Error("tab_not_visible: raise:true did not bring the browser to the front (another app kept focus); nothing was sent; retry later");
    return { t: t, I: I, background: !a.raise };
  }

  // The explicit raise path uses the HID tap and restores the real cursor.
  // The default route addresses the exact pid/window through SkyLight. Chromium
  // needs the window/gesture fields and an off-screen primer pair; a bare
  // SLEventPostToPid (as in the old --delivery probe) is ignored by its renderer.
  // Field 1 is kCGMouseEventClickState, 2 kCGMouseEventPressure (raw indices:
  // $.kCG* constants aren't reliably bridged).
  function mouse(I, pt, type, state, pressure) {
    const r = I.cgBounds || I.geom;
    if (!(pt.x >= r.x && pt.x < r.x + r.w && pt.y >= r.y && pt.y < r.y + r.h)) {
      throw new Error("point " + Math.round(pt.x) + "," + Math.round(pt.y) + " is outside the target window; nothing was clicked");
    }
    const e = $.CGEventCreateMouseEvent($(), type, $.CGPointMake(pt.x, pt.y), 0);
    $.CGEventSetIntegerValueField(e, 1, state);
    $.CGEventSetDoubleValueField(e, 2, pressure);
    $.CGEventPost(0, e); // kCGHIDEventTap
  }

  function leftClick(I, pt) {
    mouse(I, pt, 1, 1, 1.0); // kCGEventLeftMouseDown
    delay(0.012);
    mouse(I, pt, 2, 1, 0.0); // kCGEventLeftMouseUp
  }

  // The window server's own queries and window capture, bound apart from the
  // event posting below so a missing symbol costs only the feature that needs it.
  // Private SPI: every caller treats a throw or an empty answer as "unknown".
  const SKYLIGHT = "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight";
  let skyLoaded = false, skyConn = 0;
  function skyLoad() {
    if (skyLoaded) return true;
    ObjC.bindFunction("dlopen", ["void *", ["char *", "int"]]);
    if (!$.dlopen(SKYLIGHT, 2)) return false;
    ObjC.bindFunction("SLSMainConnectionID", ["int", []]);
    skyConn = Number($.SLSMainConnectionID());
    skyLoaded = true;
    return true;
  }
  // A uint32 behind a pointer, built with no pointer arithmetic: one byte at a
  // time into NSMutableData at the byte offset the NSRange carries.
  function u32Bytes(n) {
    const data = $.NSMutableData.dataWithLength(4);
    for (let i = 0; i < 4; i++) {
      const one = $.NSMutableData.dataWithLength(1);
      $.memset(one.mutableBytes, Math.floor(n / Math.pow(256, i)) % 256, 1);
      data.replaceBytesInRangeWithBytesLength($.NSMakeRange(i, 1), one.mutableBytes, 1);
    }
    return data;
  }
  // The pixels of a window CGWindowListCreateImage can't draw (a minimized one):
  // the window server's own capture, as yabai and AltTab take it. Options are
  // kCGSWindowCaptureNominalResolution-free: ignore the global clip shape (1<<11,
  // no shadow) and best resolution (1<<8). A CGImage, or null.
  function skyShot(wid) {
    try {
      if (!skyLoad()) return null;
      ObjC.bindFunction("memset", ["void *", ["void *", "int", "unsigned long"]]);
      ObjC.bindFunction("SLSHWCaptureWindowList", ["id", ["int", "void *", "int", "unsigned int"]]);
      const list = $.SLSHWCaptureWindowList(skyConn, u32Bytes(wid).mutableBytes, 1, (1 << 11) | (1 << 8));
      return list && Number(list.count) > 0 ? list.objectAtIndex(0) : null;
    } catch (e) { return null; }
  }
  // Whether the pid owns a window on a Space no display is showing (another
  // desktop, or a full-screen window's own Space).
  function onOtherSpace(pid) {
    try {
      if (!skyLoad()) return false;
      ObjC.bindFunction("SLSCopyManagedDisplaySpaces", ["id", ["int"]]);
      ObjC.bindFunction("SLSCopyWindowsWithOptionsAndTags", ["id", ["int", "int", "id", "int", "void *", "void *"]]);
      ObjC.bindFunction("SLSWindowQueryWindows", ["id", ["int", "id", "int"]]);
      ObjC.bindFunction("SLSWindowQueryResultCopyWindows", ["id", ["id"]]);
      ObjC.bindFunction("SLSWindowIteratorAdvance", ["bool", ["id"]]);
      ObjC.bindFunction("SLSWindowIteratorGetPID", ["int", ["id"]]);
      const shown = {}, hidden = [];
      ObjC.deepUnwrap($.SLSCopyManagedDisplaySpaces(skyConn)).forEach(function (d) {
        shown[d["Current Space"].id64] = true;
        d.Spaces.forEach(function (sp) { if (!shown[sp.id64] && hidden.indexOf(sp.id64) < 0) hidden.push(sp.id64); });
      });
      const away = hidden.filter(function (id) { return !shown[id]; });
      if (!away.length) return false;
      // Both tag sets are empty; options 2 includes windows of apps on all Spaces.
      const zero = $.NSMutableData.dataWithLength(8);
      const wids = ObjC.deepUnwrap($.SLSCopyWindowsWithOptionsAndTags(skyConn, 0, $(away), 2, zero.mutableBytes, zero.mutableBytes));
      if (!wids || !wids.length) return false;
      const rows = $.SLSWindowQueryResultCopyWindows($.SLSWindowQueryWindows(skyConn, $(wids), 0));
      while ($.SLSWindowIteratorAdvance(rows)) if (Number($.SLSWindowIteratorGetPID(rows)) === pid) return true;
      return false;
    } catch (e) { return false; }
  }

  // The pid of the process in front, read fresh: NSWorkspace's answer goes stale
  // in a process with no run loop, as the lanes are. null when unknown.
  let frontBound = false;
  function frontPid() {
    try {
      if (!skyLoad()) return null;
      if (!frontBound) {
        appKit();
        ObjC.bindFunction("_SLPSGetFrontProcess", ["int", ["void *"]]);
        ObjC.bindFunction("GetProcessPID", ["int", ["void *", "int *"]]);
        frontBound = true;
      }
      const psn = $.NSMutableData.dataWithLength(8), pid = Ref();
      if ($._SLPSGetFrontProcess(psn.mutableBytes) !== 0 || $.GetProcessPID(psn.mutableBytes, pid) !== 0) return null;
      return Number(pid[0]) || null;
    } catch (e) { return null; }
  }

  let skyReady = false;
  function skyInit() {
    if (skyReady) return;
    if (!skyLoad()) {
      throw new Error("SkyLight framework unavailable; use raise:true for foreground trusted input");
    }
    ObjC.bindFunction("SLEventPostToPid", ["void", ["int", "void *"]]);
    ObjC.bindFunction("SLEventSetIntegerValueField", ["void", ["void *", "unsigned int", "long long"]]);
    ObjC.bindFunction("CGEventSetWindowLocation", ["void", ["void *", "double", "double"]]);
    skyReady = true;
  }

  function skyMouse(I, pt, type, phase, clickState, group) {
    skyInit();
    if (I.pid == null || I.windowNumber == null) throw new Error("SkyLight target has no pid/window id");
    const e = $.CGEventCreateMouseEvent($.CGEventSourceCreate(1), type, $.CGPointMake(pt.x, pt.y), 0);
    // Command permits delivery to a background window. Release it on mouseup
    // so Chromium emits an ordinary click rather than a Command-click.
    if (type !== 2) $.CGEventSetFlags(e, 0x100000);
    const set = function (field, value) { $.SLEventSetIntegerValueField(e, field, value); };
    set(0, phase); set(1, clickState); set(3, 0); set(7, 3);
    set(40, I.pid); set(51, I.windowNumber); set(58, group);
    set(91, I.windowNumber); set(92, I.windowNumber);
    // This SPI expects the point relative to the target window. Passing the
    // screen point shifts background Chrome clicks by the window's origin.
    const r = I.cgBounds || I.geom;
    const primer = pt === OFF_SCREEN;
    $.CGEventSetWindowLocation(e, primer ? pt.x : pt.x - r.x, primer ? pt.y : pt.y - r.y);
    $.SLEventPostToPid(I.pid, e);
  }

  // The off-screen pair's point, screen and window-relative alike. Far outside
  // any window: at (-1,-1) the pair is on the window's top-left resize corner, and
  // live it dragged a background Canary window to the screen's corner and grew it.
  const OFF_SCREEN = { x: -300000, y: -300000 };
  function skyClick(I, pt) {
    const r = I.cgBounds || I.geom;
    if (!(pt.x >= r.x && pt.x < r.x + r.w && pt.y >= r.y && pt.y < r.y + r.h)) {
      throw new Error("point " + Math.round(pt.x) + "," + Math.round(pt.y) + " is outside the target window; nothing was clicked");
    }
    const group = Date.now() % 1000000000;
    skyMouse(I, pt, 5, 2, 0, group);
    // 0 to 15ms all clicked 70/70 live on Canary; 5ms keeps the primer ordered first.
    delay(0.005);
    skyMouse(I, OFF_SCREEN, 1, 1, 1, group);
    delay(0.001);
    skyMouse(I, OFF_SCREEN, 2, 2, 1, group);
    // 10ms: live on Canary 159, with the click check retrying for 300ms, 780 of
    // 780 background clicks landed at 10ms, 200 of them with this far pair.
    delay(0.01);
    skyMouse(I, pt, 1, 3, 1, group);
    delay(0.001);
    skyMouse(I, pt, 2, 3, 1, group);
  }

  // Whether the login session's screen is locked: IOConsoleUsers in the IO registry
  // gains CGSSessionScreenIsLocked, which CGSessionCopyCurrentDictionary doesn't
  // show to an osascript run from an app. Read through IOKit, no process spawned.
  function sessionLocked() {
    try {
      ObjC.bindFunction("IORegistryGetRootEntry", ["unsigned int", ["unsigned int"]]);
      ObjC.bindFunction("IORegistryEntryCreateCFProperty", ["id", ["unsigned int", "id", "void *", "unsigned int"]]);
      const users = ObjC.deepUnwrap($.IORegistryEntryCreateCFProperty($.IORegistryGetRootEntry(0), $("IOConsoleUsers"), $(), 0)) || [];
      return users.some(function (u) { return !!u && u.CGSSessionScreenIsLocked === true; });
    } catch (e) { return false; }
  }
  // Whether the main display is asleep (a locked, idle Mac): no window is
  // composited then, so no capture or measured click can work.
  function displayAsleep() {
    try { ObjC.import("CoreGraphics"); return Number($.CGDisplayIsAsleep($.CGMainDisplayID())) === 1; } catch (e) { return false; }
  }

  // A background click can still bring the browser forward (the page's
  // window.focus(), a native popup, a file chooser). Putting it back would take
  // focus, so the result says so instead, for one procs() read.
  const FRONTED = "the click brought the browser to the front";
  function frontWarn(T, out) {
    if (!T.background || T.t.P.front === T.t.app || procs().front !== T.t.app) return out;
    out.warning = out.warning ? out.warning + "; " + FRONTED : FRONTED;
    return out;
  }

  // What a.check read after a click. A trusted mousedown can reach the page after
  // the 50ms already waited (1 raised click in 5 live), so with a.wait the page
  // is asked again every 25ms, for 300ms, before a.check takes its answer.
  function clickCheck(T, a) {
    const r = a.wait ? poll(T.t, a.wait, 300, 25) : null;
    return r ? r.value : readExec(T.t, a.check);
  }
  // Whether a check's answer came from the recorder its probe took (rec, the
  // probe's token); the token is dropped from the answer. A check with no
  // recorder at all read a new document, which is the caller's to report.
  const TRUSTED_TAKEN = "the press was sent, but another perch call on this tab took over its recorder; the outcome is not verified";
  function recOwn(check, rec) {
    if (!check || typeof check !== "object" || threw(check)) return true;
    const r = check.rec;
    delete check.rec;
    return rec == null || r == null || r === rec;
  }

  // A key pair addressed to the browser pid only: no window fields, no Command
  // flag. The Unicode string goes on both events, as AppKit's own key events carry it.
  function skyKey(I, vk, uni, flags) {
    skyInit();
    if (I.pid == null) throw new Error("SkyLight target has no pid");
    ObjC.bindFunction("CGEventKeyboardSetUnicodeString", ["void", ["void *", "unsigned long", "void *"]]);
    const data = $(uni).dataUsingEncoding(0x94000100); // NSUTF16LittleEndianStringEncoding
    [true, false].forEach(function (down) {
      if (!down) delay(0.01);
      const e = $.CGEventCreateKeyboardEvent($.CGEventSourceCreate(1), vk, down);
      $.CGEventKeyboardSetUnicodeString(e, uni.length, data.bytes);
      $.CGEventSetFlags(e, flags & ~0x100000);
      $.SLEventPostToPid(I.pid, e);
    });
  }

  // skyKey has no window routing: the browser hands the key to its key window's
  // focused element. So a press goes ahead only when Accessibility (no Apple
  // Events) shows that window is the target's, as the one CG entry of the pid
  // with its frame, and the focused element sits inside the page's own web area,
  // not the toolbar, a popup, a side panel or a child window. Returns why not, or null.
  function keyFocusMiss(I, P, probe) {
    const ax = axInit(), app = $.AXUIElementCreateApplication(I.pid);
    const win = ax.attr(app, "AXFocusedWindow"), wf = win && ax.frame(win);
    const near = function (a, b, d) { return Math.abs(a.x - b.x) <= d && Math.abs(a.y - b.y) <= d && Math.abs(a.w - b.w) <= d && Math.abs(a.h - b.h) <= d; };
    const same = wf ? (P.byPid[I.pid] || []).filter(function (c) { return near(c, wf, 4); }) : [];
    if (same.length !== 1 || same[0].wid !== I.windowNumber) {
      if (findPanel(ax, I)) return "a file chooser has the keyboard; " + CHOOSER_NEXT;
      return "another browser window has the keyboard (or it can't be told apart); click {trusted:true, raise:true} on the page first";
    }
    const area = axPageArea(I, probe), af = area && ax.frame(area.el);
    let el = af ? ax.attr(app, "AXFocusedUIElement") : null;
    // Safari in the background names no focused element while its web view has
    // the keyboard (live: it does name the address bar). Then nothing outside the
    // window's web areas may claim focus; the page's arm refuses a frame.
    if (af && el == null && !chromeFocused(ax, win)) return null;
    // The first web area up must be the page's: one below it is an embedded frame's
    // (a captcha, a sign-in widget), where a key must not go.
    let framed = false;
    for (let i = 0; el && i < 64; i++, el = ax.attr(el, "AXParent")) {
      if (ax.str(el, "AXRole") !== "AXWebArea") continue;
      const f = ax.frame(el);
      if (f && near(f, af, 1)) return framed ? "focus is inside an embedded frame; frames take only click {trusted:true}" : null;
      framed = true;
    }
    return "the browser's keyboard focus is outside the page (toolbar, popup or panel); a background trusted click on the page first moves it back";
  }

  // Whether an element of the window outside its web areas reports AXFocused;
  // a tree too big to walk counts as focused.
  function chromeFocused(ax, win) {
    const queue = [win];
    for (let seen = 0; queue.length; seen++) {
      if (seen > 400) return true;
      const el = queue.shift(), f = ax.attr(el, "AXFocused");
      if (f != null && ObjC.unwrap(f) === true) return true;
      if (ax.str(el, "AXRole") !== "AXWebArea") queue.push.apply(queue, ax.list(ax.attr(el, "AXChildren")));
    }
    return false;
  }

  const cursorAt = () => { const p = $.CGEventGetLocation($.CGEventCreate($())); return { x: p.x, y: p.y }; };

  // Chunks are pre-split in Node (<= 20 UTF-16 units, CGEvent's buffer cap,
  // never splitting a surrogate pair).
  function typeChunks(chunks) {
    // The stock bridge signature rejects NSData bytes as a UniChar*; rebinding it
    // with void* parameters passes them through.
    ObjC.bindFunction("CGEventKeyboardSetUnicodeString", ["void", ["void *", "unsigned long", "void *"]]);
    chunks.forEach(function (chunk) {
      const data = $(chunk).dataUsingEncoding(0x94000100); // NSUTF16LittleEndianStringEncoding
      [true, false].forEach(function (down) {
        const e = $.CGEventCreateKeyboardEvent($(), 0, down);
        $.CGEventKeyboardSetUnicodeString(e, chunk.length, data.bytes);
        // A modifier held on the real keyboard would otherwise ride on the text
        // and turn it into shortcuts (Command-W, Command-Q).
        $.CGEventSetFlags(e, 0);
        $.CGEventPost(1, e); // kCGSessionEventTap: foreground target
      });
      delay(0.005);
    });
  }

  // After a click armed with readback: the first changed text/url within a.settle ms,
  // else what the element shows now. Polled here because page timers are throttled.
  // `tok` is the owner token the arm returned: a read that answers from a record
  // with another token (another perch call on the tab armed over this one), or a
  // record some other call's read finished with no outcome it can vouch for,
  // ends the call unverified with no more polling.
  function readback(t, a, tok) {
    let lost = false;
    const mine = function (v) { if (v && ((v.tok != null && v.tok !== tok) || v.done)) lost = true; return !lost; };
    const v = afterStep("click", function () {
      const r = poll(t, a.read, a.settle, 50, false, function (v) { return !mine(v) || (!!v && !v.pending); });
      if (lost) return null;
      const f = r ? r.value : readExec(t, a.readFinal);
      mine(f);
      return f;
    });
    if (lost) return { ok: false, error: RB_REPLACED };
    if (threw(v)) return { ok: false, error: "click: the click was sent; the page script failed reading it back (" + faultName(v) + "); outcome unverified" };
    if (v) delete v.tok;
    return v;
  }
  const SELECT_TAKEN = "another perch call on this tab took over this select; not verified";
  // How much longer a select or typeahead waits on a list still loading at its bound.
  const BUSY_MS = 2000;
  const TA_TAKEN = "another perch call on this tab took over this fill's suggestions; not verified";
  const RB_REPLACED = "timeout: click sent, but another perch call on this tab took over its readback state; the outcome is not verified";

  // A click that opens a new tab is found by the app's tab lists, one bulk read
  // of every window before and after: ids, or Safari's urls (its tabs have no id),
  // so a tab the browser put in another window counts too. The new tab is never
  // selected; a browser that showed it itself gets a note.
  const winOf = function (t) { return { app: t.app, kind: t.kind, w: t.w }; };
  function tabSet(W) {
    try { const all = app(W.app).windows.tabs; return W.kind === "safari" ? all.url() : all.id(); } catch (e) { return null; }
  }
  // Safari: the indexes `after` added over `before` when the old list is still in
  // it in order, else the first index where they differ; [] when it didn't grow.
  function grewBy(before, after) {
    if (after.length <= before.length) return [];
    const added = [];
    let k = 0;
    for (let i = 0; i < after.length; i++) {
      if (k < before.length && after[i] === before[k]) k++; else added.push(i);
    }
    if (k === before.length) return added;
    for (let i = 0; i < before.length; i++) if (after[i] !== before[i]) return [i];
    return [before.length];
  }
  // {j: window position now, i: tab index in it} of every tab that wasn't there
  // before, the clicked window's first.
  function addedAt(kind, before, after, w) {
    after = after.map(function (l) { return l || []; });
    const out = [];
    if (kind !== "safari") {
      const had = {};
      before.forEach(function (l) { (l || []).forEach(function (id) { had[String(id)] = true; }); });
      const order = after.map(function (l, j) { return j; });
      if (w != null && w < after.length) { order.splice(w, 1); order.unshift(w); }
      order.forEach(function (j) { after[j].forEach(function (id, i) { if (!had[String(id)]) out.push({ j: j, i: i }); }); });
      return out;
    }
    // Safari windows can't be told apart in the same event, so an unchanged list
    // pairs a window with itself; a changed one pairs with a list it grew from; a
    // window left over whose length no old list has is new, and its tab is the first.
    const old = before.map(function (l) { return l || []; }), rest = [];
    after.forEach(function (l, j) {
      const k = old.findIndex(function (b) { return b && b.length === l.length && b.every(function (u, i) { return u === l[i]; }); });
      if (k >= 0) old[k] = null; else rest.push(j);
    });
    const left = old.filter(function (b) { return b; }), placed = {};
    rest.forEach(function (j) {
      for (let k = 0; k < left.length; k++) {
        const is = grewBy(left[k], after[j]);
        if (is.length) { placed[j] = true; is.forEach(function (i) { out.push({ j: j, i: i }); }); return; }
      }
    });
    if (after.length > before.length) {
      rest.forEach(function (j) {
        const len = after[j].length;
        if (!placed[j] && len && !left.some(function (b) { return b.length === len; })) out.push({ j: j, i: 0 });
      });
    }
    if (w != null) out.sort(function (x, y) { return (x.j !== w) - (y.j !== w); });
    return out;
  }
  // A popup blocker drops the tab silently, and a browser adds an allowed one
  // soon after the click, so an empty result is re-read this long first. Only a
  // tab at one of `hrefs` (the same page, else a same-origin redirect) or still
  // blank is the click's; one the user, another agent or a site opened is not.
  const OPEN_WAIT_MS = 500;
  function tabOpened(W, before, hrefs, wait) {
    const start = Date.now();
    let foreign = null;
    for (;;) {
      const after = tabSet(W), found = after ? addedAt(W.kind, before, after, W.w) : [];
      let best = null;
      for (let n = 0; n < found.length && !(best && best.rank === 3); n++) {
        const at = found[n], raw = after[at.j][at.i];
        let url = raw;
        if (W.kind !== "safari") { try { url = app(W.app).windows[at.j].tabs.byId(raw).url(); } catch (e) { continue; } }
        const rank = urlRank(url, hrefs);
        if (rank && (!best || rank > best.rank)) best = { at: at, url: url, rank: rank };
        else if (!rank && !foreign) foreign = originPath(url);
      }
      if (best) return openedTab(W, after, best.at, best.rank === 2 ? hrefs[0] : best.url);
      if (Date.now() - start >= wait) return foreign ? { foreign: foreign } : null;
      delay(0.1);
    }
  }
  // Origin (lowercased) and path of an absolute URL, or null.
  function splitUrl(u) {
    const m = /^([a-z][a-z0-9+.-]*:\/\/[^\/?#]*)([^?#]*)/i.exec(String(u));
    return m ? { o: m[1].toLowerCase(), p: m[2] || "/" } : null;
  }
  function originPath(u) { const s = splitUrl(u); return s ? s.o + s.p : String(u).split(/[?#]/)[0]; }
  // 3: the page an href names; 2: blank or still loading; 1: an href's origin; 0: not the click's.
  function urlRank(url, hrefs) {
    if (fp(url) === fp("")) return 2;
    const s = splitUrl(url);
    let rank = 0;
    if (s) hrefs.forEach(function (h) { const t = splitUrl(h); if (t && t.o === s.o) rank = Math.max(rank, t.p === s.p ? 3 : 1); });
    return rank;
  }
  // A new Safari tab still loading reads blank, so its handle hashes the URL it is loading.
  function openedTab(W, after, at, url) {
    const raw = after[at.j][at.i], out = { tabId: null, url: url, shown: false };
    try {
      const win = app(W.app).windows[at.j];
      if (W.kind === "safari") {
        out.tabId = safariHandle(win.id(), at.i, url);
        const urls = after[at.j].slice();
        urls[at.i] = url;
        counted(out.tabId, urls, at.i);
        out.shown = win.currentTab.index() === at.i + 1;
      } else {
        out.tabId = handle(W.app, raw);
        if (W.kind === "chrome") hint(W.app, raw, at.j);
        out.shown = String(win.activeTab.id()) === String(raw);
      }
    } catch (e) {}
    return out;
  }
  // `r` is a click's result: `cancelled` (the page prevented the default) and
  // window.open's opened/blocked, which a tab found replaces. Only the page seeing
  // window.open return null is `blocked`; no tab in time is `unconfirmed`.
  function noteOpened(r, W, before, href) {
    const cancelled = !!r.cancelled;
    delete r.cancelled;
    const hrefs = [href];
    if (r.opened && r.opened.url) hrefs.push(r.opened.url);
    if (r.blocked && r.href) hrefs.push(r.href);
    const o = tabOpened(W, before, hrefs, cancelled ? 0 : OPEN_WAIT_MS);
    if (o && !o.foreign) {
      delete r.blocked; delete r.href; delete r.note;
      r.opened = { tabId: o.tabId, url: o.url };
      if (o.shown) r.note = "the browser showed the new tab";
    } else if (!cancelled && !r.opened) {
      if (!r.blocked) { r.unconfirmed = true; r.href = href; }
      if (o) r.note = "no new tab for href within 0.5s; a tab opened meanwhile at " + o.foreign + " is not the click's: list_tabs urlContains href";
      else if (!r.blocked) r.note = "no new tab within 0.5s; it may be blocked or still opening: list_tabs urlContains href";
    }
    return r;
  }
  // `go` is the click's second page call (the first found a new-tab element and
  // answered `tok`). A second pass that ran another call's element, or found
  // this call's element run by another's, is not this click's outcome.
  function clickBlank(W, href, tok, go) {
    const before = tabSet(W);
    const r = go();
    if (!r) return r;
    const mine = r.tok === tok, taken = r.taken === tok;
    delete r.tok; delete r.taken;
    if (taken) return { ok: false, error: "click: another perch call on this tab sent this click; not verified" };
    if (r.ok !== true) return r;
    if (!mine) return { ok: false, error: "click: sent on another perch call's element; not verified" };
    if (!before) { delete r.cancelled; return r; }
    return noteOpened(r, W, before, href);
  }

  // A perch page script's thrown error, by name only: its message and stack are
  // page internals. A name that isn't an identifier is the page's text too.
  function faultName(v) {
    const n = v && v.__perch_error_name;
    return typeof n === "string" && /^[A-Za-z_$][\w$]{0,39}$/.test(n) ? n : "Error";
  }
  const threw = function (v) { return !!v && v.__perch_error != null; };
  // Trusted input whose step before the post threw sends nothing; one whose check
  // after it threw was sent but can't be vouched for.
  const armFault = function (tool, v) { return { ok: false, error: tool + ": the page script failed on this page (" + faultName(v) + "); nothing was " + (tool === "press" ? "pressed" : "clicked") }; };
  const checkFault = function (tool, v) { return tool + ": the " + (tool === "press" ? "key" : "click") + " was sent; the page script failed checking it (" + faultName(v) + "); outcome unverified"; };

  // wait {quiet}: timed here, where the clock isn't throttled with the page. The
  // window opens when a run arms the observer (fresh); a run that fails, finds a
  // new document, sees activity since the last run it read, or finds another
  // token (another perch call armed over this one) restarts it. Runs send a.arm
  // until one answers, then a.js.
  function waitQuiet(a, start, interval) {
    const t = pageTarget(a.target, "wait");
    let last = start, quietFor = 0, armed = false, tok = null, act = null;
    const r = poll(t, function () { return armed ? a.js : a.arm; }, a.timeout, interval, false, function (v) {
      const now = Date.now();
      if (v && v.__perch_error) return true;
      if (!v || v.fresh || v.tok !== tok || v.act !== act) last = now;
      if (v) { armed = true; tok = v.tok; act = v.act; }
      quietFor = now - last;
      return quietFor >= a.quiet;
    }, start);
    if (!r) throw ranOut("timeout: wait timed out after " + a.timeout + "ms; the page never stayed quiet for " + a.quiet + "ms");
    if (r.value.__perch_error) throw new Error("wait: the page script failed on this page (" + faultName(r.value) + "); nothing verified");
    return { waited: Date.now() - start, quietFor: quietFor };
  }

  // A refusal when the screen point falls on one of the page's embedded frames,
  // placed through Accessibility when it finds the page area, else by the page's
  // estimate. A page that can't answer fails closed.
  function pointOnFrame(T, a, f) {
    if (!f || !f.rects) return { ok: false, error: "could not check the page for embedded frames at that point, so nothing was clicked" + (f && f.__perch_error != null ? " (" + faultName(f) + ")" : "") };
    if (!f.rects.length) return null;
    let w = null;
    try { w = axPageArea(T.I, f); } catch (e) {}
    const x = w ? (a.x - w.x) / w.scale : a.x - f.ox, y = w ? (a.y - w.y) / w.scale : a.y - f.oy;
    const hit = f.rects.some(function (r) { return x >= r[0] && x < r[2] && y >= r[1] && y < r[3]; });
    return hit ? { ok: false, error: "point " + Math.round(a.x) + "," + Math.round(a.y) + " is on an embedded frame; reach frame controls through accessibility_snapshot {frames:true} and click an fN ref with trusted:true" } : null;
  }

  // The last check before a trusted click posts, at its final screen point: the
  // first web area up from Accessibility's hit there must be the page's own. Page
  // JS misses a frame in a closed shadow root (elementFromPoint gives its host);
  // another web area first is such a frame, none at all is browser UI, a bubble
  // or a child window. A hit test that fails, or no page area, refuses too.
  // A standard window other than the target's (by CGWindowID, else frame) is
  // another of the browser's windows in front, named apart for a clearer error.
  // `area` is the page area aim already read, if any.
  function offPage(T, probe, pt, area) {
    const ax = axInit();
    if (area === undefined) try { area = axPageArea(T.I, probe); } catch (e) {}
    let el = area ? ax.hit(T.I.pid, pt) : null, web = false;
    for (let i = 0; el && i < 64; i++, el = ax.attr(el, "AXParent")) {
      const role = ax.str(el, "AXRole");
      if (role === "AXWebArea" && !web) { if (ax.same(el, area.el)) return null; web = true; }
      if (role === "AXSheet" && isOpenPanel(ax, el)) return { ok: false, chooser: "open", error: "a file chooser covers the page, so nothing was clicked; " + CHOOSER_NEXT };
      if (role === "AXSheet" || role === "AXPopover") return { ok: false, error: "a browser sheet or popover covers the page at that point, so nothing was clicked; answer a leave-page prompt with press {key, dialog:true}, or hand it to the user" };
      if (role !== "AXWindow") continue;
      const id = ax.wid(el), f = ax.frame(el), r = T.I.cgBounds || T.I.geom;
      const mine = id != null ? id === T.I.windowNumber : !!f && Math.abs(f.x - r.x) + Math.abs(f.y - r.y) + Math.abs(f.w - r.w) + Math.abs(f.h - r.h) <= 8;
      if (!mine && ax.str(el, "AXSubrole") === "AXStandardWindow") return { ok: false, error: "another of the browser's windows covers the point, so nothing was clicked; raise:true brings the tab's window to the front" };
      break;
    }
    return { ok: false, error: "the point is not on the page itself (embedded frame or browser UI); frame controls need accessibility_snapshot {frames:true} and an fN ref" };
  }

  // A frame click's check at its final point: Accessibility's hit there must be
  // the row's element, or inside it, and the first web area up the row's frame.
  // A frame or control drawn over it, or a failed hit test, says no.
  function hitsRow(I, row, pt) {
    const ax = axInit();
    let el = ax.hit(I.pid, pt), mine = false;
    for (let i = 0; el && i < 64; i++, el = ax.attr(el, "AXParent")) {
      if (!mine && ax.same(el, row.el)) mine = true;
      if (ax.str(el, "AXRole") === "AXWebArea") return mine && ax.same(el, row.fr.el);
    }
    return false;
  }

  // Finds the screen point for a trusted press. The target tab is shown first: a
  // background tab's screenX/outerWidth are stale. The page's estimate can't tell
  // which side a panel is on, or the zoom. The Accessibility tree knows both: its
  // page area is exact, and it answers for background windows, where directed
  // mouse moves never reach the page (seen live on Chrome Canary). In the
  // foreground a harmless mouse move at the estimate is posted and the page
  // reports where it landed; the point is corrected (twice at most). The final
  // point must then pass offPage, which needs the page area, so the estimate alone
  // never clicks.
  function aim(T, a, tool) {
    if (!T.background) selectTab(T.t);
    let probe;
    for (let i = 0; ; i++) {
      probe = readExec(T.t, a.probe);
      if (!probe.retry) break;
      // A sleeping display shows no page, so waiting a second for one is pointless.
      if (i >= 20 || (i >= 1 && displayAsleep())) return { out: { ok: false, error: "tab never became visible to measure" } };
      delay(0.05);
    }
    if (!probe.ok) return { out: probe };
    // Another call's select state: its control is not this call's to press.
    if (a.tok != null && probe.tok !== a.tok) return { out: { ok: false, lost: true } };
    let pt = { x: probe.x, y: probe.y };
    const trace = [];
    let via = "estimate", area;
    const fromAx = function () {
      let w = null;
      try { w = axPageArea(T.I, probe); } catch (e) {}
      area = w;
      if (!w) return false;
      const p = { x: w.x + probe.cx * w.scale, y: w.y + probe.cy * w.scale };
      trace.push([Math.round(p.x - pt.x), Math.round(p.y - pt.y)]);
      pt = p;
      via = "ax";
      return true;
    };
    if (T.background) { fromAx(); return aimed(); }
    // Only the move this loop posted counts: late events and the user's real mouse
    // also reach the page, so match on the screen point the move was posted at.
    const ours = function (at) {
      for (let tries = 0; tries < 10; tries++) {
        let got = null;
        try { got = readExec(T.t, a.cal); } catch (e) { if (isNoReply(e) || held(e)) throw e; }
        const m = got && got.moves.filter(function (v) { return Math.abs(v[2] - at.x) < 2 && Math.abs(v[3] - at.y) < 2; }).pop();
        if (m) return m;
        delay(0.025);
      }
      return null;
    };
    for (let i = 0; i < 3; i++) {
      readExec(T.t, a.calReset);
      mouse(T.I, pt, 5, 0, 0.0); // kCGEventMouseMoved
      const m = ours(pt);
      if (!m) break;
      via = "mouse";
      const dx = Math.round(probe.cx - m[0]), dy = Math.round(probe.cy - m[1]);
      trace.push([dx, dy]);
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) break;
      pt = { x: pt.x + dx, y: pt.y + dy };
    }
    if (via === "estimate") fromAx();
    return aimed();

    function aimed() {
      const off = offPage(T, probe, pt, area);
      if (!off && probe.cover) return { out: { ok: false, covered: true, error: probe.cover + "; nothing was clicked" } };
      return off ? { out: off } : { pt: pt, el: probe.el, blank: probe.blank, tok: probe.tok, rec: probe.rec, calibration: trace, aim: via };
    }
  }

  // A trusted click on the element a.probe arms: aim, the hit test, `before(aim)`
  // (a result with ok:false stops it), the post, then a.check's `hit`. {stop} is a
  // refusal with nothing posted. The cursor is home again on return.
  function aimedClick(T, a, tool, before) {
    const home = T.background ? null : cursorAt();
    try {
      const A = aim(T, a, tool);
      if (A.out) return { stop: A.out };
      const bad = before && before(A);
      if (threw(bad)) return { stop: armFault(tool, bad) };
      if (bad && bad.ok === false) return { stop: bad };
      if (T.background) skyClick(T.I, A.pt);
      else leftClick(T.I, A.pt);
      delay(0.05);
      // The click is posted, so a dropped reply says `tool` ran rather than inviting a
      // retry; the check only reads what the recorders saw, so it may be sent twice.
      const check = afterStep(tool, function () { return clickCheck(T, a); });
      if (!recOwn(check, A.rec)) return { out: frontWarn(T, { ok: false, el: A.el, point: A.pt, delivery: T.background ? "skylight" : "hid", error: TRUSTED_TAKEN }) };
      const out = frontWarn(T, { ok: check.hit === true, el: A.el, point: A.pt, calibration: A.calibration, aim: A.aim, delivery: T.background ? "skylight" : "hid" });
      return { out: threw(check) ? Object.assign(out, { ok: false, error: checkFault(tool, check) }) : Object.assign(out, check) };
    } finally {
      if (home) $.CGWarpMouseCursorPosition($.CGPointMake(home.x, home.y));
    }
  }

  // The page's screen rect from the Accessibility tree, in the target window.
  // Chrome can show more than one web area (a side panel's is one too); the page's
  // is the one whose shape matches the viewport the probe measured, and its width
  // over innerWidth is the page zoom. Web areas are not descended into. Null when
  // nothing matches, so the caller falls back.
  // `until`, if given, is a Date.now() past which the walk stops, unplaced.
  function axPageArea(I, probe, until) {
    if (I.pid == null || !probe.iw || !probe.ih) return null;
    const ax = axInit(), attr = ax.attr, list = ax.list;
    // When an AX window near the frame reports its CGWindowID, the ids decide;
    // otherwise geometry must leave exactly one.
    let near = axWindowsAt(I.pid, I.cgBounds || I.geom);
    if (near.some(function (w) { return w.wid != null; })) near = near.filter(function (w) { return w.wid === I.windowNumber; });
    if (near.length !== 1) return null;
    const win = near[0].el;
    const walk = function () {
      let best = null, miss = Infinity, seen = 0, areas = 0;
      const queue = [win];
      while (queue.length && seen < 600) {
        if (until != null && Date.now() > until) return { best: null, areas: -1 };
        const el = queue.shift(), a = ax.many(el, AREA_ATTRS);
        seen++;
        if (ax.text(a.AXRole) !== "AXWebArea") { queue.push.apply(queue, list(a.AXChildren)); continue; }
        areas++;
        const p = ax.pairOf(a.AXPosition, "x", "y"), s = ax.pairOf(a.AXSize, "w", "h");
        if (!p || !s || !s[0]) continue;
        const scale = s[0] / probe.iw, d = Math.abs(s[1] - probe.ih * scale);
        if (scale > 0.2 && scale < 5 && d <= 2 && d < miss) { miss = d; best = { x: p[0], y: p[1], scale: scale, el: el }; }
      }
      return { best: best, areas: areas };
    };
    let r = walk();
    // Chromium builds a page's tree only once an assistive client asks for it, so
    // a window opened since can show no web area at all. Chrome builds it when the
    // app's AXRole is read (it rejects AXManualAccessibility, which Electron needs
    // instead); the page shows up within a second. Chrome drops the tree again for
    // a page hidden about 5 minutes, so a wake older than that is redone.
    if (!r.best && r.areas === 0 && !(Date.now() - axWoken[I.pid] < AX_WAKE_MS)) {
      axWoken[I.pid] = Date.now();
      const app = $.AXUIElementCreateApplication(I.pid);
      attr(app, "AXRole");
      try { $.AXUIElementSetAttributeValue(app, $("AXManualAccessibility"), $(true)); } catch (e) {}
      for (let i = 0; i < 10 && !r.best && r.areas === 0 && (until == null || Date.now() < until); i++) { delay(0.1); r = walk(); }
      // One that built nothing isn't kept, or every click for 5 minutes would refuse.
      if (r.areas <= 0) delete axWoken[I.pid];
    }
    return r.best;
  }
  const axWoken = {}, AX_WAKE_MS = 5 * 60000, AREA_ATTRS = ["AXRole", "AXChildren", "AXPosition", "AXSize"];

  // The pid's AX windows within 8pt of the frame r, each as {el, wid}, wid being
  // the CGWindowID it reports (null when unreadable).
  function axWindowsAt(pid, r) {
    const ax = axInit();
    return ax.list(ax.attr($.AXUIElementCreateApplication(pid), "AXWindows")).filter(function (w) {
      const f = ax.frame(w);
      return !!f && Math.abs(f.x - r.x) + Math.abs(f.y - r.y) + Math.abs(f.w - r.w) + Math.abs(f.h - r.h) <= 8;
    }).map(function (w) { return { el: w, wid: ax.wid(w) }; });
  }

  // Accessibility bindings, bound once per REPL. `attr` is null for a missing
  // or unsupported attribute; `str` unwraps a string attribute ("" if absent).
  let axKit = null;
  function axInit() {
    if (axKit) return axKit;
    ObjC.import("ApplicationServices");
    ObjC.bindFunction("AXUIElementCreateApplication", ["id", ["int"]]);
    ObjC.bindFunction("AXUIElementCopyAttributeValue", ["int", ["id", "id", "id *"]]);
    ObjC.bindFunction("AXUIElementPerformAction", ["int", ["id", "id"]]);
    ObjC.bindFunction("AXUIElementSetAttributeValue", ["int", ["id", "id", "id"]]);
    // Set on the system-wide element, the timeout covers every AX call this process
    // makes: a hung app answers in 0.5s, not the 6s default.
    try {
      ObjC.bindFunction("AXUIElementCreateSystemWide", ["id", []]);
      ObjC.bindFunction("AXUIElementSetMessagingTimeout", ["int", ["id", "float"]]);
      $.AXUIElementSetMessagingTimeout($.AXUIElementCreateSystemWide(), 0.5);
    } catch (e) {}
    // Private but long-standing: an AX window's CGWindowID. Null when unavailable.
    let widOk = false;
    try { ObjC.bindFunction("_AXUIElementGetWindow", ["int", ["id", "int *"]]); widOk = true; } catch (e) {}
    const wid = function (el) {
      if (!widOk) return null;
      try { const out = Ref(); return $._AXUIElementGetWindow(el, out) === 0 ? Number(out[0]) : null; } catch (e) { return null; }
    };
    const attr = function (el, name) { const out = Ref(); return $.AXUIElementCopyAttributeValue(el, $(name), out) === 0 ? out[0] : null; };
    // Unwrapping an NSArray is one bridge crossing; reading it item by item is
    // one per item, which live cost more than the Accessibility reads themselves.
    // An error slot from `many` is no array: its count reads as nothing.
    const list = function (v) {
      const u = v == null ? null : ObjC.unwrap(v);
      if (Array.isArray(u)) return u;
      let n = 0;
      try { n = v ? Number(v.count) || 0 : 0; } catch (e) {}
      const out = [];
      for (let i = 0; i < n; i++) out.push(v.objectAtIndex(i));
      return out;
    };
    const str = function (el, name) { const v = attr(el, name); return v == null ? "" : String(ObjC.unwrap(v)); };
    // Several attributes in one call: {name: value}, null for every name when the
    // element is gone. The result is unwrapped one level only: a full unwrap turns
    // AXValues and URLs into opaque objects. Live, a frame walk this way took 157ms
    // where one call per attribute took 361ms (Safari, 629 nodes). A missing
    // attribute's slot holds an AXValue of type kAXValueAXErrorType, which text,
    // pairOf, url and axTruth all read as absent.
    let manyOk = false;
    try { ObjC.bindFunction("AXUIElementCopyMultipleAttributeValues", ["int", ["id", "id", "int", "id *"]]); manyOk = true; } catch (e) {}
    const many = function (el, names) {
      const o = {};
      let vals = null;
      if (manyOk) {
        const out = Ref(), rc = $.AXUIElementCopyMultipleAttributeValues(el, $(names), 0, out);
        if (rc === -25202) vals = [];
        else if (rc === 0) { vals = list(out[0]); if (vals.length !== names.length) vals = null; }
      }
      names.forEach(function (n, i) { o[n] = vals ? (vals[i] === undefined ? null : vals[i]) : attr(el, n); });
      return o;
    };
    const text = function (v) { const u = v == null ? null : ObjC.unwrap(v); return typeof u === "string" ? u : ""; };
    // AXValue has no JS bridge; its description reads "{value = x:917.000000 y:57.000000 ...}".
    const pairOf = function (v, a, b) {
      const m = v && new RegExp(a + ":(-?[\\d.]+) " + b + ":(-?[\\d.]+)").exec(String(ObjC.unwrap(v.description)));
      return m ? [Number(m[1]), Number(m[2])] : null;
    };
    const pair = function (el, name, a, b) { return pairOf(attr(el, name), a, b); };
    const frameOf = function (pos, size) {
      const p = pairOf(pos, "x", "y"), s = pairOf(size, "w", "h");
      return p && s ? { x: p[0], y: p[1], w: s[0], h: s[1] } : null;
    };
    const frame = function (el) { return frameOf(attr(el, "AXPosition"), attr(el, "AXSize")); };
    const url = function (v) {
      if (v == null) return "";
      try { if (v.absoluteString !== undefined) return String(ObjC.unwrap(v.absoluteString)); } catch (e) {}
      return text(v);
    };
    // The element at a screen point in the pid's windows; null when the hit test
    // fails or can't be bound.
    let hitOk = false;
    try { ObjC.bindFunction("AXUIElementCopyElementAtPosition", ["int", ["id", "float", "float", "id *"]]); hitOk = true; } catch (e) {}
    const hit = function (pid, pt) {
      if (!hitOk) return null;
      try { const out = Ref(); return $.AXUIElementCopyElementAtPosition($.AXUIElementCreateApplication(pid), pt.x, pt.y, out) === 0 ? out[0] : null; } catch (e) { return null; }
    };
    // Whether two refs name one element: CFEqual, else the same frame within 1pt.
    let eqOk = false;
    try { ObjC.bindFunction("CFEqual", ["bool", ["id", "id"]]); eqOk = true; } catch (e) {}
    const same = function (a, b) {
      if (eqOk) return !!$.CFEqual(a, b);
      const f = frame(a), g = frame(b);
      return !!f && !!g && Math.abs(f.x - g.x) <= 1 && Math.abs(f.y - g.y) <= 1 && Math.abs(f.w - g.w) <= 1 && Math.abs(f.h - g.h) <= 1;
    };
    axKit = { attr: attr, list: list, str: str, many: many, text: text, pairOf: pairOf, frameOf: frameOf, url: url, frame: frame, wid: wid, hit: hit, same: same };
    return axKit;
  }

  // Controls inside the page's nested web areas: iframes, cross-origin ones too,
  // which page JS can't see into. The walk starts at the page area axPageArea
  // picks and emits only controls inside a nested web area, so page-level ones
  // stay with the page snapshot. It reads role, name (AXTitle, else
  // AXDescription), enabled/expanded, a checkbox or radio's AXValue and the
  // frame's AXURL: never a field's value. Bounded by node count and time.
  const FRAME_ROLES = {
    AXButton: "button", AXLink: "link", AXCheckBox: "checkbox", AXRadioButton: "radio",
    AXTextField: "textbox", AXTextArea: "textbox", AXSecureTextField: "textbox",
    AXPopUpButton: "combobox", AXComboBox: "combobox", AXMenuItem: "menuitem", AXTab: "tab",
  };
  const FRAME_NODES = 3000, FRAME_MS = 150;
  // A boolean attribute as true/false, or null when it isn't one (live, Chrome
  // gave a frame checkbox's AXValue as "" whether checked or not).
  const axTruth = function (v) {
    const u = v == null ? null : ObjC.unwrap(v);
    return typeof u === "boolean" ? u : typeof u === "number" || /^[01]$/.test(u) ? Number(u) === 1 : null;
  };
  function axUrl(el) { const ax = axInit(); return ax.url(ax.attr(el, "AXURL")); }
  const nameOf = function (raw) {
    const s = raw.replace(/\s+/g, " ").trim();
    return s.length > 100 ? s.slice(0, 100) + "…" : s;
  };
  const axName = function (ax, el) { return nameOf(ax.str(el, "AXTitle") || ax.str(el, "AXDescription")); };
  // What the walk reads of each node, in one call. A checkbox or radio's AXValue
  // is read on its own, so no other control's value is ever fetched.
  const FRAME_ATTRS = ["AXRole", "AXChildren", "AXPosition", "AXSize", "AXTitle", "AXDescription", "AXExpanded", "AXEnabled", "AXSubrole", "AXURL"];

  // The frame walk's preconditions, the background trusted click's own:
  // Accessibility, the tab its window shows, and an on-screen window.
  function frameTarget(t) {
    requireAccessibility();
    if (!isActive(t)) throw new Error(notVisible("frames"));
    return ownWindow(ids(t));
  }

  function frameWalk(I, vp) {
    const area = axPageArea(I, vp);
    if (!area) throw new Error("no page area: Accessibility found no web area matching the page's viewport");
    const ax = axInit();
    const inside = function (p, b) { return !!b && p.x >= b.x && p.x < b.x + b.w && p.y >= b.y && p.y < b.y + b.h; };
    const bounds = [I.cgBounds || I.geom, ax.frame(area.el)];
    const rows = [], ords = {}, start = Date.now(), queue = [];
    const kids = function (v, fr) { ax.list(v).forEach(function (k) { queue.push({ el: k, fr: fr }); }); };
    kids(ax.attr(area.el, "AXChildren"), null);
    let n = 0, truncated = false;
    while (queue.length) {
      if (++n > FRAME_NODES || Date.now() - start > FRAME_MS) { truncated = true; break; }
      const q = queue.shift(), a = ax.many(q.el, FRAME_ATTRS), axRole = ax.text(a.AXRole);
      if (axRole === "AXWebArea") { kids(a.AXChildren, { el: q.el, url: ax.url(a.AXURL), box: ax.frameOf(a.AXPosition, a.AXSize), up: q.fr }); continue; }
      const role = FRAME_ROLES[axRole];
      if (!role) { kids(a.AXChildren, q.fr); continue; }
      if (!q.fr) continue;
      const box = ax.frameOf(a.AXPosition, a.AXSize);
      if (!box || !box.w || !box.h) continue;
      const name = nameOf(ax.text(a.AXTitle) || ax.text(a.AXDescription)), key = q.fr.url + "\n" + role + "\n" + name;
      const flags = [];
      if ((role === "checkbox" || role === "radio") && axTruth(ax.attr(q.el, "AXValue"))) flags.push("checked");
      if (axTruth(a.AXExpanded)) flags.push("expanded");
      if (axTruth(a.AXEnabled) === false) flags.push("disabled");
      if (axRole === "AXSecureTextField" || (axRole === "AXTextField" && ax.text(a.AXSubrole) === "AXSecureTextField")) flags.push("secure");
      const c = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
      let shown = bounds.every(function (b) { return inside(c, b); });
      for (let f = q.fr; f && shown; f = f.up) shown = inside(c, f.box);
      if (!shown) flags.push("offscreen");
      ords[key] = (ords[key] || 0) + 1;
      const up = [];
      for (let f = q.fr.up; f; f = f.up) up.push(f.url);
      rows.push({ role: role, name: name, url: q.fr.url, up: up, ord: ords[key], flags: flags, el: q.el, box: box, fr: q.fr });
    }
    return { rows: rows, truncated: truncated, page: bounds[1] };
  }

  // What a frame click can check afterwards, since no page recorder sees inside:
  // the element's role, name, checkbox/radio state and focus, and its frame's URL.
  function frameState(row) {
    const ax = axInit(), axRole = ax.str(row.el, "AXRole");
    if (!axRole) return { gone: true };
    const s = { role: FRAME_ROLES[axRole] || axRole, name: axName(ax, row.el) };
    if (s.role === "checkbox" || s.role === "radio") s.checked = axTruth(ax.attr(row.el, "AXValue"));
    s.focused = axTruth(ax.attr(row.el, "AXFocused")) === true;
    if (axUrl(row.fr.el) !== row.url) s.navigated = true;
    return s;
  }

  // A page's alert/confirm/prompt is its own window (live, Chrome: subrole
  // AXUnknown) holding, a few levels down, a group with subrole AXApplicationDialog.
  // Browser windows are skipped: a page's role=dialog maps to that subrole too.
  // Parts are read by position, never by localized title, and only the recorded
  // shapes count, each with a heading origin line ("x.test says"): one button
  // (alert), two (confirm), or two and one plain text field (prompt), with nothing
  // but groups and static texts around them. Anything else, such as a sign-in
  // sheet's secure field or a passkey prompt's account list, is kind "other". The
  // static texts are the message. Buttons that carry a subrole (close, zoom) are
  // skipped; buttons and fields are not descended into.
  function scanDialogs(only) {
    ObjC.import("ApplicationServices");
    if (!$.AXIsProcessTrusted()) return [];
    const ax = axInit(), P = procs(), out = [];
    const kids = function (el) { return ax.list(ax.attr(el, "AXChildren")); };
    const text = function (el) { return (ax.str(el, "AXTitle") || ax.str(el, "AXDescription") || ax.str(el, "AXValue")).trim(); };
    P.z.filter(function (n) { return !only || n === only; }).forEach(function (name) {
      ax.list(ax.attr($.AXUIElementCreateApplication(P.pid[name]), "AXWindows")).forEach(function (w) {
        if (ax.str(w, "AXSubrole") === "AXStandardWindow") return;
        let root = null, level = [w];
        for (let depth = 0; depth < 4 && !root && level.length; depth++) {
          root = level.filter(function (el) { return ax.str(el, "AXSubrole") === "AXApplicationDialog"; })[0] || null;
          level = [].concat.apply([], level.map(kids));
        }
        if (!root) return;
        const buttons = [], fields = [], texts = [], stack = [root];
        let origin = null, secure = false, stray = false, seen = 0;
        while (stack.length && seen++ < 300) {
          const el = stack.pop(), role = ax.str(el, "AXRole");
          if (role === "AXButton") { if (!ax.str(el, "AXSubrole")) buttons.push(el); continue; }
          if (/TextField|TextArea/.test(role)) {
            fields.push(el);
            if (role !== "AXTextField" || ax.str(el, "AXSubrole") === "AXSecureTextField") secure = true;
            continue;
          }
          if (role === "AXHeading" && origin == null) { origin = text(el) || kids(el).map(text).join(" "); continue; }
          if (role === "AXStaticText") { const v = ax.str(el, "AXValue").trim(); if (v) texts.push(v); }
          else if (role !== "AXGroup") stray = true;
          stack.push.apply(stack, kids(el).reverse());
        }
        const field = fields.length === 1 && !secure ? fields[0] : null, n = buttons.length;
        const kind = stray || stack.length || origin == null || fields.length !== (field ? 1 : 0) || n < 1 || n > 2 || (field && n !== 2) ? "other"
          : field ? "prompt" : n === 2 ? "confirm" : "alert";
        out.push({
          app: name, pid: P.pid[name], kind: kind, origin: origin, root: root, buttons: buttons, field: field, frame: ax.frame(w),
          // A prompt shows its message as the field's title.
          message: (field ? ax.str(field, "AXTitle") : texts.join(" ")).slice(0, 200),
        });
      });
    });
    return out;
  }

  // The target's own dialogs. A JS dialog is a child window of the browser
  // window showing the tab, and a child window sits directly above its parent in
  // the CGWindowList. So the dialog's CG entry (matched to its AX frame) must be
  // followed by the target's window among the browser's own windows, and the
  // target must be the tab that window shows. Apple Events are spent only once
  // the AX scan has found a candidate; anything ambiguous is left out.
  function ownDialogs(target, withOther) {
    const h = target && target.tabId != null ? parseHandle(target.tabId) : null;
    const found = scanDialogs(h ? h.app : target && target.app).filter(function (d) { return withOther || d.kind !== "other"; });
    if (!found.length) return [];
    const t = resolve(target);
    if (!isActive(t)) return [];
    let I;
    try { I = ids(t); } catch (e) { return []; }
    const wins = t.P.byPid[I.pid] || [];
    const near = function (a, b) { return Math.abs(a.x - b.x) <= 4 && Math.abs(a.y - b.y) <= 4 && Math.abs(a.w - b.w) <= 4 && Math.abs(a.h - b.h) <= 4; };
    return found.filter(function (d) {
      if (d.pid !== I.pid || !d.frame || I.windowNumber == null || I.ambiguous) return false;
      const at = [];
      wins.forEach(function (c, i) { if (near(c, d.frame)) at.push(i); });
      d.t = t;
      return at.length === 1 && !!wins[at[0] + 1] && wins[at[0] + 1].wid === I.windowNumber;
    });
  }

  // "host" of scheme://[user@]host[:port], lower-cased without a leading www.;
  // null for about:, data:, file:, blob: and other hostless URLs.
  function hostOf(url) {
    const m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@\/?#]*@)?(\[[^\]]*\]|[^:\/?#]*)/i.exec(url || "");
    return m && m[1] ? m[1].toLowerCase().replace(/^www\./, "") : null;
  }

  // Why a dialog's origin line does not name its tab's host, or null when it does.
  // This rules out leave-page prompts and other origins' and frames' dialogs.
  function foreignOrigin(d) {
    let url = "";
    try { url = d.t.tab.url(); } catch (e) {}
    const host = hostOf(url);
    if (!host) return "cannot check the dialog's origin on a page without a host";
    const named = new RegExp("(^|[^a-z0-9.-])(www\\.)?" + host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![a-z0-9-]|\\.[a-z0-9])", "i");
    return named.test(d.origin) ? null : "the dialog is from " + d.origin + ", not this tab's origin " + host;
  }

  // A JS dialog pauses its page's JS; the browser's own prompts (permission,
  // downloads, FedCM, passkey), which can share the shape and the host, do not.
  // So a trivial bounded execute proves it: no reply within the bound means
  // paused (true), a reply means running (false). null when there is no bounded
  // execute (Safari, a tab without an id) or it failed outright: unproven.
  const DIALOG_PROOF_SECS = 1;
  function pagePaused(t) {
    if (t.kind !== "chrome" || t.tabId == null) return null;
    try { execWithin(t, "'ok'", DIALOG_PROOF_SECS); return false; }
    catch (e) { return /^timeout:/.test(e && e.message) ? true : null; }
  }

  // The target's own dialogs with positive proof: the recorded shape, the tab's
  // host in the origin line, and the page paused. Used for dialog_open reports.
  function provenDialogs(target) {
    const found = ownDialogs(target).filter(function (d) { return !foreignOrigin(d); });
    return found.length && pagePaused(found[0].t) === true ? found : [];
  }

  // Answers the target tab's one open dialog like a user would: Enter presses the
  // last button (OK), Escape the first (Cancel, or an alert's only one). Only with
  // positive proof (see provenDialogs). No activate, no raise.
  function answerDialog(a) {
    if (!a.target || !a.target.tabId) throw new Error("answerDialog requires `target.tabId`");
    requireAccessibility();
    const found = ownDialogs(a.target, true);
    if (!found.length) return answerSheet(a);
    if (found.length > 1) return { ok: false, error: "several dialogs open on the target tab" };
    const d = found[0], ax = axInit();
    if (d.kind === "other") return { ok: false, error: "the open dialog is not a page alert/confirm/prompt (sign-in, leave-page or permission prompt); perch does not answer it, hand it to the user" };
    const foreign = foreignOrigin(d);
    if (foreign) return { ok: false, error: foreign };
    if (a.text != null && !d.field) return { ok: false, error: "the open dialog is " + (d.kind === "alert" ? "an alert" : "a confirm") + ", not a prompt; answer it without text" };
    const paused = pagePaused(d.t);
    if (paused === false) return { ok: false, error: "the open dialog does not pause the page, so it is not the page's alert/confirm/prompt (a permission, download or sign-in prompt?); perch does not answer it, hand it to the user" };
    if (paused !== true) return { ok: false, error: "perch cannot confirm the dialog pauses the page in this browser; hand it to the user" };
    if (a.text != null) {
      $.AXUIElementSetAttributeValue(d.field, $("AXValue"), $(a.text));
      if (ax.str(d.field, "AXValue") !== a.text) return { ok: false, error: "the prompt's text did not land" };
    }
    const btn = a.key === "Enter" ? d.buttons[d.buttons.length - 1] : d.buttons[0];
    $.AXUIElementPerformAction(btn, $("AXPress"));
    // A closed dialog's element stops answering; one the page opens next, even an
    // identical one, is a new element.
    const start = Date.now();
    while (ax.attr(d.root, "AXRole") != null) {
      if (Date.now() - start >= 1000) return { ok: false, error: "the dialog is still open" };
      delay(0.05);
    }
    const r = { ok: true, dialog: d.kind, message: d.message, answer: a.key === "Enter" ? "accept" : "dismiss" };
    const next = provenDialogs(a.target)[0];
    if (next) r.next = next.kind;
    if (a.text != null) r.text = a.text;
    return r;
  }

  // A leave-page (beforeunload) prompt a Chromium-family browser draws as a sheet
  // on the browser window itself, outside the page's JS dialogs. It holds
  // the tab while open. Read by structure, never by localized title: the one
  // AXSheet child of the target's AX window (by CGWindowID, else frame), holding
  // exactly two plain buttons, some static text, and nothing but groups and
  // images besides. Its leave button is the default one, else the rightmost.
  // Any other sheet there (open panel, sign-in, permission) is kind "other".
  // Safari is left out: its own sheets share the shape. The AX scan comes first,
  // so no Apple Event is spent while no sheet is open; the target must be the
  // tab its window shows. Null when there is no sheet or it can't be tied.
  function ownSheet(target) {
    ObjC.import("ApplicationServices");
    if (!$.AXIsProcessTrusted()) return null;
    const h = target && target.tabId != null ? parseHandle(target.tabId) : null, only = h ? h.app : target && target.app;
    const ax = axInit(), P = procs(), sheets = [];
    P.z.filter(function (n) { return (!only || n === only) && KIND[n] !== "safari"; }).forEach(function (name) {
      ax.list(ax.attr($.AXUIElementCreateApplication(P.pid[name]), "AXWindows")).forEach(function (w) {
        if (ax.str(w, "AXSubrole") !== "AXStandardWindow") return;
        ax.list(ax.attr(w, "AXChildren")).forEach(function (k) { if (ax.str(k, "AXRole") === "AXSheet") sheets.push({ pid: P.pid[name], w: w, el: k }); });
      });
    });
    if (!sheets.length) return null;
    let t, I;
    try {
      t = resolve(target);
      if (t.kind === "safari" || !isActive(t)) return null;
      I = ownWindow(ids(t));
    } catch (e) { return null; }
    const r = I.cgBounds || I.geom;
    const mine = sheets.filter(function (s) {
      if (s.pid !== I.pid) return false;
      const id = ax.wid(s.w), f = ax.frame(s.w);
      return id != null ? id === I.windowNumber : !!f && Math.abs(f.x - r.x) + Math.abs(f.y - r.y) + Math.abs(f.w - r.w) + Math.abs(f.h - r.h) <= 8;
    });
    if (mine.length !== 1) return mine.length ? { t: t, kind: "other" } : null;
    const el = mine[0].el, buttons = [], texts = [], queue = ax.list(ax.attr(el, "AXChildren"));
    let stray = ax.str(el, "AXIdentifier") === "open-panel", seen = 0;
    while (queue.length && !stray && seen++ < 100) {
      const k = queue.shift(), role = ax.str(k, "AXRole");
      if (role === "AXButton" && !ax.str(k, "AXSubrole")) buttons.push(k);
      else if (role === "AXStaticText") { const v = ax.str(k, "AXValue").trim(); if (v) texts.push(v); }
      else if (role === "AXGroup") queue.push.apply(queue, ax.list(ax.attr(k, "AXChildren")));
      else if (role !== "AXImage") stray = true;
    }
    const s = { t: t, kind: "other", el: el };
    if (stray || queue.length || buttons.length !== 2 || !texts.length) return s;
    const def = ax.attr(el, "AXDefaultButton");
    let leave = def ? buttons.filter(function (b) { return ax.same(b, def); })[0] : null;
    if (!leave) {
      const fa = ax.frame(buttons[0]), fb = ax.frame(buttons[1]);
      if (!fa || !fb || fa.x === fb.x) return s;
      leave = fa.x > fb.x ? buttons[0] : buttons[1];
    }
    s.kind = "leave";
    s.leave = leave;
    s.stay = buttons[0] === leave ? buttons[1] : buttons[0];
    s.message = texts.join(" ").slice(0, 200);
    return s;
  }

  // The target's leave-page sheet for a dialog_open report: a Chrome page that
  // still answers is not held by one.
  function leavePrompt(target) {
    const s = ownSheet(target);
    return s && s.kind === "leave" && pagePaused(s.t) !== false ? s : null;
  }

  // press {dialog} on a leave-page sheet: Enter leaves, Escape stays. The caller
  // asks for it explicitly, so structure is enough where no page proof exists.
  function answerSheet(a) {
    const panel = openPanelOf(a.target);
    if (panel) return answerChooser(a, panel);
    const s = ownSheet(a.target);
    if (!s) return { ok: false, error: "no open alert/confirm/prompt on the target tab" };
    const no = "; perch does not answer it, hand it to the user";
    if (s.kind !== "leave") return { ok: false, error: "the sheet on the tab's window is not a leave-page prompt (sign-in, permission or file chooser?)" + no };
    if (a.text != null) return { ok: false, error: "the open dialog is a leave-page prompt, not a prompt; answer it without text" };
    if (pagePaused(s.t) === false) return { ok: false, error: "the sheet on the tab's window does not pause the page, so it is not a leave-page prompt" + no };
    const ax = axInit();
    $.AXUIElementPerformAction(a.key === "Enter" ? s.leave : s.stay, $("AXPress"));
    const start = Date.now();
    while (ax.attr(s.el, "AXRole") != null) {
      if (Date.now() - start >= 1000) return { ok: false, error: "the leave-page prompt is still open" };
      delay(0.05);
    }
    return { ok: true, dialog: "leave", message: s.message, answer: a.key === "Enter" ? "accept" : "dismiss" };
  }

  // press {dialog} on the browser's open file chooser: Escape presses its cancel
  // button by Accessibility, so no key and no focus; Enter is file_upload's.
  function answerChooser(a, panel) {
    if (a.key !== "Escape") return { ok: false, error: 'the open dialog is a file chooser: file_upload {path, raise:true, target} with no control chooses a file in it; press {key:"Escape", dialog:true} cancels it' };
    const ax = axInit(), c = panelButton(ax, panel, "AXCancelButton", "CancelButton");
    if (!c) return { ok: false, error: "the file chooser has no cancel button perch can find; hand it to the user" };
    $.AXUIElementPerformAction(c, $("AXPress"));
    const start = Date.now();
    while (ax.attr(panel, "AXRole") != null) {
      if (Date.now() - start >= 1000) return { ok: false, error: "the file chooser is still open" };
      delay(0.05);
    }
    return { ok: true, dialog: "chooser", answer: "dismiss" };
  }

  // The native open panel a raised trusted click opened (file_upload {raise:true}).
  // It is a sheet on the browser window, or, for a sandboxed browser, a window of
  // the out-of-process panel service. Found by AXIdentifier open-panel, or as a
  // sheet with a default button and the panel's sidebar or file browser (an
  // AXOutline or AXBrowser a few levels down): a leave-page or other alert sheet
  // has a default button too.
  const PANEL_SERVICE = "Open and Save Panel Service";
  function panelPids(I) {
    const pids = [I.pid];
    let list = [];
    try { list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))) || []; } catch (e) {}
    list.forEach(function (w) { if (w.kCGWindowOwnerName === PANEL_SERVICE && pids.indexOf(w.kCGWindowOwnerPID) < 0) pids.push(w.kCGWindowOwnerPID); });
    return pids;
  }
  function isOpenPanel(ax, el) {
    if (ax.str(el, "AXIdentifier") === "open-panel") return true;
    if (ax.str(el, "AXRole") !== "AXSheet" || ax.attr(el, "AXDefaultButton") == null) return false;
    const level = [el];
    for (let depth = 0, seen = 0; depth < 5 && level.length && seen < 300; depth++) {
      const next = [];
      for (let i = 0; i < level.length; i++, seen++) {
        const kids = ax.list(ax.attr(level[i], "AXChildren"));
        for (let k = 0; k < kids.length; k++) {
          if (/^AX(Outline|Browser)$/.test(ax.str(kids[k], "AXRole"))) return true;
          next.push(kids[k]);
        }
      }
      level.length = 0;
      level.push.apply(level, next);
    }
    return false;
  }
  function findPanel(ax, I) {
    const pids = panelPids(I);
    for (let i = 0; i < pids.length; i++) {
      const wins = ax.list(ax.attr($.AXUIElementCreateApplication(pids[i]), "AXWindows"));
      for (let j = 0; j < wins.length; j++) {
        if (isOpenPanel(ax, wins[j])) return wins[j];
        const kids = ax.list(ax.attr(wins[j], "AXChildren"));
        for (let k = 0; k < kids.length; k++) if (ax.str(kids[k], "AXRole") === "AXSheet" && isOpenPanel(ax, kids[k])) return kids[k];
      }
    }
    return null;
  }
  // What an agent does with a chooser that is open: perch fills or cancels it,
  // so it is never handed to the user.
  const CHOOSER_NEXT = 'file_upload {path, raise:true} with no control chooses a file in it, press {key:"Escape", dialog:true} cancels it';
  function openPanelOf(target) {
    try { return findPanel(axInit(), ownWindow(ids(resolve(target)))); } catch (e) { return null; }
  }
  // The Go to folder field: PathTextField, or a text field in a sheet inside the panel.
  function gotoField(ax, panel) {
    let found = null;
    (function walk(el, depth, inSheet) {
      if (found || depth > 6) return;
      const role = ax.str(el, "AXRole");
      if ((role === "AXTextField" || role === "AXComboBox") && (inSheet || ax.str(el, "AXIdentifier") === "PathTextField")) { found = el; return; }
      const sheet = inSheet || (depth > 0 && role === "AXSheet");
      ax.list(ax.attr(el, "AXChildren")).forEach(function (k) { walk(k, depth + 1, sheet); });
    })(panel, 0, false);
    return found;
  }
  // The panel's default or cancel button: its AXDefaultButton/AXCancelButton, else
  // (a sheet with neither) the button identified OKButton/CancelButton in it.
  function panelButton(ax, panel, name, id) {
    const b = ax.attr(panel, name);
    if (b) return b;
    let found = null;
    (function walk(el, depth) {
      if (found || depth > 6) return;
      if (ax.str(el, "AXRole") === "AXButton" && ax.str(el, "AXIdentifier") === id) { found = el; return; }
      ax.list(ax.attr(el, "AXChildren")).forEach(function (k) { walk(k, depth + 1); });
    })(panel, 0);
    return found;
  }
  // A key pair to the foreground app, which the raise made the browser.
  function fgKey(vk, uni, flags) {
    ObjC.bindFunction("CGEventKeyboardSetUnicodeString", ["void", ["void *", "unsigned long", "void *"]]);
    const data = $(uni).dataUsingEncoding(0x94000100); // NSUTF16LittleEndianStringEncoding
    [true, false].forEach(function (down) {
      const e = $.CGEventCreateKeyboardEvent($(), vk, down);
      $.CGEventKeyboardSetUnicodeString(e, uni.length, data.bytes);
      $.CGEventSetFlags(e, flags);
      $.CGEventPost(1, e); // kCGSessionEventTap: the foreground app
      delay(0.01);
    });
  }
  // a.probe: whether a chooser is open now. Otherwise wait for the one the click
  // opened, type a.path into its Go to folder sheet and press its default button.
  // Any failure once it is open presses its cancel button.
  function chooser(a) {
    const t = resolve(a.target);
    requireAccessibility();
    const I = ownWindow(ids(t)), ax = axInit();
    if (a.probe) return { open: !!findPanel(ax, I) };
    const until = function (ms, fn) {
      const start = Date.now();
      for (;;) { const v = fn(); if (v) return v; if (Date.now() - start >= ms) return null; delay(0.05); }
    };
    const panel = until(a.wait || 4000, function () { return findPanel(ax, I); });
    if (!panel) return { ok: false, error: "no file chooser opened after the click" };
    const gone = function (el) { return function () { return ax.attr(el, "AXRole") == null; }; };
    const cancel = function (why) {
      const c = panelButton(ax, panel, "AXCancelButton", "CancelButton");
      if (c) $.AXUIElementPerformAction(c, $("AXPress"));
      return { ok: false, chooser: true, error: why + (c ? "; the chooser was cancelled" : "; the chooser is still open, hand it to the user") };
    };
    if (panelPids(I).indexOf(procs().frontPid) < 0) {
      if (a.open) return { ok: false, chooser: true, error: "the browser is not in front, so no key was typed; the chooser is still open: activate_tab brings it to the front, then call again, or press {key:\"Escape\", dialog:true} cancels it" };
      return cancel("the browser is not in front, so no key was typed");
    }
    fgKey(5, "g", 0x120000); // Cmd+Shift+G: Go to folder
    const field = until(2000, function () { return gotoField(ax, panel); });
    if (!field) return cancel("the chooser's Go to folder field never appeared");
    $.AXUIElementSetAttributeValue(field, $("AXValue"), $(a.path));
    if (ax.str(field, "AXValue") !== a.path) return cancel("the path did not land in the Go to folder field");
    fgKey(36, "\r", 0);
    if (!until(2000, gone(field))) return cancel("the Go to folder field did not close");
    const open = panelButton(ax, panel, "AXDefaultButton", "OKButton");
    if (!open) return cancel("the chooser has no default button");
    if (/^(false|0)$/.test(ax.str(open, "AXEnabled"))) return cancel("the chooser's default button is disabled (the file may not match what the site accepts)");
    $.AXUIElementPerformAction(open, $("AXPress"));
    if (!until(3000, gone(panel))) return { ok: false, chooser: true, error: "the chooser is still open after pressing its default button; hand it to the user" };
    return { ok: true, chooser: true };
  }

  // The browser the user is using: topmost on screen, else the system default
  // browser if it runs, else any running browser.
  function defaultBrowser(P) {
    if (P.z.length) return P.z[0];
    try {
      appKit();
      const u = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("https://example.com"));
      const id = ObjC.unwrap($.NSBundle.bundleWithURL(u).bundleIdentifier);
      const b = BROWSERS.filter(function (x) { return x.bundle === id; })[0];
      if (b && app(b.app).running()) return b.app;
    } catch (e) {}
    const any = candidates(P)[0];
    if (any) return any;
    throw new Error("no_browser: no browser is running (new_tab never launches one)");
  }

  // A filter no tab of a browser can match ends that browser's reads early.
  function misses(q, lists) {
    if (!q) return false;
    q = String(q).toLowerCase();
    return !lists.some(function (l) { return (l || []).some(function (v) { return String(v || "").toLowerCase().indexOf(q) >= 0; }); });
  }
  // shapeTabs' filter.
  function matches(a, url, title) {
    const has = function (v, q) { return !q || String(v || "").toLowerCase().indexOf(String(q).toLowerCase()) >= 0; };
    return has(url, a.urlContains) && has(title, a.titleContains);
  }

  // One list_tabs read of every window of a browser in one Apple Event (nested
  // arrays, one per window).
  function bulkRead(W, kind, k) {
    if (k === "url") return W.tabs.url();
    if (k === "title") return kind === "safari" ? W.tabs.name() : W.tabs.title();
    if (k === "id") return W.tabs.id();
    if (k === "wid") return W.id();
    return kind === "chrome" ? W.activeTabIndex() : W.currentTab.index();
  }

  // What counting a browser's matches takes: the lists its filters look at (urls
  // when there is none).
  function countNeeds(kind, a) {
    const need = [];
    if (a.urlContains || !a.titleContains) need.push("url");
    if (a.titleContains) need.push("title");
    return need;
  }

  // How many of a browser's tabs match, from the reads in `r`, for one past
  // list_tabs' limit. null when the lists don't line up; the caller lists it instead.
  function countTabs(kind, a, r, need) {
    const base = r[need[0]];
    const off = function (l) { return !Array.isArray(l) || l.length !== base.length || l.some(function (x, w) { return !Array.isArray(x) || !Array.isArray(base[w]) || x.length !== base[w].length; }); };
    if (!Array.isArray(base) || need.some(function (k) { return off(r[k]); })) return null;
    let n = 0;
    base.forEach(function (win, w) {
      win.forEach(function (_, i) {
        if (matches(a, r.url && r.url[w][i], r.title && r.title[w][i])) n++;
      });
    });
    return n;
  }

  // Matching rows a browser is sure to list, from its first read alone. 0 while
  // a second filter is unread.
  function surely(kind, a, list, key) {
    if (a.urlContains && a.titleContains) return 0;
    const q = key === "url" ? a.urlContains : key === "title" ? a.titleContains : null;
    let n = 0;
    (list || []).forEach(function (win) {
      if (!Array.isArray(win)) return;
      const hit = win.filter(function (v) { return !q || String(v || "").toLowerCase().indexOf(String(q).toLowerCase()) >= 0; });
      n += hit.length;
    });
    return n;
  }

  // Whether every list read is as long as `base`; null is a read that failed,
  // which the rows treat as missing.
  function aligned(base, lists) {
    return Array.isArray(base) && lists.every(function (l) { return l == null || (Array.isArray(l) && l.length === base.length); });
  }

  // Window w of a walk pinned by its id, so a window opening or closing between
  // reads can't swap which window the later reads hit (windows[w] is positional
  // and lazy). One event. null for a window already walked (one opened in front
  // shifted it here) or gone; `seen` holds the walked ids.
  function* pinWindow(ap, w, seen) {
    let id = null;
    try { id = ap.windows[w].id(); } catch (e) {}
    yield;
    if (id == null) return { id: w, win: ap.windows[w] };
    if (seen[id]) return null;
    seen[id] = true;
    return { id: id, win: ap.windows.byId(id) };
  }

  // Chromium and Safari rows from the bulk reads; false (nothing pushed) when
  // the reads don't line up window by window and tab by tab. Each read is its own
  // Apple Event, so a tab or window the user opens or closes between them shifts
  // one list against another; a row then takes the walk, never a neighbour's
  // id, title or a window id that was never read.
  function bulkRows(name, kind, r, out) {
    const n = r.url.length;
    const lined = function (x) { return Array.isArray(x) && x.length === n; };
    if (!lined(r.url) || !lined(r.title) || !lined(r.act) || (r.id && !lined(r.id)) || (r.wid && !lined(r.wid))) return false;
    for (let w = 0; w < n; w++) {
      const u = r.url[w], same = function (x) { return Array.isArray(x) && x.length === u.length; };
      if (!Array.isArray(u) || (r.title[w] != null && !same(r.title[w]))) return false;
      if (r.id && r.id[w] != null && !same(r.id[w])) return false;
      const idless = !r.id || r.id[w] == null || r.id[w].some(function (v) { return v == null; });
      if ((kind === "safari" || idless) && !r.wid) return false;
    }
    for (let w = 0; w < n; w++) {
      const u = r.url[w], ti = r.title[w] || [], ids = r.id ? r.id[w] || [] : [];
      const tally = kind === "safari" ? tallyOf(u) : null;
      for (let i = 0; i < u.length; i++) {
        const row = { app: name };
        if (kind === "safari") { row.tabId = safariHandle(r.wid[w], i, u[i]); counted(row.tabId, u, i, tally); }
        else if (ids[i] != null) { row.tabId = handle(name, ids[i]); hint(name, ids[i], w); }
        else { row.windowId = r.wid[w]; row.tabIndex = i; }
        row.url = u[i] || ""; row.title = ti[i] || "";
        if (i === r.act[w] - 1) row.active = true;
        out.push(row);
      }
    }
    return true;
  }

  // Chromium or Safari one window at a time, when a bulk read fails or its
  // per-window arrays don't line up. Yields after each Apple Event.
  function* walkWindows(ap, name, kind, out) {
    let n = 0;
    try { n = ap.windows.length; } catch (e) {}
    yield;
    const seen = {};
    for (let w = 0; w < n; w++) {
      const at = yield* pinWindow(ap, w, seen);
      if (!at) continue;
      const win = at.win, id = at.id;
      // A window whose tabs change between its reads is read once more, then
      // left out rather than listed with one tab's id or title on another.
      let urls = null, titles = null, tabIds = null, off = true;
      for (let t = 0; t < 2 && off; t++) {
        urls = null; titles = null; tabIds = null;
        try { urls = win.tabs.url(); } catch (e) {}
        yield;
        if (!urls) break;
        try { titles = kind === "safari" ? win.tabs.name() : win.tabs.title(); } catch (e) {}
        yield;
        if (kind === "chrome") { try { tabIds = win.tabs.id(); } catch (e) {} yield; }
        off = !aligned(urls, [titles, tabIds]);
      }
      if (!urls || off) continue;
      titles = titles || []; tabIds = tabIds || [];
      // `active` marks the tab each window shows (one extra read per window).
      let act = -1;
      try { act = activeIndex(kind, win, win.tabs); } catch (e) {}
      yield;
      const tally = kind === "safari" ? tallyOf(urls) : null;
      for (let i = 0; i < urls.length; i++) {
        if (kind === "chrome") hint(name, tabIds[i], w);
        const row = { app: name };
        if (kind === "safari") { row.tabId = safariHandle(id, i, urls[i]); counted(row.tabId, urls, i, tally); }
        else if (tabIds[i] != null) row.tabId = handle(name, tabIds[i]);
        else { row.windowId = id; row.tabIndex = i; }
        row.url = urls[i] || ""; row.title = titles[i] || "";
        if (i === act) row.active = true;
        out.push(row);
      }
    }
  }

  // One browser's part of list_tabs, into its slot `s`: rows, or only the count
  // `s.more` once past() says earlier browsers fill the limit. Every window is
  // read at once, four events (window ids only for Safari handles and Chromium tabs without an id). What the filters
  // look at is read first, so a browser none of whose tabs can match stops at
  // one event, and a count reuses what listing already read. `s.sure` is how
  // many matching rows the slot is sure to hold. Yields after each Apple Event.
  function* lister(ap, name, kind, a, s, past) {
    const r = {}, need = countNeeds(kind, a);
    const rest = kind === "chrome" ? ["url", "title", "id", "wid", "act"] : ["url", "title", "wid", "act"];
    const order = need.concat(rest.filter(function (k) { return need.indexOf(k) < 0; }));
    const idless = function (x) { return !Array.isArray(x) || x.some(function (v) { return v == null; }); };
    let counts = true, bulk = true;
    for (let j = 0; j < order.length && bulk; j++) {
      const k = order[j];
      if (k === "wid" && kind === "chrome" && r.id && !r.id.some(idless)) continue;
      if (j > 0) yield;
      if (counts && past() && need.every(function (x) { return r[x]; })) {
        const n = countTabs(kind, a, r, need);
        if (n != null) { s.more = n; return; }
        counts = false;
      }
      try { r[k] = bulkRead(ap.windows, kind, k); } catch (e) { bulk = false; if (!s.err && e && UNLISTED.indexOf(e.errorNumber) >= 0) s.err = e.message + " (" + e.errorNumber + ")"; }
      if (bulk && ((k === "url" && misses(a.urlContains, r.url)) || (k === "title" && misses(a.titleContains, r.title)))) return;
      if (bulk && j === 0) s.sure = surely(kind, a, r[k], k);
    }
    if (!bulk) yield;
    if (!bulk || !bulkRows(name, kind, r, s.rows)) {
      yield* walkWindows(ap, name, kind, s.rows);
    }
    s.sure = s.rows.filter(function (row) { return matches(a, row.url, row.title); }).length;
    if (s.rows.length) s.err = null;
  }

  // new_tab {loft:true}: a new window of the browser on loft's display, made
  // with the display's live bounds where the browser takes them in the make (so
  // it never shows on the user's screens), else moved there at once. A window
  // that won't sit there is closed again. Nothing is activated; a browser that
  // was in front gets the user's own window back in front of the new one.
  // Chromium brings itself forward making it (as for a tab), which is why
  // new_tab {loft} outside Safari runs only under the user's focus grant or
  // while the user is away (userAway).
  const LOFT_GONE = "no_browser: the loft is down (its display is gone); ask for a size and perch makes one: new_tab {url, loft:\"1280x800\"}";
  function loftRect(L) {
    let b = null, v = 0, m = 0;
    try { b = $.CGDisplayBounds(L.displayId); v = Number($.CGDisplayVendorNumber(L.displayId)); m = Number($.CGDisplayModelNumber(L.displayId)); } catch (e) {}
    if (!b || !(b.size.width > 0 && b.size.height > 0) || v !== 0x6c66 || m !== 0x7466) throw new Error(LOFT_GONE);
    return { x: b.origin.x, y: b.origin.y, w: b.size.width, h: b.size.height };
  }
  // The user is away: the screen is locked, or no HID input for AWAY_SECS while
  // nothing of theirs keeps the display awake (displayHeld). A raise
  // then interrupts no one, so a loft window may use the browser that raises.
  // Input is read per real type (keys, clicks, moves, drags, scrolls): the
  // any-type counter also counts null events, which a process's first posted
  // event and other background work reset every few seconds.
  const AWAY_SECS = 300;
  const INPUT_TYPES = [1, 3, 25, 5, 6, 7, 27, 10, 12, 22, 23, 24];
  function userAway() {
    if (sessionLocked()) return true;
    if (displayHeld()) return false;
    try {
      ObjC.import("CoreGraphics");
      for (let i = 0; i < INPUT_TYPES.length; i++) if (Number($.CGEventSourceSecondsSinceLastEventType(1, INPUT_TYPES[i])) < AWAY_SECS) return false;
      return true;
    } catch (e) { return false; }
  }
  // Something keeps the display awake for the user: a playing video, a call, a
  // slideshow. A movie's viewer sends no input for hours, so a quiet HID alone
  // would call them away. caffeinate's holds are agents' (perch's own among
  // them), not the user's. Unreadable counts as held: that only errs toward present.
  function displayHeld() {
    try {
      ObjC.bindFunction("IOPMCopyAssertionsByProcess", ["int", ["void **"]]);
      const r = Ref();
      if ($.IOPMCopyAssertionsByProcess(r) !== 0) return true;
      const lists = ObjC.castRefToObject(r[0]).allValues;
      for (let i = 0; i < lists.count; i++) {
        const held = (ObjC.deepUnwrap(lists.objectAtIndex(i)) || []).some(function (h) {
          return !!h && /^(PreventUserIdleDisplaySleep|NoDisplaySleepAssertion)$/.test(h.AssertType) && h["Process Name"] !== "caffeinate";
        });
        if (held) return true;
      }
      return false;
    } catch (e) { return true; }
  }
  function openLoftWindow(a, name, kind, ap, P) {
    const R = loftRect(a.loft), B = { x: R.x, y: R.y, width: R.w, height: R.h };
    let before;
    try { before = ap.windows.id(); } catch (e) {}
    if (!Array.isArray(before)) throw new Error("no_browser: cannot list windows in " + name + "; no window made");
    // A grant for another action never turns a background window into an activation.
    // A failed placement may already have raised the app.
    const prior = frontPid() || P.frontPid;
    const pid = P.pid[name] != null ? P.pid[name] : regularPid(name);
    // A focus check must never turn a completed make into a retry.
    let out, failure, warning;
    try { out = loftWindow(a, name, kind, ap, R, B, before, pid); }
    catch (e) { failure = e; }
    try { warning = returnLoftFocus(name, kind, ap, P, prior, pid, before, out && out.loftWin.id, R); }
    catch (e) { warning = "could not verify focus after window creation"; }
    if (!out) {
      if (warning) throw new Error((failure && failure.message || String(failure)) + "; " + warning);
      throw failure;
    }
    if (warning) out.warning = warning;
    return out;
  }

  function returnLoftFocus(name, kind, ap, P, prior, pid, before, wid, R) {
    if (P.front === name && prior === P.frontPid) {
      if (wid == null) return;
      const own = ownedIds(name) || [];
      const user = function (id) { return own.indexOf(String(id)) < 0; };
      const users = before.filter(user);
      if (!users.length) return;
      try {
        const current = ap.windows.id();
        if (String(current[0]) !== wid) return;
        // A switch just before make moves one known user window ahead of the
        // others. Never promote a replacement if the inventory also changed.
        const order = current.slice(1).filter(user), userFront = order[0];
        const rest = users.filter(function (id) { return id !== userFront; });
        if (order.length !== users.length || rest.length !== users.length - 1 ||
            rest.some(function (id, i) { return id !== order[i + 1]; })) return "could not verify the user's window after creation";
        if ((frontPid() || prior) !== prior) return;
        ap.windows.byId(userFront).index = 1;
        if (ap.windows.id()[0] === userFront) return;
      } catch (e) {}
      return "could not restore the original browser window";
    }
    // The loft can top the window list without owning the keyboard. Ignore it
    // when the front process isn't available.
    const own = loftOwn;
    const current = function () {
      const f = frontPid();
      if (f != null) return f;
      const wins = Object.assign({}, own && own.wins);
      wins[name] = (wins[name] || []).concat([wid]);
      loftOwn = { wins: wins, rects: ((own && own.rects) || []).concat([R]) };
      try { const p = procs(); return p.front === name ? pid : p.frontPid === pid ? null : p.frontPid; } finally { loftOwn = own; }
    };
    const warning = "creating the window brought the browser to the front";
    let now = current();
    for (let i = 0; kind !== "safari" && now === prior && now !== pid && i < 3; i++) { delay(0.1); now = current(); }
    if (now == null || now !== pid) return;
    if (prior == null || prior === pid) return warning;
    try {
      appKit();
      const previous = $.NSRunningApplication.runningApplicationWithProcessIdentifier(prior);
      if (current() !== pid) return warning + "; focus changed before it could be returned";
      previous.activateWithOptions(0);
    } catch (e) {}
    now = current();
    for (let i = 0; now === pid && i < 5; i++) { delay(0.1); now = current(); }
    if (now !== prior) return now === pid || now == null ? warning : warning + "; another app now has focus";
    if (!userAway()) return warning + " for a moment; perch gave the front back to the app the user was in";
  }

  function loftWindow(a, name, kind, ap, R, B, before, pid) {
    // Live (Safari 26): `make new window` throws yet leaves a window with no tab,
    // which nothing pushed into ever shows, so Safari makes a document instead.
    const via = kind === "safari" ? "document" : "window";
    let fresh;
    try {
      if (via === "document") ap.Document({ url: a.url }).make();
      else ap.Window({ bounds: B }).make();
      fresh = ap.windows.id().filter(function (id) { return before.indexOf(id) < 0; });
    } catch (e) {}
    // A concurrent window could be the user's. Never navigate or close a guess.
    if (!fresh || fresh.length !== 1) throw new Error("window_ambiguous: " + name + " could not confirm a unique new window; check for an extra window");
    const raw = fresh[0];
    const win = ap.windows.byId(raw), wid = String(raw);
    // Wholly on the loft, not just its center: a window hanging past the loft's
    // edge shows on the user's display.
    const placed = function () {
      try { const b = win.bounds(); return b.x >= R.x && b.y >= R.y && b.x + b.width <= R.x + R.w && b.y + b.height <= R.y + R.h; } catch (e) { return false; }
    };
    // A document opens at the browser's default size; the loft's size is the
    // point of being there.
    if (via === "document" || !placed()) {
      try { win.bounds = B; } catch (e) {}
      if (!placed()) {
        try { win.close(); } catch (e) {}
        throw new Error("no_browser: " + name + " would not place its window on the loft; nothing was left open");
      }
    }
    if (via === "window") win.tabs[0].url = a.url;
    let tabId = null;
    if (kind === "safari") {
      const urls = win.tabs.url();
      urls[0] = urls[0] || a.url;
      tabId = safariHandle(wid, 0, urls[0]);
      counted(tabId, urls, 0);
    } else {
      tabId = handle(name, win.tabs.id()[0]);
    }
    return { app: name, tabId, loftWin: { id: wid, rect: R }, __pid: pid };
  }

  // The desk: a Chromium loft window perch is done with is parked on its loft, blank,
  // for the next new_tab {loft} of that browser and size; loading a url from its page
  // raises nothing, where making a window raises Chromium (live, Canary). Parking
  // clears the page's sessionStorage and window.name, then leaves it for about:blank
  // from the page; a tab that doesn't get there (a dialog, a leave-page sheet, a page
  // JS can't run in) is not parked.
  function pageGo(name, win, wid, raw, js) {
    const tab = win.tabs.byId(raw);
    const t = { app: name, kind: "chrome", tabId: raw, win: win, tab: tab, winId: wid };
    try { return String(soleInstance(t) ? asExecute(t, js, POLL_EXEC_SECS, "window id " + asQuote(wid)) : tab.execute({ javascript: js })) === "ok"; }
    catch (e) { return isNoReply(e) ? null : false; }
  }
  function tabUrlIs(win, raw, want, tries) {
    for (let i = 0; i < tries; i++) {
      try { if (String(win.tabs.byId(raw).url()) === want) return true; } catch (e) { return false; }
      if (i + 1 < tries) delay(0.05);
    }
    return false;
  }
  // The parked tab's raw id, or null when the window wasn't parked.
  function parkWin(name, win, wid) {
    const PARK_JS = 'try{sessionStorage.clear()}catch(e){}try{window.name=""}catch(e){}location.replace("about:blank");"ok"';
    let ids = [];
    try { ids = win.tabs.id(); } catch (e) {}
    if (KIND[name] !== "chrome" || ids.length !== 1) return null;
    if (pageGo(name, win, wid, ids[0], PARK_JS) === false) return null;
    return tabUrlIs(win, ids[0], "about:blank", 10) ? ids[0] : null;
  }
  // a.rects as they were when perch placed its windows, and each of a.displays' frames
  // as it is now: macOS shifts a loft display when another one comes or goes.
  function loftRectsNow(a) {
    return (a.rects || []).concat(displayRects(a.displays));
  }
  // The live frames of the loft displays named (a.lofts: every loft's). macOS moves a
  // window from one loft onto another as they come and go; perch's window still is its own.
  function displayRects(ids) {
    const out = [];
    (ids || []).forEach(function (d) { try { out.push(loftRect({ displayId: d })); } catch (e) {} });
    return out;
  }
  function wholly(R, b) { return b.x >= R.x && b.y >= R.y && b.x + b.width <= R.x + R.w && b.y + b.height <= R.y + R.h; }

  globalThis.__perch = {
    // Run by the daemons' handshake, so no call pays the AppKit import; one-shot
    // runs keep it lazy.
    warm() { try { appKit(); } catch (e) {} },
    shotHelper: shotHelper,
    helperServe: helperServe,
    takeNote() { const n = note; note = null; return n; },
    lateArm(t) { late = t; lateHeld = null; },
    loftArm(x) { loftOwn = x; gens = (x && x.gens) || {}; },
    userAway() { return userAway(); },
    dialogs(a) {
      const found = provenDialogs(a.target).map(function (d) { return { kind: d.kind, message: d.message }; });
      const s = found.length ? null : leavePrompt(a.target);
      return s ? [{ kind: "leave", message: s.message }] : found;
    },
    answerDialog: answerDialog,
    chooser: chooser,
    // Node filters and cuts the rows at `limit`; `more` counts matches past it.
    listTabs(a) {
      const P = procs(), names = candidates(P, a.app);
      const slots = names.map(function () { return { rows: [], more: 0, sure: 0 }; });
      // Earlier browsers are sure to fill `limit`, so none of slot k's rows would show.
      const past = function (k) {
        if (a.limit == null) return false;
        let n = 0;
        for (let j = 0; j < k; j++) n += slots[j].sure;
        return n >= a.limit;
      };
      // Browsers take turns, one Apple Event each: each answers at its own next
      // display frame, so the turns overlap instead of queueing.
      let live = names.map(function (name, k) {
        return lister(app(name), name, KIND[name], a, slots[k], function () { return past(k); });
      });
      while (live.length) live = live.filter(function (g) { return !g.next().done; });
      const res = {
        rows: slots.reduce(function (out, s) { return out.concat(s.rows); }, []),
        more: slots.reduce(function (n, s) { return n + s.more; }, 0),
      };
      const failed = names.map(function (name, k) { return slots[k].err ? { app: name, error: slots[k].err } : null; }).filter(Boolean);
      if (failed.length) res.failed = failed;
      return res;
    },
    // a.reread: a write whose result carries fr (fill's record of what landed) is
    // read again a task later in this same call, on the tab the write ran in (the
    // same window's active tab when untargeted), bounded so a write whose change
    // handler navigates costs POLL_EXEC_SECS: its result gets rr, the re-read's
    // answer, {dropped} for no reply, or null when it could not run.
    evalJs(a) {
      const at = a.reread ? {} : undefined;
      const q = quickExec(a.target, a.js, at);
      let t = null, v;
      if (q) v = q.v;
      else {
        t = resolve(a.target);
        v = exec(t, a.js);
      }
      if (!a.reread) return v;
      let o = null;
      try { o = JSON.parse(String(v)); } catch (e) {}
      if (!o || typeof o !== "object" || o.fr == null) return v;
      // Safari (and a Chromium app with a second instance running) have
      // no bounded page call, and an unbounded re-read behind a navigating change
      // handler waits out the 2-minute default: none is sent there ({unbounded}).
      const js = a.reread.split(FR_TOK).join(JSON.stringify(o.fr));
      let x = { unbounded: true };
      if (t ? pinned(t) : at.kind === "chrome" && soleInstance(at)) {
        try { x = JSON.parse(String(t ? pollExec(t, js, POLL_EXEC_SECS) : boundedAt(at, js))); }
        catch (e) { x = isNoReply(e) ? { dropped: true } : null; }
      }
      o.rr = x;
      return JSON.stringify(o);
    },
    // fill_reread's last read of a record still inside its watch when the first
    // re-read ran, sent after Node waited the watch out: bounded, {dropped} for
    // no reply, {unbounded} where no bounded page call exists.
    reread(a) {
      const t = pageTarget(a.target, "fill");
      if (!pinned(t)) return JSON.stringify({ unbounded: true });
      try { return pollExec(t, a.js, POLL_EXEC_SECS); }
      catch (e) { if (isNoReply(e)) return JSON.stringify({ dropped: true }); throw e; }
    },
    // eval_js {awaitPromise} and {world:"main"}: the kick (never sent twice) runs
    // the code and answers like a read; reads poll until the outcome is there.
    // Returns "i" and the isolated world's outcome (awaitPromise's, or perch's
    // own error from the main-world kick), or "m" and the JSON text the page's
    // world wrote, read on from each part's end so no reply carries more than
    // one part. A main-world call that ends before reading its result in full
    // drops its slot (a.drop), which otherwise keeps the element and its result
    // alive until the page unloads; not when the page stopped answering, where
    // the drop could hang too.
    evalKicked(a) {
      const main = a.world === "main", what = main ? "world main" : "awaitPromise";
      const t = pageTarget(a.target, "eval_js", main), start = Date.now();
      // a.deadline: a resumed job's end, set by the call that kicked it.
      if (a.deadline != null) a.timeout = Math.max(1, a.deadline - start);
      const read = function (off) { return a.read.split(MW_OFF).join(String(off)); };
      const dropped = function (err) { try { pollExec(t, a.drop, POLL_EXEC_SECS); } catch (e) {} return err; };
      let ran = true, v = null;
      // a.resume: wait {job} picks up a kick an earlier call sent.
      if (!a.resume) {
        try { v = pollValue(pollExec(t, a.kick, Math.max(0.1, Math.min(POLL_EXEC_SECS, a.timeout / 1000)))); }
        catch (e) { if (!isNoReply(e)) throw e; ran = false; }
      }
      // A result the kick answered in full needs no more page JS, and no tab read.
      if (v == null) {
        pinFront(t);
        // a.budget: this call's share of the timeout, after which it answers "p" (pending).
        const share = a.budget != null && a.budget < a.timeout;
        const r = poll(t, read(0), share ? a.budget : a.timeout, pace, false, null, start);
        if (!r && share) return "p" + (a.deadline != null ? a.deadline : start + a.timeout);
        if (!r) {
          const err = ranOut("timeout: eval_js (" + what + ") timed out after " + (a.total || a.timeout) + "ms; the code " + (ran ? "ran" : "may have run") + " and may still be running, so check the page before running it again" + (main ? "" : "; background tabs throttle timers, so avoid page sleeps or activate the tab"));
          throw pollSilent || !main ? err : dropped(err);
        }
        v = r.value;
      }
      if (v.__perch_gone) throw new Error("timeout: eval_js (" + what + ") lost its result before " + (main ? "it" : "the promise") + " settled" + MAY_HAVE_RUN + NAV_SPLIT);
      if (v.__perch_blocked) throw new Error("tab_not_scriptable: eval_js world:\"main\" can't run on this page: " + (MW_BLOCKED[v.__perch_blocked] || MW_BLOCKED.csp) + "; nothing ran");
      if (!main || v.p == null) return "i" + JSON.stringify(v);
      const parts = [v.p];
      for (let end = v.end; end < v.len;) {
        pinFront(t);
        if (Date.now() - start > a.timeout + MW_READ_MS) throw dropped(new Error("timeout: eval_js (world main) could not read its " + v.len + "-char result in time; the code ran"));
        let x;
        try { x = readExec(t, read(end)); }
        catch (e) { throw isStale(e) || held(e) || isNoReply(e) ? e : dropped(e); }
        if (!x || x.p == null || x.len !== v.len) throw dropped(new Error("timeout: eval_js (world main) lost its result while reading it; the code ran"));
        parts.push(x.p);
        end = x.end;
      }
      return "m" + parts.join("");
    },
    // One event when the page is already there; then polls at `pace`.
    wait(a) {
      const start = Date.now();
      if (a.quiet) return waitQuiet(a, start, 50);
      // With a.tok the page answers {tok} while pending: only a seen, lost or
      // foreign-token answer ends the wait.
      // With a.expr the page answers {y, v}, {n} or {x} (Node's waitExpr); `last`
      // keeps the latest answer for the timeout.
      let last = null;
      const done = a.tok ? function (v) { return !!v && (!!v.seen || !!v.lost || v.tok !== a.tok); }
        : a.expr ? function (v) { if (v) last = v; return !!v && !!v.y; } : null;
      let q = null, r = null;
      // A hinted Chromium handle's first poll is quickExec's one event, bounded.
      const w = a.target || {};
      const hinted = w.tabId != null && w.windowId == null && w.tabIndex == null && hints[w.tabId];
      if (!hinted) { try { q = quickExec(a.target, a.js); } catch (e) {} }
      const v = q && pollValue(q.v);
      if (done ? done(v) : v != null && v !== false) r = { value: v, waited: 0 };
      else {
        const t = pageTarget(a.target, "wait");
        if (q) delay(0.05);
        r = poll(t, a.js, a.timeout, a.interval || pace, false, done, start);
        if (r) r.waited = Date.now() - start;
      }
      if (!r) throw ranOut("timeout: wait timed out after " + a.timeout + "ms" + (a.expr ? lastSeen(last) : ""));
      if (r.value && r.value.bad && a.selector) throw new Error("wait: bad selector: " + a.selector);
      if (r.value && r.value.__perch_error) throw new Error("wait: the page script failed on this page (" + faultName(r.value) + "); nothing verified");
      return r;
    },
    // One round trip: stamp the current document, start the load, then wait until a
    // document without the stamp reports readyState 'complete'. Checking readyState
    // alone can read the OLD document's 'complete' right after the load starts.
    navigate(a) {
      loadable("navigate", a.url);
      const t = hintedTab(a.target) || resolve(a.target);
      const deadline = Date.now() + a.timeout;
      // Each page-JS call gets at most NAV_EXEC_SECS, and never more than the time
      // left, so one unanswered execute can't carry navigate past its timeout.
      const secsLeft = function (cap) { return Math.max(0.1, Math.min(cap, (deadline - Date.now()) / 1000)); };
      const run = function (js) { return execWithin(t, js, secsLeft(NAV_EXEC_SECS)); };
      let canEval = true;
      // Reads of the tab. A closed Chromium tab is stale_tab. `read` makes any other
      // failure unknown (null).
      const tabRead = function (f) { return t.kind === "chrome" ? onTab(t, f) : f(); };
      const read = function (f) { try { return tabRead(f); } catch (e) { if (isStale(e)) throw e; return null; } };
      const token = "n" + Date.now() + Math.random().toString(36).slice(2, 6);
      // The page resolves the url against its own location, so a #fragment change is
      // recognized as same-document even when the two spellings differ.
      // Chrome raises its window when AppleScript sets a tab's url, so the page starts
      // the load itself (the reply ends in '!') when it can; a page can't open data:,
      // javascript: or browser URLs that way, and a file: URL only from a file: page.
      let r = null, wasLoading = false, preUrl = null;
      if (canEval && t.kind !== "safari") {
        // Chrome answers both in one properties() event.
        const p = t.kind === "chrome" ? read(function () { return t.tab.properties(); }) : null;
        if (p && p.url != null) { wasLoading = !!p.loading; preUrl = String(p.url); }
        else {
          wasLoading = !!read(function () { return t.tab.loading(); });
          preUrl = read(function () { return String(t.tab.url()); });
        }
      }
      const fromPage = /^(https?:\/\/|about:blank$)/i.test(a.url) || (/^file:/i.test(a.url) && preUrl != null && /^file:/i.test(preUrl));
      // Chromium runs no page JS on its own pages (new tab, settings).
      const ownPage = t.kind === "chrome" && canEval && preUrl != null && BROWSER_PAGE.test(preUrl);
      if (ownPage) canEval = false;
      // Setting the url raises a Chromium window (Safari's did not, live), so without
      // raise:true it is set only when that window is already the front one.
      // `now`: re-read the front window, since the page's retries can outlast the
      // window order resolve saw.
      const mayRaise = function (now) {
        if (a.raise || t.kind === "safari") return true;
        const P = procs();
        if (P.front !== t.app || P.dupe[t.app] || t.w !== 0) return false;
        if (!now) return true;
        try { return String(app(t.app).windows[0].tabs.byId(t.tabId).id()) === String(t.tabId); } catch (e) {
          // Not in the front window: moved behind another, or closed (stale_tab).
          if (noSuchObject(e) && t.tabId != null) { try { resolve({ tabId: handle(t.app, t.tabId) }); } catch (x) { if (isStale(x)) throw x; } }
          return false;
        }
      };
      const refuse = function (code, why) {
        return new Error(code + ": " + why + "; loading it from outside the page would bring the browser to the front: pass raise:true to allow that, or activate_tab first");
      };
      if (ownPage && !mayRaise()) throw refuse("tab_not_scriptable", "navigate can't run page JS on the browser's own pages (new tab, settings)");
      if (!canEval && !mayRaise()) throw refuse("tab_not_visible", "navigate can't run page JS in a tab its window doesn't show");
      if (canEval && !fromPage && !mayRaise()) throw refuse("tab_not_visible", "a page can only load an absolute http(s) URL, about:blank, or (from a file:// page) another file:// URL itself");
      const q = JSON.stringify(a.url), tok = JSON.stringify(token);
      // On a retry, a document without the stamp is the one the lost call's load
      // committed when it shows the URL asked for (unless the tab already showed it),
      // or, when the tab wasn't loading before, any other URL: a redirect.
      const arrived = function () {
        const pre = JSON.stringify(preUrl);
        return "var h=null;try{h=new URL(" + q + ",location.href).href}catch(e){}" +
          "if(location.href===h&&h!==" + pre + (wasLoading || preUrl == null ? "" : "||location.href!==" + pre) + ")return 'stamped!';";
      };
      // Answers are kept by token in window.__perch_nav, and one starting "stamped"
      // marks the document this call is leaving: another server navigating the same
      // document adds its own and never replaces this call's.
      // The stamp call keeps its answer on the page, so a retry that reaches the same
      // document repeats that answer instead of starting a second load.
      const stamp = function (retry) {
        return "(function(){var k=" + tok + ",o=window.__perch_nav=window.__perch_nav||{};if(o[k])return o[k];" + (retry ? arrived() : "") +
          "var r=(function(){var s='stamped';try{var u=new URL(" + q + ",location.href);" +
          "if(u.hash&&u.href.split('#')[0]===location.href.split('#')[0])s='same'}catch(e){}" +
          // A Navigation API listener added after the page's own sees whether the
          // page cancelled the load.
          (fromPage ? "var c=false,n=window.navigation,f=function(e){c=e.defaultPrevented};try{n.addEventListener('navigate',f)}catch(e){}" +
            "try{location.assign(" + q + ")}catch(e){return s}finally{try{n.removeEventListener('navigate',f)}catch(e){}}return c?s:s+'!'" : "return s") +
          "})();return o[k]=r})()";
      };
      let lastErr = null;
      const tryRun = function (js, secs) {
        try { return String(execWithin(t, js, secsLeft(secs || NAV_EXEC_SECS))); }
        catch (e) { if (isStale(e)) throw e; lastErr = e; return null; }
      };
      if (canEval) r = tryRun(stamp(false));
      // A reply lost as the new document replaced the old one still started the load:
      // the tab is loading, or a document without the stamp answers from another URL.
      // A tab already loading before the stamp shows both for its earlier load.
      let viaPage = /!$/.test(r || "");
      if (canEval && fromPage && r == null && t.kind !== "safari" && !wasLoading) {
        try { viaPage = tabRead(function () { return t.tab.loading(); }) || (preUrl != null && String(tabRead(function () { return t.tab.url(); })) !== preUrl && String(run("String(/^st/.test((window.__perch_nav||{})[" + tok + "]))")) === "false"); } catch (e) { if (isStale(e)) throw e; }
      }
      // Still unproven: the page was busy, slow, or its reply was lost. Ask again with
      // more time before anything loads the url from outside the page.
      if (canEval && fromPage && r == null && !viaPage && t.kind !== "safari") {
        for (let secs = POLL_EXEC_SECS; r == null && secs <= 2 * POLL_EXEC_SECS && Date.now() < deadline; secs *= 2) r = tryRun(stamp(true), secs);
        viaPage = /!$/.test(r || "");
      }
      // A bounded execute that failed fast says nothing about the page, so the stamp
      // goes once more, bounded; a page that already took it repeats its answer. Only
      // a failure that repeats (the handler didn't compile, JS from Apple Events off)
      // takes the plain path, whose error says which. It has no Apple Event timeout,
      // so a page hung there is ended by the runtime's own, coded timeout.
      if (canEval && r == null && !viaPage && pinned(t) && lastErr && !isNoReply(lastErr)) {
        r = tryRun(stamp(true), POLL_EXEC_SECS);
        if (r == null && !isNoReply(lastErr)) {
          try { r = String(exec(t, stamp(true))); } catch (e) {
            if (isStale(e)) throw e;
            lastErr = e && e.errorNumber === -1712 ? new Error(NO_REPLY + "the Apple Event timeout") : e;
          }
        }
        viaPage = /!$/.test(r || "");
      }
      // `href`: the document the check found; `stayed`: the tab's url when loading
      // settled with it still on the one it had before.
      const result = function (waited, href, stayed) {
        const o = { waited: waited, tabId: handleOf(t, true) };
        if (href != null) o.href = href;
        if (stayed != null) o.stayed = stayed;
        if (!viaPage && t.kind !== "safari") o.warning = "navigating from outside the page may bring the browser to the front";
        return o;
      };
      if (!viaPage && !mayRaise(true)) {
        // Only a page-started load can have begun; anything else went nowhere.
        if (!canEval || !fromPage) throw refuse("tab_not_visible", "the tab's window is no longer in front");
        if (r != null) throw refuse("tab_not_visible", "the page refused or cancelled the load");
        // A fast failure the page itself doesn't answer through either (JS from Apple
        // Events off) is reported as the plain path's error; a page that answers, or
        // is only slow, is a timeout.
        if (lastErr && !isNoReply(lastErr)) {
          let answers = true;
          try { execWithin(t, "1", secsLeft(NAV_EXEC_SECS)); } catch (e) { if (isStale(e)) throw e; answers = isNoReply(e); }
          if (!answers) throw lastErr;
        }
        throw refuse("timeout", HANG.noAnswer + ", so the load may or may not have started; check the tab's url before retrying");
      }
      // Setting the url raises the window and reorders the list, so the bounded
      // checks after it name the window by id.
      if (!viaPage) {
        if (t.kind === "chrome" && t.winId == null) { try { onTab(t, function () { t.winId = t.win.id(); }); } catch (e) { if (isStale(e)) throw e; } }
        onTab(t, function () { t.tab.url = a.url; });
      }
      if (/^same/.test(r || "")) return result(true);
      const failed = function () { return Object.assign(result(true), { loadFailed: true }); };
      // The tab shows another url while the old document still answers, so the load
      // never committed. `after`: the time spent, when that is before the deadline.
      const notCommitted = function (u) { return Object.assign(result(false), { notCommitted: String(u) }, Date.now() < deadline ? { after: Date.now() - deadline + a.timeout } : {}); };
      // Loading read settled twice in a row, 300ms or more after t0.
      const idler = function (t0) { let n = 0; return function (busy) { if (Date.now() - t0 > 300 && busy != null) n = busy ? 0 : n + 1; return n >= 2; }; };
      const checkable = ownPage;
      if (!canEval && !checkable) return result(false);
      // A failed load commits the browser's error page: chrome-error://chromewebdata/,
      // or a safari-resource: document.
      const check = "(function(){try{var o=/^st/.test((window.__perch_nav||{})[" + tok + "]);return JSON.stringify({done:!o&&document.readyState==='complete',href:location.href,old:o" +
        ",err:location.protocol==='chrome-error:'||/^safari-resource:/i.test(location.href)})}catch(e){return 'null'}})()";
      const start = Date.now();
      // Sleeps `step` seconds, doubled each round once NAV_FAST_MS has passed, never past `until`.
      const backoff = function (step) {
        return function (until) {
          if (Date.now() - start >= NAV_FAST_MS) step = Math.min(step * 2, NAV_POLL_MAX);
          delay(Math.max(0, Math.min(step, (until - Date.now()) / 1000)));
        };
      };
      // Page JS sent before the new document commits may never be answered, and
      // Chromium's `loading` is already true when setting url returns, so hold off
      // while it is. Only for NAV_GATE_MS: subframe navigations can keep it true
      // after the document is complete, and a slow server's commit is covered by
      // the bounded execute.
      if (t.kind !== "safari") {
        const nap = backoff(0.02);
        for (;;) {
          const busy = read(function () { return t.tab.loading(); });
          if (!busy || Date.now() - start >= NAV_GATE_MS || Date.now() >= deadline) break;
          nap(Math.min(start + NAV_GATE_MS, deadline));
        }
      }
      let lastC = null;
      const asked = function (x) { return x === a.url || x.replace(/\/$/, "") === a.url.replace(/\/$/, ""); };
      // No check proved the new document complete; the tab reads url `u`, loading
      // `busy`. Chromium shows a page-started load's pending url while the old
      // document answers, so a moved url is committed only once a check answered
      // from a new document, or the page, asked once more, no longer answers as the
      // stamped one (waited only if complete). Safari has no loading read.
      const decide = function (u, busy) {
        if (u == null) return result(false);
        const old = !!(lastC && lastC.old);
        if (u === preUrl || (old && u === lastC.href)) return busy === true ? notCommitted(u) : result(false, null, u);
        if (lastC && !old) return lastC.err ? failed() : result(true, u);
        if (busy !== false && !(busy === true && viaPage && asked(u))) return notCommitted(u);
        let c = null;
        try { c = JSON.parse(String(execWithin(t, check, NAV_EXEC_SECS))); } catch (e) { if (isStale(e)) throw e; }
        if (c && c.old) return notCommitted(u);
        if (c && c.err) return failed();
        return result(!!(c && c.done), c ? String(c.href) : u);
      };
      const settled = idler(start);
      // An error page can be a step on the way (a redirect hop that failed and was
      // retried, an interstitial): it counts once it has stood ERR_SETTLE_MS with
      // the tab not loading. `errAt`: when the current one was first seen.
      let errAt = null;
      const nap = backoff(0.05);
      while (Date.now() < deadline) {
        let c = null;
        try { c = JSON.parse(String(run(check))); } catch (e) { if (isStale(e)) throw e; }
        if (c) lastC = c;
        if (c && c.done && !c.err) return result(true, String(c.href));
        if (c && c.done) {
          if (t.kind !== "safari" && read(function () { return t.tab.loading(); })) errAt = null;
          else if (errAt == null) errAt = Date.now();
          else if (Date.now() - errAt >= ERR_SETTLE_MS) return failed();
          delay(0.15);
          continue;
        }
        errAt = null;
        // A download or 204 never replaces the document; Chrome's `loading` settles.
        // So does a load the page dropped, so it counts only if the tab's URL moved.
        if (t.kind !== "safari" && Date.now() - start > 300 && settled(read(function () { return t.tab.loading(); }))) {
          return decide(read(function () { return String(t.tab.url()); }), false);
        }
        nap(deadline);
      }
      if (errAt != null) return failed();
      // At the deadline, only when the last check that answered still found the
      // stamped document: a url and a loading read, made only here.
      if (lastC && lastC.old) {
        const p = t.kind === "chrome" ? read(function () { return t.tab.properties(); }) : null;
        if (p && p.url != null) return decide(String(p.url), !!p.loading);
        return decide(read(function () { return String(t.tab.url()); }), t.kind === "safari" ? null : read(function () { return t.tab.loading(); }));
      }
      return result(false);
    },
    // Browsers may show the tab they just made; new_tab puts back the tab the window
    // showed. It can't undo a raise without activating an app, so it reports one.
    newTab(a) {
      loadable("new_tab", a.url);
      const P = procs();
      let name = a.app || defaultBrowser(P);
      let kind = KIND[name];
      let ap = app(name);
      if (!ap.running()) throw new Error("no_browser: " + name + " must already be running (new_tab never launches it)");
      if (a.loft) {
        // Chromium keeps the window, and the user's sign-ins, even without the grant: live,
        // every way to make its window raised it, and Safari's showed on the user's display
        // signed out, so a raise given back at once beats both (GOALS.md goal 1).
        // A hidden app's windows don't paint, the loft's included.
        if (kind === "safari") {
          let hid = false;
          try { appKit(); const l = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(BUNDLE[name]); for (let i = 0; i < Number(l.count); i++) if (l.objectAtIndex(i).isHidden) hid = true; } catch (e) {}
          if (hid) throw new Error("no_browser: Safari is hidden (Cmd-H), so its window on the loft wouldn't paint");
        }
        return openLoftWindow(a, name, kind, ap, P);
      }
      // The first window of the user's they can see: a tab made in a minimized one
      // restores it and brings the browser forward (live, Canary), and perch's own
      // loft windows are skipped. With a loft up, a window of the user's may sit in its
      // zone, off their screens (live: one `open --new-window` made), so bounds are
      // read then too. The one bulk read also counts the windows; when it can't be
      // read, every window counts as on screen.
      let mins = null, wids = null, bounds = null;
      const own = ownedIds(name);
      try { mins = kind === "safari" ? ap.windows.miniaturized() : ap.windows.minimized(); } catch (e) {}
      if (own) { try { wids = ap.windows.id().map(String); } catch (e) {} }
      if (a.lofts && a.lofts.length) { try { bounds = ap.windows.bounds(); } catch (e) {} }
      const count = mins ? mins.length : ap.windows.length;
      if (!count) throw new Error("no_browser: " + name + " needs an existing window (new_tab never makes one)");
      let at = -1, hidden = 0, away = 0;
      for (let i = 0; i < count && at < 0; i++) {
        if (wids && own.indexOf(wids[i]) >= 0) continue;
        if (mins && mins[i]) hidden++;
        else if (bounds && bounds[i] && !userSees(bounds[i], a.lofts)) away++;
        else at = i;
      }
      if (at < 0 && !hidden && !away) throw new Error("no_browser: " + name + "'s only windows are perch's own on the loft, and new_tab never makes one in the user's place; use new_tab {url, loft:true}");
      if (at < 0) throw new Error("no_browser: every " + name + " window of the user's is " + (away ? (hidden ? "minimized or off the user's screens" : "off the user's screens") : "minimized") + ", and new_tab never restores one: a tab is for the user to see, so it opens only in a window they see; ask the user to restore one, or activate_tab {tabId} a tab in it");
      let win, newId = null;
      if (kind === "chrome") {
        win = ap.windows[at];
        let prev = null;
        try { prev = win.activeTabIndex(); } catch (e) {}
        let beforeIds = null;
        try { beforeIds = win.tabs.id(); } catch (e) {}
        // A url set from outside the page raises a Chromium window; a page-started load
        // does not. So Chromium's tab starts on about:blank and its page loads an
        // http(s) url (about:blank can't load a file: one).
        const viaPage = /^https?:\/\//i.test(a.url);
        const tab = ap.Tab({ url: viaPage ? "about:blank" : a.url });
        win.tabs.push(tab);
        // Push appends, so the index still names the tab shown before. Selecting it back
        // happens only under the user's focus grant (new_tab doesn't run without one),
        // and it gives the user back the tab they were working in, which the made tab
        // took over: it serves them, not perch's own tidiness (GOALS.md goal 1).
        if (prev != null) {
          try { if (win.activeTabIndex() !== prev) win.activeTabIndex = prev; } catch (e) {}
        }
        try { newId = tab.id(); } catch (e) {}
        if (newId == null && beforeIds) {
          try { newId = win.tabs.id().find(function (id) { return beforeIds.indexOf(id) < 0; }); } catch (e) {}
        }
        if (newId == null) throw new Error("no_browser: " + name + " made no tab perch could find for " + a.url + "; retry, or use another browser");
        if (viaPage) {
          const nt = win.tabs.byId(newId);
          const t = { app: name, kind: kind, tabId: newId, win: win, tab: nt };
          const js = "location.replace(" + JSON.stringify(a.url) + ");'ok'";
          let started = false;
          try { started = String(soleInstance(t) ? asExecute(t, js, POLL_EXEC_SECS, "window " + (at + 1)) : nt.execute({ javascript: js })) === "ok"; }
          catch (e) {
            // A reply dropped as the new document replaced about:blank: the load started.
            if (isNoReply(e)) { try { started = String(nt.url()) !== "about:blank"; } catch (x) {} }
          }
          // The page couldn't (JS from Apple Events off): set the url, and report a raise.
          if (!started) { try { nt.url = a.url; } catch (e) {} }
        }
      } else {
        // Safari: documents[0].tabs throws under JXA; windows[0].tabs works.
        win = ap.windows[at];
        let created = false, prev = null;
        try { prev = win.currentTab.index(); } catch (e) {}
        try { win.tabs.push(ap.Tab({ url: a.url })); created = true; } catch (e) {}
        if (!created) throw new Error("no_browser: " + name + " could not create a background tab");
        if (prev != null) {
          try { if (win.currentTab.index() !== prev) win.currentTab = win.tabs[prev - 1]; } catch (e) {}
        }
      }
      let tabId = null;
      try {
        if (kind === "safari") {
          const urls = win.tabs.url(), i = urls.length - 1;
          // A tab still loading reads blank: its handle hashes the URL it is loading.
          urls[i] = urls[i] || a.url;
          tabId = safariHandle(win.id(), i, urls[i]);
          counted(tabId, urls, i);
        } else if (newId != null) {
          tabId = handle(name, newId);
          hint(name, newId, at);
        }
      } catch (e) {}
      // __pid: the browser process, which a claim on the tab records (Node strips it).
      const out = { app: name, tabId, __pid: P.pid[name] != null ? P.pid[name] : regularPid(name) };
      if (P.front !== name && procs().front === name) out.warning = "creating the tab brought the browser to the front";
      return out;
    },
    // Raised only where the user sees it: a minimized window is restored, and one off
    // their screens (in a loft's zone) is moved onto the main screen first, or refused.
    activate(a) {
      const t = resolve(a.target);
      // One read for both: properties() carries bounds and the minimized flag.
      const mini = t.kind === "safari" ? "miniaturized" : "minimized";
      let p = null, b = null, moved = false;
      try { p = t.win.properties(); } catch (e) {}
      try { if (p ? p[mini] : t.win[mini]()) t.win[mini] = false; } catch (e) {}
      try { b = p && p.bounds ? p.bounds : t.win.bounds(); } catch (e) {}
      if (b && !userSees(b, a.lofts)) {
        const R = mainScreen();
        if (R) {
          try {
            t.win.bounds = { x: R.x + 60, y: R.y + 60, width: Math.min(b.width, R.w - 120), height: Math.min(b.height, R.h - 120) };
            b = t.win.bounds();
            moved = true;
          } catch (e) {}
        }
        if (!userSees(b, a.lofts)) throw new Error("window_offscreen: the tab's window is off the user's screens (at " + Math.round(b.x) + "," + Math.round(b.y) + ") and would not move onto one; nothing was raised");
      }
      focus(t);
      return moved ? { moved: true } : true;
    },
    // Only by explicit handle: a missing target would resolve to the user's active tab.
    // Closing a window's last tab closes the window.
    closeTab(a) {
      if (!a.target || !a.target.tabId) throw new Error("close_tab requires `tabId`");
      const t = resolve(a.target, true);
      let n = 2;
      try { n = t.win.tabs.length; } catch (e) {}
      // A sweep's close (a.guard) goes only on proof the tab is as perch left it: the same
      // browser process, not shown in its window, on the URL perch saw, not the last tab.
      if (a.guard) {
        const pid = t.P.pid[t.app] != null ? t.P.pid[t.app] : regularPid(t.app);
        let shown = true, url = null;
        try { shown = !!t.shown || (t.kind === "safari" ? t.win.currentTab.index() - 1 === t.idx : String(t.win.activeTab.id()) === String(t.tabId)); } catch (e) {}
        if (pid !== a.guard.pid || shown || n <= 1) return { ok: false };
        try { url = t.tab.url(); } catch (e) {}
        if (url !== a.guard.url) return { ok: false };
      }
      if (n <= 1) {
        // A window perch made on the loft is its own to close with its last tab.
        let wid = null;
        if (mineIds(t.app)) { try { wid = String(t.win.id()); } catch (e) {} }
        if (wid == null || mineIds(t.app).indexOf(wid) < 0) return { ok: false, error: "last tab in its window; closing it would close the window" };
        const raw = a.park ? parkWin(t.app, t.win, wid) : null;
        if (raw != null) {
          if (t.tabId != null) delete hints[handle(t.app, t.tabId)];
          return { ok: true, closed: a.target.tabId, loftParked: { app: t.app, id: wid, base: KEY[t.app] + ":" + raw } };
        }
        t.win.close();
        if (t.tabId != null) delete hints[handle(t.app, t.tabId)];
        return { ok: true, closed: a.target.tabId, loftClosed: { app: t.app, id: wid } };
      }
      t.tab.close();
      if (t.tabId != null) delete hints[handle(t.app, t.tabId)];
      return { ok: true, closed: a.target.tabId };
    },
    // Parks each of a.wins ({app, id}) that still sits wholly on a loft (a.rects); one
    // that won't park closes, as closeLoftWins would.
    parkLoftWins(a) {
      const rects = loftRectsNow(a), any = rects.concat(displayRects(a.lofts));
      return a.wins.map(function (w) {
        const out = { app: w.app, id: w.id, base: null, closed: false };
        if (!alive(w.app)) return out;
        try {
          const win = app(w.app).windows.byId(Number(w.id)), b = win.bounds();
          if (!any.some(function (r) { return centerIn(r, { x: b.x, y: b.y, w: b.width, h: b.height }); })) return out;
          const raw = rects.some(function (r) { return wholly(r, b); }) ? parkWin(w.app, win, String(w.id)) : null;
          if (raw != null) out.base = KEY[w.app] + ":" + raw;
          else { win.close(); out.closed = true; }
        } catch (e) {}
        return out;
      });
    },
    // new_tab {loft} from the desk: the first of a.cands ({app, id, raw, displayId}) of the
    // browser asked for (or the default one) that is still as parked (wholly on its live
    // loft, one tab, that tab, blank) loads a.url from its page. `bad`: the ones that
    // weren't, or wouldn't load, for Node to close. No hit: Node makes a window.
    loftReuse(a) {
      loadable("new_tab", a.url);
      const P = procs(), name = a.app || defaultBrowser(P), bad = [];
      if (KIND[name] !== "chrome" || !alive(name, P)) return { hit: null, bad: bad };
      const ap = app(name);
      for (let i = 0; i < a.cands.length; i++) {
        const c = a.cands[i];
        if (c.app !== name) continue;
        let R = null, win = null, ok = false;
        try {
          R = loftRect({ displayId: c.displayId });
          win = ap.windows.byId(Number(c.id));
          const ids = win.tabs.id();
          ok = wholly(R, win.bounds()) && ids.length === 1 && String(ids[0]) === String(c.raw) && tabUrlIs(win, ids[0], "about:blank", 1);
          if (ok && a.url !== "about:blank") {
            let go = pageGo(name, win, String(c.id), ids[0], "location.replace(" + JSON.stringify(a.url) + ");'ok'");
            if (go === null) go = !tabUrlIs(win, ids[0], "about:blank", 1);
            ok = go;
          }
          if (ok) return { hit: { app: name, tabId: handle(name, ids[0]), loftWin: { id: String(c.id), rect: R }, __pid: P.pid[name] != null ? P.pid[name] : regularPid(name) }, bad: bad };
        } catch (e) {}
        bad.push(c.id);
      }
      return { hit: null, bad: bad };
    },
    // How many browser windows have their center on loft display a.displayId now;
    // 0 once it is no loft's. Taking a loft down moves those onto the user's screen.
    loftOccupied(a) {
      let R = null;
      try { R = loftRect({ displayId: a.displayId }); } catch (e) { return 0; }
      let n = 0;
      BROWSERS.forEach(function (b) {
        if (!alive(b.app)) return;
        app(b.app).windows.bounds().forEach(function (x) { if (x && centerIn(R, { x: x.x, y: x.y, w: x.width, h: x.height })) n++; });
      });
      return n;
    },
    // Desk windows ({app, id, displayId}) another perch left: each closes only while its
    // center sits on that display or another loft's (a.lofts), and only while it is still a loft's.
    closeDeskWins(a) {
      return a.wins.map(function (w) {
        let closed = false;
        try {
          const rects = displayRects([w.displayId].concat(a.lofts || []));
          if (rects.length && alive(w.app)) {
            const win = app(w.app).windows.byId(Number(w.id)), b = win.bounds();
            if (rects.some(function (R) { return centerIn(R, { x: b.x, y: b.y, w: b.width, h: b.height }); })) { win.close(); closed = true; }
          }
        } catch (e) {}
        return { app: w.app, id: w.id, closed: closed };
      });
    },
    // Each of perch's loft windows (a.wins) that still sits on a loft (a.rects) closes;
    // one that moved off it may be the user's now, or another window with a reused id.
    closeLoftWins(a) {
      const out = [], rects = loftRectsNow(a).concat(displayRects(a.lofts));
      Object.keys(a.wins).forEach(function (name) {
        if (!alive(name)) { a.wins[name].forEach(function (id) { out.push({ app: name, id: id, closed: false }); }); return; }
        a.wins[name].forEach(function (id) {
          let closed = false;
          try {
            const w = app(name).windows.byId(Number(id)), b = w.bounds();
            if (rects.some(function (r) { return centerIn(r, { x: b.x, y: b.y, w: b.width, h: b.height }); })) { w.close(); closed = true; }
          } catch (e) {}
          out.push({ app: name, id: id, closed: closed });
        });
      });
      return out;
    },
    // A window handed to the user: onto the main display, inset from its corner and no
    // bigger than it, behind the app in front. Setting bounds raises nothing. With
    // a.hold (the handoff loft's display) it waits there instead, for that loft's
    // holder to bring every window over at once by taking the loft down.
    loftHandOff(a) {
      if (!alive(a.app)) return { moved: false };
      let R = null;
      try {
        if (a.hold != null) R = loftRect({ displayId: a.hold });
        else { appKit(); const f = $.NSScreen.screens.objectAtIndex(0).frame; R = { x: 0, y: 0, w: Number(f.size.width), h: Number(f.size.height) }; }
      } catch (e) {}
      if (!R) return { moved: false };
      try {
        const w = app(a.app).windows.byId(Number(a.id)), b = w.bounds();
        const W = Math.min(b.width, R.w - 120), H = Math.min(b.height, R.h - 120);
        w.bounds = { x: R.x + 60, y: R.y + 60, width: W, height: H };
        const n = w.bounds();
        const on = n.x >= R.x && n.y >= R.y && n.x + n.width <= R.x + R.w && n.y + n.height <= R.y + R.h;
        return a.hold != null ? { held: on } : { moved: on };
      } catch (e) { return { moved: false }; }
    },
    // The window a loft page's click opened (a.tabId), moved onto the loft its opener
    // (window a.opener of a.app) sits on, by bounds alone, which raise nothing. Only a
    // window holding that one tab is moved: {same} when it is the opener's or already
    // perch's, {id, rect} when placed, {why} when left where it is.
    loftAdopt(a) {
      const name = a.app, ap = app(name), h = parseHandle(a.tabId);
      if (!h || h.app !== name) return { why: "it opened in another browser" };
      let win = null, wid = null;
      if (KIND[name] === "safari") {
        const m = /^(\d+)\.(\d+)\.(.*)$/.exec(h.raw);
        if (!m) return { why: "its tab can't be told apart" };
        win = ap.windows.byId(Number(m[1])); wid = m[1];
        const urls = win.tabs.url();
        if (String(wid) === String(a.opener) || (ownedIds(name) || []).indexOf(String(wid)) >= 0) return { same: true };
        if (urls.length !== 1) return { why: "its window holds other tabs" };
        if (fp(urls[0]) !== m[3]) return { why: "its window's tab can't be proven the click's yet" };
      } else {
        const all = ap.windows.tabs.id();
        let j = -1;
        for (let k = 0; k < all.length && j < 0; k++) if ((all[k] || []).map(String).indexOf(h.raw) >= 0) j = k;
        if (j < 0) return { why: "its tab is gone" };
        // Pinned by id, and proven again through the pin: positions shift as windows open.
        wid = String(ap.windows[j].id());
        if (wid === String(a.opener) || (ownedIds(name) || []).indexOf(wid) >= 0) return { same: true };
        win = ap.windows.byId(Number(wid));
        const ids = win.tabs.id().map(String);
        if (ids.length !== 1 || ids[0] !== h.raw) return { why: "its window holds other tabs" };
      }
      wid = String(wid);
      if (wid === String(a.opener) || (ownedIds(name) || []).indexOf(wid) >= 0) return { same: true };
      const ob = ap.windows.byId(Number(a.opener)).bounds();
      const R = (a.rects || []).filter(function (r) { return centerIn(r, { x: ob.x, y: ob.y, w: ob.width, h: ob.height }); })[0];
      if (!R) return { why: "its opener is no longer on the loft" };
      const b = win.bounds(), w = Math.min(b.width, R.w), ht = Math.min(b.height, R.h);
      try { win.bounds = { x: R.x + Math.round((R.w - w) / 2), y: R.y + Math.round((R.h - ht) / 2), width: w, height: ht }; } catch (e) {}
      const p = win.bounds();
      if (!(p.x >= R.x && p.y >= R.y && p.x + p.width <= R.x + R.w && p.y + p.height <= R.y + R.h)) return { why: "it would not sit on the loft" };
      return { id: wid, rect: R };
    },
    screenState() { return { locked: sessionLocked(), asleep: displayAsleep() }; },
    shotGeom(a) { return shotGeom(a); },
    // The geometry plus, when the runtime could capture, `data` (base64) and
    // `image` {w,h}; without them the caller runs screencapture.
    shot(a) {
      helperOffCall = a.noHelper === true;
      skyOffCall = a.noSky === true;
      if (a.clip) return shotClip(a);
      const I = shotGeom(a), c = capture(I.windowNumber, a.format, a.maxWidth, null, null, I.cgBounds || I.geom);
      if (c.noGrant) return { ok: false, error: SHOT_NO_GRANT };
      if (c.data) { I.data = c.data; I.image = c.image; }
      return I;
    },
    select(a) {
      const t = pageTarget(a.target, a.tool || "select");
      // No start: the caller's own page call already opened the control.
      const r = a.start ? stepRead(t, a.start) : { pending: true };
      if (!r || !r.pending) {
        return r;
      }
      // r.tok (a typeahead's: a.tok, from fill's own page call): the owner token of
      // this call's page state. An answer from another call's state (another perch
      // server's select or fill on this tab) ends the call, with nothing more
      // pressed or posted.
      const tok = r.tok != null ? r.tok : a.tok;
      let lost = false, last = null;
      const own = function (v) { if (tok != null && v && typeof v === "object" && (v.lost || (v.tok != null && v.tok !== tok))) lost = true; return !lost; };
      const until = function (js, ms, step) {
        return poll(t, js, ms, pace, step, function (v) { if (!own(v)) return true; if (v && v.pending) last = v; return v != null && v !== false && !v.pending; });
      };
      const once = function (v) { own(v); return v; };
      return afterStep(a.tool || "select", function () {
        // a.trusted: a control whose synthetic open shows no list of its own gets a
        // trusted click (the tab its window shows only; never raised). A refused or
        // missed click fails closed.
        const X = a.trusted, used = [];
        let fronted = null;
        const done = function (o) {
          if (lost) o = a.tool === "fill" ? { ok: false, kind: "typeahead", error: TA_TAKEN } : { ok: false, error: SELECT_TAKEN };
          if (used.length && o) o.trusted = used;
          if (fronted && o && typeof o === "object") o.warning = o.warning ? o.warning + "; " + fronted : fronted;
          if (o && typeof o === "object") delete o.tok;
          return o;
        };
        let T = null;
        const selectClick = function (part) {
          if (!T) T = trustedTarget({ target: a.target }, "select {trusted:true}");
          const c = aimedClick(T, { probe: part, check: X.check, tok: tok }, "select");
          if (c.stop) return c.stop.lost ? (lost = true) : c.stop.gone ? null : c.stop;
          if (c.out.warning) fronted = c.out.warning;
          if (!c.out.ok) return { ok: false, hit: c.out.hit, el: c.out.el, error: "the trusted click on " + c.out.el + " did not land on it (hit: " + c.out.hit + "); nothing was picked" };
          used.push(part === X.option ? "option" : "control");
          return null;
        };
        // A tab its window doesn't show can't take a trusted click; its control's own
        // text box can take the editing command's trusted input instead (select_type).
        // So does a shown one whose menu a trusted click leaves shut (it opens on typing).
        let typed = false;
        if (X && !until(X.open, 400)) {
          if (lost) return done(null);
          const shown = isActive(t);
          if (shown) {
            const c = selectClick(X.control);
            if (c) return done(c);
          }
          if (!shown || !until(X.open, 400)) {
            if (lost) return done(null);
            const r = once(stepRead(t, X.type));
            if (lost) return done(null);
            if (r && r.none && !shown) throw new Error(notVisible("select {trusted:true}"));
            if (r && r.ok) { used.push("typed"); typed = true; }
            else if (!r || !r.none) return done(r);
          }
        }
        if (lost) return done(null);
        // a.short: give up early unless a.probe says a list or companion is there.
        // A pick step answering {settled} has found nothing more worth waiting for.
        // "declared" (a list named but not shown yet) earns one a.step more, then asks again.
        let picked = until(a.pick, a.short || a.wait || 2500, true);
        if (!picked && !lost && a.short) {
          let p = once(readExec(t, a.probe)), spent = a.short;
          if (p === "declared" && a.step) {
            picked = until(a.pick, a.step, true);
            spent += a.step;
            if (!picked && !lost) p = once(readExec(t, a.probe));
          }
          if (!picked && !lost && p === true) picked = until(a.pick, a.wait - spent, true);
        }
        // A list still loading at the bound (a slow lookup's loading row) gets BUSY_MS more, once.
        if (!picked && !lost && last && last.busy) picked = until(a.pick, BUSY_MS, true);
        if (lost) return done(null);
        if (picked && picked.value.settled) picked = null;
        if (!picked && !a.missFinal) return done(once(readExec(t, a.miss)));
        if (!picked) {
          const m = until(a.miss, a.settle);
          if (lost) return done(null);
          return done(m ? m.value : once(readExec(t, a.missFinal)));
        }
        // A thrown pick never reaches the option click or the read: Node codes it.
        if (picked.value.ok === false || picked.value.__perch_error != null) return done(picked.value);
        const pressed = picked.value.picked;
        // A pick that doesn't show while the popup stays open gets a trusted click on the option.
        if (X && !typed && !until(X.keep, 500)) {
          if (lost) return done(null);
          const c = selectClick(X.option);
          if (c) return done(c);
        }
        if (lost) return done(null);
        const read = until(a.read, 500);
        const out = read ? read.value : once(readExec(t, a.readFinal));
        if (out && out.ok === false && typeof pressed === "string" && /^the page changed/.test(out.error)) out.pressed = pressed;
        return done(out);
      });
    },
    // Plain click: evalJs's one page call, which clicks unless the element opens
    // a new tab; that one goes through clickBlank.
    clickPage(a) {
      const at = {};
      let t = null, v;
      const q = quickExec(a.target, a.click, at);
      if (q) v = q.v;
      else { t = resolve(a.target); v = exec(t, a.click); }
      let r = null;
      try { r = JSON.parse(String(v)); } catch (e) {}
      if (!r || !r.blank) return v;
      const W = t ? winOf(t) : at;
      return JSON.stringify(clickBlank(W, r.blank.href, r.tok, function () { return JSON.parse(String(t ? exec(t, a.go) : at.run(a.go))); }));
    },
    // Plain click with readback: click (arming the pre-click text), then poll.
    click(a) {
      const t = pageTarget(a.target, "click");
      let r = stepRead(t, a.click);
      if (r && r.blank) r = clickBlank(winOf(t), r.blank.href, r.tok, function () { return stepRead(t, a.go); });
      if (!r || r.ok !== true) return r;
      const tok = r.rbTok;
      delete r.rbTok;
      return Object.assign(r, readback(t, a, tok));
    },
    trustedClick(a) {
      const T = trustedTarget(a);
      let W = null, before = null, href = null, tok = null;
      const arm = function (A) {
        if (A && A.blank) { W = winOf(T.t); before = tabSet(W); href = A.blank.href; }
        const r = a.arm ? stepRead(T.t, a.arm) : null;
        if (r && r.tok) tok = r.tok;
        return r;
      };
      let out;
      if (a.x != null) {
        const home = T.background ? null : cursorAt();
        try {
          const f = readExec(T.t, a.frames);
          const framed = pointOnFrame(T, a, f) || offPage(T, f, { x: a.x, y: a.y });
          if (framed) return framed;
          const bad = arm();
          if (threw(bad)) return armFault("click", bad);
          if (bad && bad.ok === false) return bad;
          if (T.background) skyClick(T.I, { x: a.x, y: a.y });
          else leftClick(T.I, { x: a.x, y: a.y });
          delay(0.05);
          const check = afterStep("click", function () { return clickCheck(T, a); });
          out = frontWarn(T, { ok: true, point: { x: a.x, y: a.y }, delivery: T.background ? "skylight" : "hid" });
          if (!recOwn(check, f.rec)) return Object.assign(out, { ok: false, error: TRUSTED_TAKEN });
          if (threw(check)) return Object.assign(out, { ok: false, error: checkFault("click", check) });
          if (check.hit === undefined) out.note = "the page changed after the click (it may have navigated), so whether it landed is unknown";
          else if (check.hit !== true) return Object.assign(out, { ok: false, hit: false, error: "no click reached the page at " + a.x + "," + a.y });
          else Object.assign(out, { hit: true }, check.el ? { el: check.el } : {});
        } finally {
          if (home) $.CGWarpMouseCursorPosition($.CGPointMake(home.x, home.y));
        }
      } else {
        const c = aimedClick(T, a, "click", arm);
        if (c.stop) return c.stop;
        out = c.out;
        if (before && out.ok) noteOpened(out, W, before, href);
        delete out.cancelled;
      }
      if (findPanel(axInit(), T.I)) { out.chooser = "open"; out.note = (out.note ? out.note + "; " : "") + "a file chooser is open: " + CHOOSER_NEXT; }
      // The cursor is already home, so the settle wait doesn't hold it.
      return a.arm ? Object.assign(out, readback(T.t, a, tok)) : out;
    },
    // The page snapshot and, in the same call, the frame walk. A walk that can't
    // run leaves the page rows and says why.
    snapshotFrames(a) {
      const t = resolve(a.target);
      const page = exec(t, a.js);
      const out = { page: page, tabId: handleOf(t) };
      let vp;
      try { const s = JSON.parse(String(page)), nl = s.indexOf("\n"); vp = JSON.parse(s.slice(2, nl < 0 ? s.length : nl)); } catch (e) { return out; }
      try {
        const W = frameWalk(frameTarget(t), vp);
        // The page rows already hold a walked same-origin frame's controls: drop the
        // rows whose own frame sits where one of those frames is (vp.fr, CSS px). A
        // frame nested inside one was never read by page JS, so its rows stay.
        const P = W.page, z = P ? P.w / (vp.iw || P.w) : 1;
        const walked = (P ? vp.fr || [] : []).map(function (r) { return { x: P.x + r[0] * z, y: P.y + r[1] * z, w: r[2] * z, h: r[3] * z }; });
        const near = function (a, b) { return !!a && Math.abs(a.x - b.x) <= 2 && Math.abs(a.y - b.y) <= 2 && Math.abs(a.w - b.w) <= 2 && Math.abs(a.h - b.h) <= 2; };
        const rows = W.rows.filter(function (r) { return !walked.some(function (b) { return near(r.fr.box, b); }); });
        out.frames = rows.map(function (r) { return { role: r.role, name: r.name, url: r.url, up: r.up, ord: r.ord, flags: r.flags }; });
        if (W.truncated) out.truncated = true;
      } catch (e) {
        const m = String((e && e.message) || e), num = e && typeof e.errorNumber === "number" ? " (" + e.errorNumber + ")" : "";
        out.error = num && m.slice(-num.length) !== num ? m + num : m;
      }
      return out;
    },
    // Never trusts stored coordinates: walks the frames again, finds the row by
    // (frame URL, role, name, ordinal) and clicks its fresh center.
    frameClick(a) {
      const t = resolve(a.target);
      const tabId = handleOf(t), want = a.rows[tabId];
      const miss = { __perch_ref_miss: true, ref: a.ref };
      if (!want) return miss;
      const w = want.row, refuse = { ok: false, tabId: tabId, error: w.role + " " + JSON.stringify(w.name) + " is sign-in, challenge or password UI; hand it to the user" };
      // Before trustedTarget: raise:true takes the foreground there, and a refused click must not have taken it.
      if (w.handoff) return refuse;
      const T = trustedTarget(a, undefined, t);
      const vp = readExec(T.t, a.probe);
      if (!vp || String(vp.url).split("#")[0] !== String(want.url).split("#")[0]) return miss;
      const row = frameWalk(T.I, vp).rows.filter(function (r) { return r.url === w.url && r.up.join("\n") === (w.up || []).join("\n") && r.role === w.role && r.name === w.name && r.ord === w.ord; })[0];
      if (!row) return miss;
      if (row.flags.indexOf("secure") >= 0) return refuse;
      if (row.flags.indexOf("offscreen") >= 0) return { ok: false, tabId: tabId, error: w.role + " " + JSON.stringify(w.name) + " is outside the visible page; scroll it into view and snapshot again" };
      const pt = { x: row.box.x + row.box.w / 2, y: row.box.y + row.box.h / 2 };
      if (!hitsRow(T.I, row, pt)) return { ok: false, tabId: tabId, error: w.role + " " + JSON.stringify(w.name) + " is covered at its center by something else (another frame or an overlay); nothing was clicked" };
      const before = frameState(row);
      const home = T.background ? null : cursorAt();
      try {
        if (T.background) skyClick(T.I, pt);
        else leftClick(T.I, pt);
      } finally {
        if (home) $.CGWarpMouseCursorPosition($.CGPointMake(home.x, home.y));
      }
      // Accessibility can trail the page (live: focus moved at once, a checkbox's
      // AXValue later), so read until something besides focus changes, up to
      // half a second.
      const same = function (s) { return JSON.stringify(Object.assign({}, s, { focused: 0 })) === JSON.stringify(Object.assign({}, before, { focused: 0 })); };
      let after, waited = 0;
      do { delay(0.05); waited += 50; after = frameState(row); } while (waited < 500 && same(after));
      return frontWarn(T, { ok: true, tabId: tabId, point: pt, aim: "ax", delivery: T.background ? "skylight" : "hid", before: before, after: after, hit: null });
    },
    trustedFill(a) {
      const T = trustedTarget(a);
      const home = cursorAt();
      try {
        const A = aim(T, a, "fill");
        if (A.out) return A.out;
        leftClick(T.I, A.pt);
        delay(0.05); // let focus settle before typing
        typeChunks(a.chunks);
        delay(0.05);
        const check = afterStep("fill", function () { return readExec(T.t, a.check); });
        if (!recOwn(check, A.rec)) return { ok: false, el: A.el, delivery: "hid", error: TRUSTED_TAKEN };
        const out = Object.assign({ el: A.el, calibration: A.calibration, aim: A.aim, delivery: "hid" }, check);
        // The probe's typeahead state (A.tok) must be the one the check hands on.
        if (!threw(out) && out.ok !== false && (A.tok != null || out.pending) && !(out.pending && out.tok === A.tok)) {
          return { ok: false, kind: "typeahead", el: A.el, hit: out.hit, delivery: "hid", error: TA_TAKEN };
        }
        return out;
      } finally {
        $.CGWarpMouseCursorPosition($.CGPointMake(home.x, home.y));
      }
    },
    // The browser performs the key's real default; the page recorder says whether
    // a trusted keydown with that key arrived (polled: page timers are throttled).
    trustedPress(a) {
      const T = trustedTarget(a, "a background trusted press");
      const miss = keyFocusMiss(T.I, T.t.P, readExec(T.t, a.probe));
      if (miss) throw new Error("tab_not_visible: a background trusted press needs the keyboard in the target's page: " + miss);
      const arm = stepRead(T.t, a.arm);
      if (threw(arm)) return armFault("press", arm);
      if (!arm || arm.ok === false || arm.__perch_ref_miss) return arm;
      skyKey(T.I, a.vk, a.uni, a.flags);
      const check = afterStep("press", function () {
        const r = poll(T.t, a.check, 1000, 25);
        return r ? r.value : readExec(T.t, a.final);
      });
      if (threw(check)) return { ok: false, el: arm.el, key: a.key, delivery: "skylight", error: checkFault("press", check) };
      if (!recOwn(check, arm.rec)) return { ok: false, el: arm.el, key: a.key, delivery: "skylight", error: TRUSTED_TAKEN };
      const out = Object.assign({ ok: check.hit === true, el: arm.el, key: a.key }, check, { delivery: "skylight" });
      if (check.hit === null) out.error = "no key reached the page; the browser's focus may be in its toolbar (a trusted click on the page brings it back)";
      return out;
    },
  };
}

// Timeout wording that marks a hang (page JS blocked, or its reply never came),
// shared by the messages and by the dialog probe's check.
export const HANG = {
  killed: "osascript gave up after",
  noReply: "page JS got no reply within ",
  failed: "page JS failed without a reply",
  ranNoReply: " ran but its result got no reply",
  noAnswer: "the page didn't answer",
  unanswered: "; the page stopped answering",
  noEvent: "the browser didn't answer an Apple Event in time",
};

export const JXA_PRELUDE = `(${jxaRuntime})(${JSON.stringify(BROWSERS)}, ${JSON.stringify(HANG)})`;
export const DAEMON_PRELUDE = JXA_PRELUDE + ";__perch.warm()";

export const ERR = {
  jsOff: "JavaScript-from-AppleEvents is off. Enable it: Chromium-family → View > Developer > Allow JavaScript from Apple Events. " +
    "Safari → Settings > Advanced > Show Develop menu, then Develop > Allow JavaScript from Apple Events.",
  automation: "Automation permission denied. Grant it in System Settings > Privacy & Security > Automation, " +
    "ticking the target browser under the app running perch.",
  timeout: (ms) => `timeout: ${HANG.killed} ${ms}ms: the tab is unreachable (hung page, or a tab its window doesn't show). Re-run list_tabs.`,
};

export function translatePermissionError(msg) {
  if (/Allow JavaScript from Apple Events|JavaScript through AppleScript is turned off|JavaScript from Apple events is turned off/i.test(msg)) return ERR.jsOff;
  if (/Not authorized to send Apple events|errAEEventNotPermitted|-1743/i.test(msg)) return ERR.automation;
  return null;
}

// AppleScript error numbers a browser call can fail with, by the coded message
// the caller gets instead of AppleScript's own wording.
const OSA_QUIT = "no_browser: the browser quit or isn't running; open it, then re-run list_tabs";
const OSA_GONE = "stale_tab: the browser couldn't reach the tab or window (closed, crashed or replaced mid-call); re-run list_tabs";
const OSA_CODES = {
  "-600": OSA_QUIT, "-609": OSA_QUIT, "-903": OSA_QUIT, "-10810": OSA_QUIT,
  "-1712": "timeout: " + HANG.noEvent + "; the call may have run, so check the page before retrying",
  "-1728": OSA_GONE, "-1719": OSA_GONE, "-1708": OSA_GONE, "-10000": OSA_GONE,
};
// Wordings seen without their number.
const OSA_WORDS = [[/Application isn't running/i, "-600"], [/Connection is invalid/i, "-609"], [/AppleEvent timed out/i, "-1712"]];
const CODED = /^(tab_not_visible|stale_tab|window_offscreen|no_browser|timeout|dialog_open|tab_not_scriptable|bad_url|bad_args): /;
const EXITED = "osascript exited mid-call";

// A raw osascript failure as the caller sees it: a coded message, the permission
// wording, or AppleScript's own message. Its error number stays as a suffix.
export function codeOsaError(msg) {
  const m = / \((-\d+)\)$/.exec(msg);
  let num = m ? m[1] : null;
  const text = m ? msg.slice(0, m.index) : msg;
  // -2700 is a script's own throw, whose message is already the whole story.
  if (num === "-2700") return text;
  if (CODED.test(msg)) return msg;
  const perm = translatePermissionError(msg);
  if (perm) return perm;
  if (msg === EXITED) return "timeout: " + EXITED + "; the call may have run, so check the page before retrying";
  if (num == null) { const w = OSA_WORDS.find(([re]) => re.test(text)); if (w) num = w[1]; }
  if (num == null) return msg;
  return (OSA_CODES[num] || text) + ` (AppleScript ${num})`;
}

// One long-lived `osascript -l JavaScript` process per lane, running DAEMON_LOOP.
// A warm REPL runs a realistic script in ~25ms vs ~90ms cold, dominated by JXA
// bridge startup.
// Two lanes so a long `wait`/awaitPromise poll (slow) never blocks quick calls (fast).
// An awaitPromise allowed past JXA_DEFAULT_TIMEOUT gets a third (long), spawned on
// first use, so a job of minutes never holds up the slow lane's waits either.
//
// Framing: each script is URI-encoded (one ASCII line, no quotes, no newlines) and
// sent as `eval(decodeURIComponent("..."))` inside an IIFE that prints a result
// marker. encodeURIComponent always escapes `<`, `>` and `:`, so markers can't
// appear inside the payload.
//
// Failure policy: only a script that never reached stdin (`notSent`) may be retried
// one-shot. A timeout or mid-call exit may already have had side effects (a tab
// opened, a click posted), so it rejects without retry; the next call respawns.
//
// Disable with PERCH_DAEMON=0.
// The daemon's own read-eval loop. `osascript -i` over a pipe evaluates nothing
// until stdin hits EOF (seen on macOS 27.2), so perch reads lines itself.
// Indirect eval keeps the prelude's globals across lines. NSData.length comes
// back as a string in JXA, hence Number(). The Prohibited activation policy
// keeps the long-lived REPL out of the Dock, where it otherwise registers as a
// foreground app under the responsible app's name (e.g. "Claude").
const DAEMON_LOOP = `ObjC.import("Foundation");
ObjC.import("AppKit");
$.NSApplication.sharedApplication.setActivationPolicy($.NSApplicationActivationPolicyProhibited);
var __in = $.NSFileHandle.fileHandleWithStandardInput, __buf = "";
for (;;) {
  var __d = __in.availableData;
  if (!__d || Number(__d.length) === 0) break;
  __buf += $.NSString.alloc.initWithDataEncoding(__d, 4).js;
  var __nl;
  while ((__nl = __buf.indexOf("\\n")) >= 0) {
    var __line = __buf.slice(0, __nl);
    __buf = __buf.slice(__nl + 1);
    try { (0, eval)(__line); } catch (e) { console.log("!! " + e); }
  }
}`;

// A REPL idle this long is closed and respawned by the next call: a session left
// open otherwise holds its lanes for good, and after 10 idle minutes one cold
// start (about 65ms more than a warm call) is nothing beside the agent's turn.
// The same span as awake.ms.
export const LANE_IDLE_MS = 600000;

export class OsaDaemon {
  constructor({ spawn: spawnFn = spawn, prelude = "", handshakeTimeout = 10000, idleMs = LANE_IDLE_MS } = {}) {
    this.spawnFn = spawnFn;
    this.prelude = prelude;
    this.handshakeTimeout = handshakeTimeout;
    this.idleMs = idleMs;
    this.idleTimer = null;
    // Set when a REPL never answered its handshake: later calls go one-shot
    // at once instead of each waiting the handshake out.
    this.disabled = null;
    this.proc = null;
    this.ready = null;
    this.queue = [];
    this.current = null;
    // Characters searched for result markers, over the daemon's life.
    this.scanned = 0;
  }
  // `token` names the job for a later abort().
  run(script, timeout, token) {
    if (this.disabled) return Promise.reject(Object.assign(new Error(this.disabled), { notSent: true }));
    return new Promise((resolve, reject) => {
      this.queue.push({ script, timeout, resolve, reject, token });
      this._drain();
    });
  }
  // Fails the running job with `err` as a timeout would, but only while the job
  // `token` names is still the one running: a late abort must not hit the next call.
  abort(err, token) {
    const job = this.current;
    if (!job || job.handshake || token === undefined || job.token !== token) return false;
    this.current = null;
    clearTimeout(job.timer);
    this.kill();
    job.reject(err);
    this._drain();
    return true;
  }
  // Spawns and handshakes ahead of the first call. It never throws: a spawn
  // failure leaves no process, so the next call spawns again; a handshake
  // timeout disables the daemon as it would on a first call.
  warm() {
    if (!this.disabled) this._drain(true);
  }
  kill() {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const p = this.proc;
    this.proc = null;
    this.ready = null;
    if (p) { try { p.kill("SIGKILL"); } catch {} }
  }
  _spawn() {
    let p;
    try { p = this.spawnFn("osascript", ["-l", "JavaScript", "-e", DAEMON_LOOP], { stdio: ["pipe", "pipe", "pipe"] }); }
    catch (e) { return Promise.reject(e); }
    this.proc = p;
    // osascript's console.log goes to stderr; listen to both.
    p.stdout.on("data", (d) => this._onData(d.toString()));
    p.stderr.on("data", (d) => this._onData(d.toString()));
    p.stdin.on("error", () => this._onExit(p));
    p.on("exit", () => this._onExit(p));
    p.on("error", () => this._onExit(p));
    // Handshake instead of a fixed settle: the prelude (or a no-op) must round-trip first.
    return new Promise((resolve, reject) => this._send({ script: this.prelude + ";1", timeout: this.handshakeTimeout, resolve, reject, handshake: true }));
  }
  // Unref'd, so it never keeps node alive.
  _idle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (!this.proc || !(this.idleMs > 0)) return;
    this.idleTimer = setTimeout(() => { if (!this.current && this.queue.length === 0) this.kill(); }, this.idleMs);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }
  async _drain(warm = false) {
    if (this.current) return;
    if (this.queue.length === 0 && !warm) return this._idle();
    if (!this.proc) this.ready = this._spawn();
    const ready = this.ready;
    try { await ready; }
    catch (e) {
      if (this.ready === ready) this.kill();
      const msg = "osascript failed to start: " + (e.message || e);
      if (e.handshake && !this.disabled) {
        this.disabled = msg;
        process.stderr.write(`perch: osascript daemon disabled (${msg}); using one-shot calls\n`);
      }
      const err = Object.assign(new Error(msg), { notSent: true });
      while (this.queue.length) this.queue.shift().reject(err);
      return;
    }
    if (this.current) return;
    if (this.queue.length === 0) return this._idle();
    this._send(this.queue.shift());
  }
  _send(c) {
    const id = Math.random().toString(36).slice(2, 10);
    const job = {
      ...c, prefix: `<<P:${id}:`, buffer: "", start: -1, scan: 0,
      timer: setTimeout(() => {
        if (this.current !== job) return;
        this.current = null;
        this.kill();
        job.reject(Object.assign(new Error(ERR.timeout(c.timeout)), { handshake: !!c.handshake }));
        // A failed handshake is settled by the _drain awaiting it; draining here would respawn.
        if (!c.handshake) this._drain();
      }, c.timeout),
    };
    this.current = job;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const line =
      `(function(){var __r;try{__r=eval(decodeURIComponent("${encodeURIComponent(c.script)}"))}` +
      `catch(e){console.log("<<P:${id}:E:"+encodeURIComponent(((e&&e.message)?e.message:String(e))+(e&&typeof e.errorNumber==="number"?" ("+e.errorNumber+")":""))+">>");return}` +
      `var __s=__r===undefined||__r===null?"":(typeof __r==="string"?__r:JSON.stringify(__r));` +
      `console.log("<<P:${id}:O:"+encodeURIComponent(__s)+">>")})();\n`;
    try { this.proc.stdin.write(line); }
    catch (e) {
      this.current = null;
      clearTimeout(job.timer);
      this.kill();
      job.reject(Object.assign(new Error("osascript stdin: " + (e.message || e)), { notSent: true }));
    }
  }
  _onData(s) {
    const c = this.current;
    if (!c) return;
    c.buffer += s;
    // Incremental scan: never rescan bytes already searched.
    if (c.start < 0) {
      this.scanned += c.buffer.length - c.scan;
      const i = c.buffer.indexOf(c.prefix, c.scan);
      if (i < 0) { c.scan = Math.max(0, c.buffer.length - c.prefix.length); return; }
      c.start = i;
      c.scan = i + c.prefix.length + 2;
    }
    this.scanned += c.buffer.length - c.scan;
    const end = c.buffer.indexOf(">>", c.scan);
    if (end < 0) { c.scan = Math.max(c.scan, c.buffer.length - 1); return; }
    this.current = null;
    clearTimeout(c.timer);
    const kind = c.buffer[c.start + c.prefix.length];
    const payload = decodeURIComponent(c.buffer.slice(c.start + c.prefix.length + 2, end));
    if (kind === "O") c.resolve(payload);
    else c.reject(new Error(payload));
    this._drain();
  }
  _onExit(p) {
    if (p !== this.proc && p !== undefined && this.proc !== null) return;
    this.proc = null;
    this.ready = null;
    const c = this.current;
    this.current = null;
    if (c) { clearTimeout(c.timer); c.reject(new Error(EXITED)); }
    if (this.queue.length) this._drain();
  }
}

const JXA_DEFAULT_TIMEOUT = 30000;
// The longest eval_js {awaitPromise} a caller may ask for; the default is JXA_DEFAULT_TIMEOUT.
export const AWAIT_MAX_MS = 300000, AWAIT_MIN_MS = 1000;
// Tools that poll inside one call (wait, awaitPromise) pass their own timeout plus
// this margin so the outer kill never races the inner loop.
const JXA_OVERHEAD = 5000;
// The runtime's MW_READ_MS: reading a long eval_js {world:"main"} result's parts.
const MW_READ_MS = 60000;

export const DAEMONS = process.env.PERCH_DAEMON === "0" ? {} : {
  fast: new OsaDaemon({ prelude: DAEMON_PRELUDE }),
  slow: new OsaDaemon({ prelude: DAEMON_PRELUDE }),
  long: new OsaDaemon({ prelude: DAEMON_PRELUDE }),
};

export async function jxa(script, { timeout = JXA_DEFAULT_TIMEOUT, lane = "fast", daemons = DAEMONS, oneShot = jxaOneShot, token } = {}) {
  const d = daemons[lane] || daemons.fast;
  if (d) {
    try { return await d.run(script, timeout, token); }
    catch (e) {
      if (!e.notSent) throw new Error(codeOsaError(e.message));
    }
  }
  return oneShot(script, { timeout });
}

export function formatOsaFailure(e, timeout) {
  if (e.killed) return ERR.timeout(timeout);
  // stderr is osascript's own report. execFile's message is "Command failed: <cmd>",
  // and a one-shot cmd embeds the whole prelude, so it is used only without stderr
  // (a spawn failure).
  const msg = (e.stderr != null ? String(e.stderr) : String(e.message || e)).trim();
  const translated = translatePermissionError(msg);
  if (translated) return translated;
  if (e.code === 1 && !msg) return ERR.automation;
  // "execution error: Error: <msg> (-1728)" → "<msg> (-1728)", then coded
  return codeOsaError(msg.replace(/^.*?execution error: (?:Error: )?/s, ""));
}

async function jxaOneShot(script, { timeout = JXA_DEFAULT_TIMEOUT } = {}) {
  try {
    const { stdout } = await deps.exec("osascript", ["-l", "JavaScript", "-e", JXA_PRELUDE + ";\n" + script], { maxBuffer: 32 << 20, timeout });
    return stdout.replace(/\n$/, "");
  } catch (e) {
    throw new Error(formatOsaFailure(e, timeout));
  }
}

// Calls a runtime entry. `raw` returns the entry's string result untouched
// (page JSON from eval); otherwise the result is JSON round-tripped.
async function rt(fn, args, { raw = false, lane, timeout } = {}) {
  if (roomCall(fn, args)) return roomRt(fn, args);
  const tabId = args && args.target && args.target.tabId;
  const safari = typeof tabId === "string" && tabId.startsWith("safari:");
  if (safari) {
    let own = stampedHandles.has(tabId) || movedTo.has(tabId), foreign = null;
    if (!own) {
      const at = issueSeq.get(tabId);
      // Unknown to Node (a restart, a hand-built handle) it is trusted like a fresh
      // listing until a cap has forgotten a handle, since it may be that one.
      if (at == null) own = forgotHandle;
      else own = at < stampFloor || (foreign = stampsSince(tabId, at)) === null;
    }
    if (own) {
      const next = [];
      for (let h = movedTo.get(tabId); h && next.length < 10; h = movedTo.get(h)) next.push(h.slice(7));
      args = { ...args, target: { ...args.target, own: true, next, cnt: stampCounts.get(tabId) } };
    } else if (foreign && foreign.length) args = { ...args, target: { ...args.target, foreign } };
  }
  const call = `__perch.${fn}(${JSON.stringify(args)})`;
  let script = raw ? call : `JSON.stringify(${call})`;
  // The runtime's note (the stamp it wrote, a moved tab's handle, Safari windows'
  // tab counts, the late check's list) rides ahead of the result. Any call can
  // issue a Safari handle.
  const c0 = callNotes.getStore(), lt = c0 && c0.late && !c0.late.done && !DIALOG_BLIND.has(fn) ? lateTemplate(c0.late) : null;
  // A call that throws after its late check answered carries the answer ahead
  // of its message (LATE_ERR), for Node to take off before anything reads it.
  const body = lt ? `var r;try{r=${script}}catch(e){var n0=__perch.takeNote();if(n0&&n0.l)try{e.message="${LATE_ERR}"+JSON.stringify(n0.l)+"${LATE_ERR}"+e.message}catch(x){}throw e}` : `var r=${script};`;
  // Once perch has made a loft window, every call carries the list (loftArm), so
  // each lane knows them; before that the script is byte-identical.
  const la = loft.ever || deskOthers().length ? `__perch.loftArm(${JSON.stringify(loftArg())});` : "";
  script = `(function(){__perch.takeNote();__perch.lateArm(${JSON.stringify(lt)});${la}${body}var n=__perch.takeNote();return n?"${NOTE}"+JSON.stringify(n)+"${NOTE}"+(r==null?"":typeof r==="string"?r:JSON.stringify(r)):r})()`;
  let out;
  try {
    out = DIALOG_BLIND.has(fn) && !(args && args.clip)
      ? await jxa(script, { lane, timeout })
      : await watchDialogs(args && args.target ? args.target : {}, lane, (token) => jxa(script, { lane, timeout, token }), CANCELLABLE.has(fn) && c0 ? c0.signal : null);
  } catch (e) {
    const m = e && typeof e.message === "string" ? LATE_ERR_RE.exec(e.message) : null;
    if (m) {
      e.message = e.message.slice(0, m.index) + e.message.slice(m.index + m[0].length);
      if (c0 && c0.late) lateDone(c0.late, JSON.parse(m[1]));
    }
    throw e;
  }
  if (typeof out === "string" && out.startsWith(NOTE_MARK)) {
    const end = out.indexOf(NOTE_MARK, 1), n = JSON.parse(out.slice(1, end));
    out = out.slice(end + 1);
    if (n.s) {
      remember(stampedHandles, n.s);
      remember(stampSeq, n.s, ++stampClock);
      issueSeq.delete(n.s);
      issueSeq.delete(tabId);
    }
    const c = callNotes.getStore();
    // Counts wait for the result, which says which handles the call issued.
    if (n.c) {
      if (c) {
        Object.assign((c.counts ||= {}), n.c);
        if (n.s) (c.stamped ||= new Set()).add(n.s);
      } else if (n.s && n.c[n.s]) keepCounts({ [n.s]: n.c[n.s] }, () => true);
    }
    if (n.m) {
      if (n.m !== tabId) remember(movedTo, tabId, n.m);
      if (c) c.moved = n.m;
    }
    if (n.l && c && c.late) lateDone(c.late, n.l);
  }
  return raw ? out : JSON.parse(out);
}

// Late reverts. A plain fill or a native select (and a fill {fields} batch
// whose re-read could not run in its own call) leaves its record of what landed
// on the page (frRecord) under an owner token, and Node keeps the token here,
// for this server rather than a target: the tab a record lives in may be named
// by tabId or be the untargeted default. The next call that runs page JS, on
// any target, runs fill_late ahead of its own script in the same execute
// (lateTemplate): no Apple Event of its own. Its list comes back as the call's
// `late`. A token is dropped once an answer that found its record arrived, or,
// never found, after LATE_TRIES checks or LATE_AGE_MS: a check on another tab
// never drops it. A click or press is held by a late find: nothing else in its
// call runs.
const lateToks = [];
const LATE_TOKS_MAX = 20, LATE_TRIES = 20, LATE_AGE_MS = 60000;
function lateKeep(tok) {
  if (typeof tok !== "string" || lateToks.some((t) => t.tok === tok)) return;
  lateToks.push({ tok, at: Date.now(), tries: 0 });
  if (lateToks.length > LATE_TOKS_MAX) lateToks.shift();
}
const LATE_HOLD_TOOLS = new Set(["click", "press"]);
function lateArm(name) {
  return lateToks.length ? { toks: lateToks.map((t) => t.tok), hold: LATE_HOLD_TOOLS.has(name) } : null;
}
function lateDone(late, ans) {
  if (late.done) return;
  late.done = true;
  late.found = Array.isArray(ans && ans.l) ? ans.l : [];
  const found = new Set(Array.isArray(ans && ans.f) ? ans.f : []), now = Date.now();
  for (let i = lateToks.length - 1; i >= 0; i--) {
    const t = lateToks[i];
    if (!late.toks.includes(t.tok)) continue;
    if (found.has(t.tok) || ++t.tries >= LATE_TRIES || now - t.at > LATE_AGE_MS) lateToks.splice(i, 1);
  }
}
// The check wrapped around the page JS the runtime puts in place of LATE_JS:
// it runs fill_late first, then the script, and prefixes the script's string
// answer with its mark. A held check (h) runs no script. A script answering a
// non-string (a bare probe) takes no mark, and its call's next page JS carries
// the check again. Nothing in the page is deleted.
const LATE_JS = "@perch_late_js@";
function lateTemplate(late) {
  if (late.tpl) return late.tpl;
  const check = buildEvalWrapper(pageScript("fill_late", { toks: late.toks, hold: late.hold || undefined, hint: TRUSTED_HINT }));
  return (late.tpl = `(function(){var L=${check},o=null;try{o=JSON.parse(L)}catch(e){}if(!o||!Array.isArray(o.l))L='{"l":[],"f":[]}';else if(o.h)return "\u0002"+L+"\u0002";var r=(\n${LATE_JS}\n);if(typeof r!=="string")return r;return "\u0002"+L+"\u0002"+r})()`);
}

const NOTE = "\\u0001", NOTE_MARK = "\u0001";
const LATE_ERR = "\\u0003", LATE_ERR_RE = /\u0003(\{[^\u0003]*\})\u0003/;
// Safari handles perch has written on a page as its stamp: a page at their index
// without it is not taken on trust. A handle a listing just issued is dropped
// again, since the listing vouches for the tab at its index.
const stampedHandles = new Set();
// A handle -> the handle a call on it answered under after its tab moved; the
// page's stamp then names the newer one, which the older handle still accepts.
const movedTo = new Map();
// A Safari handle -> its window's [tabs at its URL, tabs in all] when perch last
// read them (a listing, new_tab, a pick). A handle that has stamped takes an
// unstamped page at its index only while these still match: a reload keeps them,
// a same-URL tab sliding in after its tab closed changes them.
const stampCounts = new Map();
export const STAMP_LIMITS = { counts: 20000, stamped: 5000 };
// Issues and stamps share one clock, so a stamp can be dated against an issue.
// issueSeq: a Safari handle a call's result issued and that hasn't stamped since.
// stampSeq: a Safari handle -> its latest stamp.
let stampClock = 0;
const issueSeq = new Map(), stampSeq = new Map();
// Past STAMP_LIMITS.stamped the oldest entries go (each collection is kept in
// last-use order), and the caps fail closed: once any handle is forgotten, one
// Node doesn't know is held to a stamped handle's rules, and a handle issued
// before the latest forgotten stamp (stampFloor) is too, since it can't be
// told which stamps came after it.
let forgotHandle = false, stampFloor = 0;
function remember(coll, k, v) {
  coll.delete(k);
  if (coll instanceof Set) coll.add(k); else coll.set(k, v);
  for (const [old, at] of coll.entries()) {
    if (coll.size <= STAMP_LIMITS.stamped) break;
    coll.delete(old);
    if (coll === stampSeq) stampFloor = at; else forgotHandle = true;
  }
}
// Raw ids of the handles that stamped a tab in `tabId`'s window at its URL after
// clock `since`: a tab they stamped is not the one the listing vouched for. null
// when there are too many to send, so the handle is held to the strict rules.
function stampsSince(tabId, since) {
  const [win, , ...rest] = tabId.slice(7).split("."), hash = rest.join(".");
  const out = [];
  for (const [h, at] of stampSeq) {
    if (at <= since || h === tabId) continue;
    const [w, , ...r] = h.slice(7).split(".");
    if (w !== win || r.join(".") !== hash) continue;
    if (out.push(h.slice(7)) > 20) return null;
  }
  return out;
}
// Only counts a call can vouch for are kept: those of a handle its result issued,
// or of the one its pick stamped (page JS proved the tab). Past the cap only the
// counts go, so a stamped handle is refused rather than trusted.
function keepCounts(counts, ok) {
  for (const h in counts) {
    if (!ok(h)) continue;
    if (stampCounts.size > STAMP_LIMITS.counts) stampCounts.clear();
    stampCounts.set(h, counts[h]);
  }
}
const callNotes = new AsyncLocalStorage();

// A page's alert/confirm/prompt blocks its JS, and with it our call, until the
// timeout. Once a call has been in flight DIALOG_PROBE_MS, a one-shot osascript
// (never queued behind the hung lane) looks for a dialog on the call's own target,
// again every DIALOG_REPROBE_MS; a hit aborts the hung job with dialog_open. A
// dialog it cannot tie to the target is ignored and the plain timeout stands.
// Without the daemon it looks once, when the call times out. Entries that never
// run page JS, and the dialog entries themselves, are not watched; a shot that
// crops to an element (a.clip) runs page JS and is.
const DIALOG_PROBE_MS = 1500, DIALOG_REPROBE_MS = 2000;
// Timeouts that may mean page JS was blocked: the REPL killed, or an execute
// whose reply never came. A wait, wait {quiet} or awaitPromise that ran out
// while the page answered its polls can't be a dialog and is not probed; one
// whose last poll went unanswered says so (HANG.unanswered) and is.
const HANG_PHRASES = Object.values(HANG);
const hung = (msg) => msg.startsWith("timeout: ") && HANG_PHRASES.some((p) => msg.includes(p));
const DIALOG_BLIND = new Set(["screenState", "listTabs", "newTab", "closeTab", "activate", "shotGeom", "shot", "dialogs", "answerDialog"]);

const probeDialogs = async (target) => JSON.parse(await jxaOneShot(`JSON.stringify(__perch.dialogs(${JSON.stringify({ target })}))`, { timeout: 5000 }));

const dialogOpen = (d) => new Error(d.kind === "leave"
  ? `dialog_open: a leave-page prompt (${JSON.stringify(String(d.message).slice(0, 200))}) is open and holds the tab; press {key:"Enter", dialog:true, target:{tabId}} leaves the page, {key:"Escape"} stays. The call's result is lost; check the page after answering.`
  : `dialog_open: a ${d.kind} (${JSON.stringify(String(d.message).slice(0, 200))}) is open and pauses the page; answer it with press {key:"Enter"|"Escape", dialog:true, target:{tabId}} (a string answers a prompt). The page JS stopped at the dialog and its result is lost; check the page after answering.`);

async function findDialog(target) {
  try { return (await deps.dialogs(target))[0] || null; } catch { return null; }
}

// A client's cancel (notifications/cancelled) stops the calls that only wait on
// the page; the rest may have acted, so they finish, as a timeout never cuts them.
const CANCELLABLE = new Set(["wait", "evalKicked"]);
const cancelled = () => new Error("cancelled: the client cancelled the call; perch stopped waiting on the page, where the code may still be running");

async function watchDialogs(target, lane, run, signal) {
  const d = DAEMONS[lane] || DAEMONS.fast;
  const token = {};
  let timer = null, done = false;
  const onCancel = () => { if (!done) d.abort(cancelled(), token); };
  if (signal && d && typeof d.abort === "function") signal.addEventListener("abort", onCancel, { once: true });
  const probe = async () => {
    const hit = await findDialog(target);
    if (done) return;
    if (hit && d.abort(dialogOpen(hit), token)) return;
    timer = setTimeout(probe, DIALOG_REPROBE_MS);
  };
  if (d && typeof d.abort === "function") timer = setTimeout(probe, DIALOG_PROBE_MS);
  let err;
  try { return await run(token); }
  catch (e) { err = e; }
  finally { done = true; clearTimeout(timer); if (signal) signal.removeEventListener("abort", onCancel); }
  if (signal && signal.aborted && err.message.startsWith("cancelled: ")) throw err;
  const hit = hung(err.message) && await findDialog(target);
  throw hit ? dialogOpen(hit) : err;
}

// Page-side error shape, shared by the sync wrapper and the async kickoff.
const ERROR_SHAPE = `function(e){return {__perch_error:(e&&e.message)?e.message:String(e),__perch_error_name:(e&&e.name)||'Error',__perch_error_stack_head:(e&&e.stack)?String(e.stack).split('\\n').slice(0,2).join(' | ').slice(0,300):null}}`;

// The script's value as JSON can carry it: an element as `<tag#id.class name=n> text`,
// a NodeList, HTMLCollection or Set as an array, a Map as an object, and an object
// inside itself as "[seen]" (a cycle would otherwise throw). `s` holds the ancestors
// of the value being written (popped back to its holder, `this`), so an object two
// places share comes back whole in both.
// eval_js's wrappers apply it to the value (shape); other page calls never do.
const EVAL_SHAPE = `function(v){if(!v||typeof v!=="object"||typeof v.then==="function")return v;var s=[],t=Object.prototype.toString;` +
  `return JSON.parse(JSON.stringify(v,function(k,x){if(!x||typeof x!=="object")return x;while(s.length&&s[s.length-1]!==this)s.pop();if(s.indexOf(x)>=0)return "[seen]";s.push(x);` +
  `if(x.nodeType===1){var c=typeof x.className==="string"&&x.className.trim(),n=x.getAttribute("name"),w=(x.textContent||"").replace(/\\s+/g," ").trim().slice(0,80);` +
  `return "<"+x.tagName.toLowerCase()+(x.id?"#"+x.id:"")+(c?"."+c.split(/\\s+/).join("."):"")+(n?" name="+n:"")+">"+(w?" "+w:"")}` +
  `if(x.nodeType)return x.nodeName;var y=t.call(x);` +
  `if(y==="[object Map]"||y==="[object Set]"||y==="[object NodeList]"||y==="[object HTMLCollection]"){var o=y==="[object Map]"?Object.fromEntries(x):Array.from(x);s.push(o);return o}return x}))}`;
// The newline before `})` keeps a trailing `// comment` in user code from eating the wrapper.
export function buildEvalWrapper(js, shape = false) {
  return `(function(){var __E=${ERROR_SHAPE};try{var __r=(function(){${js}\n})();return JSON.stringify(__r===undefined?null:${shape ? `(${EVAL_SHAPE})(__r)` : "__r"})}catch(e){return JSON.stringify(__E(e))}})()`;
}

// AppleScript can't await, so eval_js {awaitPromise} and {world:"main"} kick the
// code once and read its outcome off window[key]. The kick sets the slot before
// the code runs, so a read finding none (__perch_gone) means the document went.
// A read never deletes the slot: one that gave up waiting can still run later,
// and deleting there would read as a lost result. It lists the slot as read
// instead, and the next kick sweeps read slots, so this adds no Apple Event.
const ASYNC_DONE = "window.__perch_async_done";
const SLOT_HEAD = `var s=window[K];if(s===undefined)return '{"__perch_gone":1}';var d=${ASYNC_DONE}=${ASYNC_DONE}||[];`;

// The isolated world (awaitPromise): the slot holds 0 until the code settles,
// then its outcome, which a read answers whole.
const ISO_READ = `function(K){${SLOT_HEAD}if(s===0)return "null";if(d.indexOf(K)<0)d.push(K);return JSON.stringify(s)}`;

// The main world: Chrome runs Apple Events JS in an isolated world, so the kick
// injects the code as a <script>, which runs in the page's own world, and the
// result comes back as an attribute on that (removed) element, found through
// window[key] in the isolated world. A constant probe script runs first: when
// it doesn't, the page's CSP blocks inline scripts, which the isolated world
// records as a string in window[key] in place of the element (the page can
// write the element's attributes, never perch's globals), as it does a non-HTML
// document (its createElement("script") makes a script that never runs) and
// Trusted Types refusing the script's text; when it does and the code's script
// doesn't, the code failed to parse, and compiling it here (only then) names
// the SyntaxError, since the page's error event never reaches us. A read
// answers at most MW_PART chars from an offset (never splitting a surrogate
// pair), so a long result (a PNG as base64) takes several bounded replies.
// Everything on the element is the page's to write, so Node takes from it only
// `{value}` or the two-key error shape.
export const MW_PART = 2000000;
const MW_READ = `function(K,o){${SLOT_HEAD}` +
  `if(typeof s==="string"){if(d.indexOf(K)<0)d.push(K);return JSON.stringify({__perch_blocked:s})}` +
  `var j=s.getAttribute("data-perch-r");if(j==null)return "null";` +
  `var e=Math.min(j.length,o+${MW_PART});if(e<j.length){var c=j.charCodeAt(e-1);if(c>=55296&&c<56320)e--}` +
  `if(e>=j.length&&d.indexOf(K)<0)d.push(K);return JSON.stringify({p:j.slice(o,e),end:e,len:j.length})}`;
const MW_PROBE = `document.currentScript.setAttribute("data-perch-ran","")`;

const MW_ERROR_SHAPE = `function(e){return {__perch_error:(e&&e.message)?String(e.message):String(e),__perch_error_name:(e&&e.name)?String(e.name):'Error'}}`;

// The kick answers as a read does: "null", or the main world's first part when
// the code settled at once. The isolated kick is awaitPromise's; its error's
// __perch_error_stack_head names the column the code starts at, so the text
// before ${js} is part of the result.
export function buildKick(js, key, { world, awaitPromise = false, shape = false } = {}) {
  const k = JSON.stringify(key), sweep = `(${ASYNC_DONE}||[]).forEach(function(d){delete window[d]});${ASYNC_DONE}=[];`;
  const v = (r) => shape ? `(${EVAL_SHAPE})(${r})` : r;
  if (world !== "main") return `(function(){var __E=${ERROR_SHAPE};${sweep}window[${k}]=0;(async function(){try{var __r=await (async function(){${js}\n})();window[${k}]={value:__r===undefined?null:${v("__r")}}}catch(e){window[${k}]=__E(e)}})();return "null"})()`;
  const run = awaitPromise
    ? `(async function(){${js}\n})().then(function(r){p({value:r===undefined?null:${v("r")}})},function(e){p(E(e))})`
    : `try{var r=(function(){${js}\n})();p({value:r===undefined?null:${v("r")}})}catch(e){p(E(e))}`;
  const main = `(function(){var s=document.currentScript;if(!s)return;s.setAttribute("data-perch-ran","");var E=${MW_ERROR_SHAPE};` +
    `var p=function(o){var j;try{j=JSON.stringify(o)}catch(e){j=JSON.stringify(E(e))}s.setAttribute("data-perch-r",j)};${run}})()`;
  return `(function(){var __E=${ERROR_SHAPE},__M=${MW_ERROR_SHAPE};${sweep}` +
    `try{var root=document.head||document.documentElement,q=document.createElement("script"),s=document.createElement("script"),m;` +
    `if(q.namespaceURI!=="http://www.w3.org/1999/xhtml")window[${k}]="xml";` +
    `else try{q.textContent=${JSON.stringify(MW_PROBE)};s.textContent=${JSON.stringify(main)}}catch(e){if(!/trusted/i.test(String(e&&e.message)))throw e;window[${k}]="tt"}` +
    `if(window[${k}]===undefined){window[${k}]=s;root.appendChild(q);q.remove();` +
    `if(!q.hasAttribute("data-perch-ran"))window[${k}]="csp";` +
    `else{root.appendChild(s);s.remove();` +
    `if(!s.hasAttribute("data-perch-ran")){try{Function(s.textContent);m={message:"the script did not run",name:"Error"}}catch(e){m=e}s.setAttribute("data-perch-r",JSON.stringify(__M(m)))}}}` +
    `}catch(e){return JSON.stringify(__E(e))}return (${MW_READ})(${k},0)})()`;
}

// The read leaves the offset to read from for the runtime to fill in.
export function buildRead(key, world) {
  return `(${world === "main" ? MW_READ : ISO_READ})(${JSON.stringify(key)},"@perch_off@")`;
}

// Main world only: drops the slot and its element's result.
export function buildDrop(key) {
  const k = JSON.stringify(key);
  return `(function(){var s=window[${k}];if(s&&typeof s==="object")s.removeAttribute("data-perch-r");delete window[${k}];return "1"})()`;
}

// The names before 5725447, which older figma-cdp copies detect perch by.
export const buildMainKick = (js, key, awaitPromise) => buildKick(js, key, { world: "main", awaitPromise });
export const buildMainRead = (key) => buildRead(key, "main");
export const buildMainDrop = buildDrop;

// The JSON text eval_js {world:"main"} read off its element, which the page can
// rewrite (hooking setAttribute or JSON.stringify there): only `{value}` or the
// two-key error shape is taken, and a value shaped like one of perch's own
// blocks (an image, a ref miss, an error) goes back as its JSON text, so the
// page's data never becomes one.
const MW_ALTERED = 'tab_not_scriptable: eval_js world:"main" got back a result the page altered; the code ran, so check the page before running it again';
const PERCH_BLOCK_KEYS = ["__image", "__perch_ref_miss", "__perch_error"];
function mainResult(text) {
  let o;
  try { o = JSON.parse(text); } catch { throw new Error(MW_ALTERED); }
  const keys = o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o) : [];
  if (keys.length === 1 && keys[0] === "value") {
    const v = o.value;
    return v && typeof v === "object" && !Array.isArray(v) && PERCH_BLOCK_KEYS.some((k) => Object.hasOwn(v, k)) ? JSON.stringify(v) : v;
  }
  if (keys.length === 2 && typeof o.__perch_error === "string" && typeof o.__perch_error_name === "string") return o;
  throw new Error(MW_ALTERED);
}

const parsePage = (raw) => { if (raw === "") return null; try { return JSON.parse(raw); } catch { return raw; } };

// ---- rooms ----
//
// A room (the `rooms` CLI) is one Chromium on one persistent profile in its own
// Linux VM, with DevTools on host loopback behind a token. Its tabs are
// room:<name>:<targetId>, and every call on one goes over that endpoint, never
// Apple Events: no window, cursor or keyboard of the user's is involved, so
// trusted input is CDP's own (Input.*, isTrusted in the page) and a background
// tab answers like a shown one. The page scripts are the ones every browser
// runs; ROOM_FNS mirrors the runtime entry points (jxaRuntime) that tools reach
// through rt, on CDP. Page JS runs in an isolated world named "perch", as
// Chrome's Apple Events JS does. Registry: $ROOMS_HOME/rooms.json (~/.rooms).
// Untargeted calls never reach a room; list_tabs without `app` adds the rooms
// that are up after the browsers. Not in rooms: frame rows and fN refs, the
// file chooser (file_upload still sets the file through the page), the late
// revert check. Tests: test/room.test.mjs on test/fakes/cdp-room.mjs.
export const rooms = {
  home: process.env.ROOMS_HOME || join(homedir(), ".rooms"),
  fetch: (...a) => globalThis.fetch(...a),
  WebSocket: globalThis.WebSocket,
  notify: (a) => notify(a),
  conns: new Map(),
  cli: null,
  // The process that started this one, and this one's ancestors (see roomKin).
  client: null,
  ancestors: null,
};

// The rooms CLI as a command that runs here: `rooms` when it is on PATH (npm link),
// else node on the checkout's rooms.mjs, else the bare name.
export function roomsCli(env = process.env) {
  for (const dir of String(env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    try { accessSync(join(dir, "rooms"), fsConstants.X_OK); return "rooms"; } catch {}
  }
  const file = env.ROOMS_CLI || join(homedir(), "Documents", "rooms", "rooms.mjs");
  if (!existsSync(file)) return "rooms";
  return `node ${/[\s"'$\\]/.test(file) ? JSON.stringify(file) : file}`;
}
const roomsCmd = () => rooms.cli || (rooms.cli = roomsCli());
const noRoom = (name) => new Error(`no_browser: no room '${name}'; make it: ${roomsCmd()} init ${name}, then ${roomsCmd()} up ${name}`);

// A room no_browser names the rooms that exist, whether each is up, and the sites
// signed in there, so the agent picks a real room instead of inventing one.
const ROOM_ABSENT_ERR = /^no_browser: no room '([^']+)'; make it: /;
const ROOM_DOWN_ERR = /^no_browser: room '[^']+' is not (up; start it: |answering )/;
// A room that holds its port but doesn't answer (busy, out of memory, restarting)
// can come back by itself, so its error says how to look again; one that refuses
// the connection is stopped.
const roomSilent = (e) => !!e && (e.name === "TimeoutError" || e.name === "AbortError");
const roomRecover = (name) => `(busy, out of memory or restarting); it can recover by itself: check ${roomsCmd()} status ${name} and retry, or restart it: ${roomsCmd()} down ${name}, then ${roomsCmd()} up ${name}`;
const roomHung = (name) => new Error(`no_browser: room '${name}' is not answering ${roomRecover(name)}`);
// A call on an open connection that timed out while the room's endpoint no longer
// answers: the room went quiet, not the page. The connection is dropped, so the
// next call finds the room as it is then.
async function roomWentQuiet(e, name) {
  if (!name || !e || !/^timeout: /.test(e.message)) return e;
  let r;
  try { r = roomRegistry()[name]; } catch { return e; }
  if (!r || !r.cdp) return e;
  try { if ((await rooms.fetch(`http://${r.cdp.host}:${r.cdp.port}/${r.cdp.token}/json/version`, { signal: AbortSignal.timeout(1500) })).ok) return e; } catch {}
  const c = rooms.conns.get(name);
  rooms.conns.delete(name);
  if (c) c.then((x) => x.close(), () => {});
  return new Error(`timeout: room '${name}' stopped answering ${roomRecover(name)}; the call may have run`);
}
export async function roomsWhy(msg) {
  if (typeof msg !== "string" || !(ROOM_ABSENT_ERR.test(msg) || ROOM_DOWN_ERR.test(msg))) return msg;
  let reg;
  try { reg = Object.values(roomRegistry()); } catch { return msg; }
  const state = await Promise.all(reg.map(async (r) => {
    if (!r.cdp) return "down";
    try { return (await rooms.fetch(`http://${r.cdp.host}:${r.cdp.port}/${r.cdp.token}/json/version`, { signal: AbortSignal.timeout(1000) })).ok === true ? "up" : "not answering"; }
    catch (e) { return roomSilent(e) ? "not answering" : "down"; }
  }));
  const up = state.map((x) => x === "up");
  const host = (o) => { try { return new URL(o).host; } catch { return String(o); } };
  const row = (r, i) => {
    const sites = (r.sites || []).map((s) => host(s.origin));
    return `${r.name} (${state[i]}${sites.length ? `; signed in: ${sites.join(", ")}` : ""})`;
  };
  const here = reg.length ? `rooms here: ${reg.map(row).join(", ")}` : "no rooms yet";
  const m = ROOM_ABSENT_ERR.exec(msg);
  if (!m) return `${msg}; ${here}`;
  if (!reg.length) return msg.replace(ROOM_ABSENT_ERR, `no_browser: no room '${m[1]}'; ${here}; make it: `);
  const live = reg.filter((r, i) => up[i]).map((r) => r.name), dead = reg.filter((r, i) => !up[i]).map((r) => r.name);
  const pick = live.length ? `new_tab {app:"room:${live[0]}"}` : `new_tab {app:"room:${dead[0]}"} once it is up`;
  const start = dead.length ? ` (start one: ${dead.map((n) => `${roomsCmd()} up ${n}`).join("; ")})` : "";
  return msg.replace(ROOM_ABSENT_ERR, `no_browser: no room '${m[1]}'; ${here}; use one: ${pick}${start}, or make it: `);
}
export function roomsReset(over = {}) {
  for (const c of rooms.conns.values()) c.then((x) => x.close(), () => {});
  rooms.conns.clear();
  rooms.notify = (a) => notify(a);
  rooms.cli = null;
  rooms.client = rooms.ancestors = null;
  Object.assign(rooms, over);
}

const ROOM_OWNER = randomBytes(12).toString("hex");
const ROOM_LEASE_IDLE_MS = 5000, ROOM_CLAIM_IDLE_MS = 15 * 60000;
const ROOM_LABEL = /^[a-z][a-z0-9-]{0,30}$/;
const roomFile = (dir, tabId) => join(rooms.home, "run", dir, createHash("sha256").update(tabId).digest("hex") + ".json");
const roomLeaseFile = (tabId) => roomFile("leases", tabId);
const roomClaimFile = (tabId) => roomFile("claims", tabId);
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
};
const roomLeaseLive = (s) => !!s && pidAlive(s.pid);
// A live lease holds its tab mid-call and for five seconds after; test/fixtures/leases.json has the cases.
export const roomLeaseHeld = (s) => roomLeaseLive(s) && (s.active || Date.now() - s.last < ROOM_LEASE_IDLE_MS);
// rooms marks a tab the user is watching or driving in its viewer with
// control/<name>/viewing/<targetId>.json, {pid, since}, while that pid lives.
function roomViewing(tabId) {
  const m = ROOM_HANDLE.exec(String(tabId));
  if (!m || !/^[\w-]+$/.test(m[2])) return false;
  try { return pidAlive(readJson(join(rooms.home, "control", m[1], "viewing", m[2] + ".json"))?.pid); } catch { return false; }
}
const readJson = (path) => {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
};
function writeJson(path, v) {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const tmp = path + "." + ROOM_OWNER + ".tmp";
  writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 });
  renameSync(tmp, path);
}
const roomLeaseChange = (tabId, update) => roomFileChange(roomLeaseFile(tabId), update);
async function roomFileChange(path, update) {
  const lock = path + ".lock";
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  let held = false;
  for (let n = 0; n < 50; n++) {
    try { mkdirSync(lock, { mode: 0o700 }); held = true; break; }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > ROOM_LEASE_IDLE_MS) rmSync(lock, { recursive: true, force: true }); } catch {}
      await sleep(10);
    }
  }
  if (!held) throw new Error("tab_held: room tab lease is busy; retry");
  try {
    const state = readJson(path);
    // undefined leaves the lease as it is and null removes it, as rooms' leases.mjs reads them.
    const next = update(state);
    if (next === null) rmSync(path, { force: true });
    else if (next !== undefined) writeJson(path, next);
    return { old: state, next };
  } finally { rmSync(lock, { recursive: true, force: true }); }
}
const roomLeaseNew = (tabId) => ({ owner: ROOM_OWNER, pid: process.pid, last: Date.now(), active: false, tabId });

// A claim (run/claims, beside the lease, which rooms' viewer overwrites) keeps a tab
// new_tab made its server's, or with a label one agent's, past the lease's idle window:
// until close_tab, its server's exit or ROOM_CLAIM_IDLE_MS without a call. A labeled tab
// answers only to room:<name>:<label>, so subagents of one server stay apart. Claims
// change only under their tab's lease lock.
const roomClaimLive = (c) => !!c && Date.now() - c.last <= ROOM_CLAIM_IDLE_MS && pidAlive(c.pid);
function roomClaim(tabId) {
  const c = readJson(roomClaimFile(tabId));
  if (c && !roomClaimLive(c)) { rmSync(roomClaimFile(tabId), { force: true }); return null; }
  return c;
}
const roomClaimSet = (tabId, c) => c ? writeJson(roomClaimFile(tabId), c) : rmSync(roomClaimFile(tabId), { force: true });
const roomClaimNew = (room, tabId, label) => ({ room, tabId, label, owner: ROOM_OWNER, pid: process.pid, client: rooms.client ?? process.ppid, last: Date.now() });
const roomClaimHeld = (c) => roomKin(c) && c.label
  ? `tab_held: this room tab is yours as room:${c.room}:${c.label}; target that handle`
  : `tab_held: room tab claimed ${c.label ? `as ${c.label} ` : ""}by pid ${c.pid}; open your own with new_tab {app:"room:${c.room}", label}`;
// A browser tab perch opened (new_tab, a loft tab, a popup of one) is its server's, in
// run/tabs beside the room claims (roomReap walks run/claims and must not reap these).
// It holds only while it proves the tab is the one opened: its server alive, the same
// browser process (Chromium tab ids repeat after a browser restart) and a call within
// idleMs. A claim that can't be written or read holds nothing, as before claims.
// Targets given by tabIndex aren't checked; only handles are.
export const tabClaims = {
  idleMs: ROOM_CLAIM_IDLE_MS,
  // How long a claimed tab goes uncalled before a sweep closes it (PERCH_TAB_IDLE_MS, 0: never).
  closeMs: process.env.PERCH_TAB_IDLE_MS != null && process.env.PERCH_TAB_IDLE_MS !== "" ? Number(process.env.PERCH_TAB_IDLE_MS) : 3600000,
  busy: new Map(),
  timer: null,
  opened(from, tabId, url = null) {
    const c = tabClaim(from);
    if (c && roomOwn(c) && typeof tabId === "string" && !isRoomTab(tabId)) tabClaimSet(tabId, tabClaimNew(tabId, c.browser, url));
  },
};
// Keyed by the tab, not its generation (a reused loft tab's `~n`): another server that
// never saw the reuse names the tab without it, and must still find it held.
const tabBase = (tabId) => String(tabId).replace(/~\d+$/, "");
const tabClaimFile = (tabId) => roomFile("tabs", tabBase(tabId));
const tabClaimLive = (c) => !!c && Date.now() - c.last <= tabClaims.idleMs && pidAlive(c.pid) && pidAlive(c.browser);
// The tab's claim file while the browser that opened the tab still runs, held or lapsed.
function tabClaim(tabId) {
  if (typeof tabId !== "string" || isRoomTab(tabId)) return null;
  let c = null;
  try { c = readJson(tabClaimFile(tabId)); } catch {}
  return c && tabBase(c.tabId) === tabBase(tabId) && pidAlive(c.browser) ? c : null;
}
function tabClaimSet(tabId, c) {
  try { if (c) writeJson(tabClaimFile(tabId), c); else rmSync(tabClaimFile(tabId), { force: true }); } catch { return; }
  if (c) tabSweepArm();
}
// Sweeps run every few minutes once a server holds a claim, or finds one left at start.
function tabSweepArm() {
  if (tabClaims.timer || !(tabClaims.closeMs > 0)) return;
  tabClaims.timer = setInterval(() => { tabClaimSweep().catch(() => {}); }, Math.min(5 * 60000, tabClaims.closeMs));
  tabClaims.timer.unref?.();
}
// `url`: the page perch last saw there, which a sweep requires before it closes the tab.
const tabClaimNew = (tabId, browser, url = null, extra = {}) => ({ tabId, browser, url, ...extra, owner: ROOM_OWNER, pid: process.pid, client: rooms.client ?? process.ppid, last: Date.now() });
const tabClaimMine = (c) => ({ ...c, owner: ROOM_OWNER, pid: process.pid, client: rooms.client ?? process.ppid, last: Date.now() });
const tabClaimHeld = (c) => new Error(`tab_held: another agent's tab (perch pid ${c.pid} opened it); open your own with new_tab`);
function tabClaimsLive() {
  const out = new Map();
  for (const f of jsonFiles(join(rooms.home, "run", "tabs"))) {
    let c = null;
    try { c = readJson(f); } catch {}
    if (tabClaimLive(c)) out.set(tabBase(c.tabId), c);
  }
  return out;
}
// The URL as the browser reports it (https://a.test -> https://a.test/).
const claimUrl = (u) => { try { return new URL(u).href; } catch { return typeof u === "string" ? u : null; } };
// The page a result saw the tab on: navigate's, a readback's or wait {user}'s url, or
// a snapshot header's.
function seenUrl(name, result) {
  if (name === "accessibility_snapshot" && typeof result === "string" && result.startsWith("# {")) {
    try { const h = JSON.parse(result.slice(2, result.indexOf("\n") < 0 ? undefined : result.indexOf("\n"))); return typeof h.url === "string" ? h.url : null; } catch { return null; }
  }
  return (name === "navigate" || name === "click" || name === "wait") && result && typeof result === "object" && typeof result.url === "string" ? result.url : null;
}
// After a call: a new tab is claimed, a moved or renamed handle carries its claim, a
// closed one lets it go, a lapsed one is the caller's now, and a used one is touched at
// most every 10s. navigate records the page it left the tab on.
function tabClaimAfter(name, args, shown, claim, result, moved) {
  const obj = result && typeof result === "object" && !Array.isArray(result);
  if (name === "new_tab" && obj && "__pid" in result) {
    const { __pid, ...rest } = result;
    if (Number.isInteger(__pid) && typeof rest.tabId === "string" && !isRoomTab(rest.tabId)) {
      tabClaimSet(rest.tabId, tabClaimNew(rest.tabId, __pid, claimUrl(args.url == null ? "about:blank" : String(args.url)), loft.tabWin.has(rest.tabId) ? { loft: true } : {}));
    }
    return rest;
  }
  if (!claim) return result;
  if (name === "close_tab" && obj && result.ok === true) { tabClaimSet(shown, null); return result; }
  const now = obj && typeof result.tabId === "string" && result.tabId !== shown ? result.tabId : moved && moved !== shown ? moved : null;
  const seen = seenUrl(name, result), url = seen && claimUrl(seen) !== claim.url ? { url: claimUrl(seen) } : {};
  if (now) { tabClaimSet(shown, null); tabClaimSet(now, { ...tabClaimMine(claim), ...url, tabId: now }); }
  else if (!roomOwn(claim) || url.url || Date.now() - claim.last > 10000) tabClaimSet(shown, { ...(roomOwn(claim) ? { ...claim, last: Date.now() } : tabClaimMine(claim)), ...url });
  if (name === "click" && obj && result.opened && result.opened.tabId) tabClaims.opened(now || shown, result.opened.tabId, typeof result.opened.url === "string" ? claimUrl(result.opened.url) : null);
  return result;
}
// Closes a claimed tab nobody called for closeMs (this server's, or one whose server is
// gone) when the runtime proves it untouched; any other outcome lets the claim go and
// leaves the tab. A claim whose browser quit goes with no Apple Event. Loft tabs are
// loftIdle's; a tab mid-call here is skipped.
export async function tabClaimSweep() {
  if (!(tabClaims.closeMs > 0)) return;
  for (const f of jsonFiles(join(rooms.home, "run", "tabs"))) {
    let c = null;
    try { c = readJson(f); } catch {}
    if (!c || typeof c.tabId !== "string") continue;
    if (!pidAlive(c.browser)) { rmSync(f, { force: true }); continue; }
    const mine = c.owner === ROOM_OWNER;
    if (tabClaims.busy.has(c.tabId) || Date.now() - c.last <= tabClaims.closeMs || (!mine && pidAlive(c.pid))) continue;
    // A loft tab's window is loftIdle's to close; its claim just goes.
    if (c.loft) { rmSync(f, { force: true }); continue; }
    let r = null;
    // A Safari handle is found by window, index and URL, which can be a sibling tab's or
    // the user's; it can't prove which, so the claim goes and the tab stays.
    if (c.url && !c.tabId.startsWith("safari:")) try { r = await rt("closeTab", { target: { tabId: c.tabId }, guard: { pid: c.browser, url: c.url } }); } catch {}
    const now = readJson(f);
    if (now && now.owner === c.owner && now.last === c.last) rmSync(f, { force: true });
    if (r && r.ok) refMaps.delete(tabKey({ tabId: c.tabId }));
  }
}
// An agent's helper script loads a perch of its own, in a process the agent's client started
// from its shell. A claim records its server's parent (the client), so a perch with that
// client among its ancestors is the same agent's and shares the claim; the claim stays its
// server's. The ancestors are read once, since a daemon's parents exit and leave it launchd's.
let roomAncestry = null;
function roomAncestors() {
  if (rooms.ancestors) return rooms.ancestors();
  if (roomAncestry) return roomAncestry;
  const up = [];
  try {
    const parent = new Map(execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8", timeout: 5000 }).trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number)));
    for (let p = parent.get(process.pid); p > 1 && !up.includes(p); p = parent.get(p)) up.push(p);
  } catch {}
  return (roomAncestry = up);
}
const roomKin = (c) => !!c && c.owner !== ROOM_OWNER && Number.isInteger(c.client) && c.client > 1 && roomAncestors().includes(c.client);
const roomOwn = (c) => !!c && (c.owner === ROOM_OWNER || roomKin(c));
// Reserve a room label before reading claims or creating a target. The holder refreshes
// `last` every ROOM_LABEL_BEAT_MS, so a reservation nobody refreshed for ROOM_LEASE_IDLE_MS
// (a crashed holder, a reused pid, a release that found the lock busy) is anyone's.
// Nothing slow runs under the file lock, and a failed release never masks fn's result.
const ROOM_LABEL_BEAT_MS = 1000, ROOM_LABEL_WAIT_MS = 30000;
const roomLabelLive = (s) => !!s && Date.now() - s.last <= ROOM_LEASE_IDLE_MS && pidAlive(s.pid);
async function withRoomLabel(name, label, fn) {
  const path = roomFile("labels", `room:${name}:${label}`);
  const token = randomBytes(12).toString("hex");
  const mine = (s) => s?.token === token;
  const until = Date.now() + ROOM_LABEL_WAIT_MS;
  for (;;) {
    try {
      const { next } = await roomFileChange(path, (s) => roomLabelLive(s) ? undefined : { owner: ROOM_OWNER, pid: process.pid, last: Date.now(), token });
      if (mine(next)) break;
    } catch (e) { if (!/^tab_held/.test(e.message)) throw e; }
    if (Date.now() > until) throw new Error(`tab_held: room label ${label} is busy; retry`);
    await sleep(20);
  }
  const beat = setInterval(() => roomFileChange(path, (s) => mine(s) ? { ...s, last: Date.now() } : undefined).catch(() => {}), ROOM_LABEL_BEAT_MS);
  beat.unref?.();
  try { return await fn(); }
  finally {
    clearInterval(beat);
    await roomFileChange(path, (s) => mine(s) ? null : undefined).catch(() => {});
  }
}
const jsonFiles = (dir) => { try { return readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => join(dir, f)); } catch { return []; } };
function roomClaims() {
  return jsonFiles(join(rooms.home, "run", "claims")).map((f) => { try { return readJson(f); } catch { return null; } }).filter(Boolean);
}
// room:<name>:<label> names the tab claimed under that label; null for a targetId handle.
function roomLabeled(handle) {
  const m = ROOM_HANDLE.exec(String(handle));
  if (!m || !ROOM_LABEL.test(m[2])) return null;
  const c = roomClaims().find((x) => x.room === m[1] && x.label === m[2] && roomClaimLive(x));
  if (!c) throw new Error(`stale_tab: no tab is claimed as ${m[2]} in room ${m[1]}; new_tab {app:"room:${m[1]}", label:"${m[2]}"} opens one`);
  return { tabId: c.tabId, label: m[2] };
}
// Clears what dead servers left, and claims and leases of tabs the room no longer has.
// `at`: when `pages` was asked for. A claim or lease touched since is of a tab another
// server made after the listing, not of one that left.
async function roomReap(name, pages, at) {
  const ids = new Set(pages.map((p) => `room:${name}:${p.targetId}`));
  const gone = (x) => typeof x.tabId === "string" && x.tabId.startsWith(`room:${name}:`) && !ids.has(x.tabId) && !(x.last >= at);
  const stale = (c) => !!c && (!roomClaimLive(c) || gone(c));
  for (const c of roomClaims()) {
    if (stale(c)) await roomLeaseChange(c.tabId, () => { if (stale(readJson(roomClaimFile(c.tabId)))) roomClaimSet(c.tabId, null); return undefined; });
  }
  const dead = (s) => !!s && (!roomLeaseLive(s) || gone(s));
  for (const f of jsonFiles(join(rooms.home, "run", "leases"))) {
    let s = null;
    try { s = readJson(f); } catch {}
    if (dead(s)) await roomFileChange(f, (now) => dead(now) ? null : undefined);
  }
}
async function withRoomLease(tabId, note, fn, label = null) {
  // A person is watching or driving the tab in rooms' viewer until they close it.
  if (roomViewing(tabId)) throw new Error("tab_held: room tab held by the user in rooms view; retry after they close it (rooms logs <room> --follow --until handoff.ended)");
  await roomLeaseChange(tabId, (s) => {
    // An exited process holds nothing; the idle window only spans a live one's gap between calls.
    const c = roomClaim(tabId);
    if (c && (!roomOwn(c) || (c.label ?? null) !== label)) throw new Error(roomClaimHeld(c));
    // The idle window keeps other agents off between calls; an agent's server and its helper wait only out each other's call.
    const held = s && s.owner !== ROOM_OWNER && (roomOwn(c) ? roomLeaseLive(s) && s.active : roomLeaseHeld(s));
    if (held) throw new Error(`tab_held: room tab held by pid ${s.pid}; retry after five seconds idle`);
    if (c) roomClaimSet(tabId, { ...c, last: Date.now() });
    return { ...roomLeaseNew(tabId), active: true };
  });
  try {
    return await fn();
  } finally {
    await roomLeaseChange(tabId, (s) => s?.owner === ROOM_OWNER ? { ...s, active: false, last: Date.now() } : undefined);
  }
}

const ROOM_HANDLE = /^room:([a-z][a-z0-9-]{0,30}):(.+)$/;
export const ROOM_APP = /^room(?::([a-z][a-z0-9-]{0,30}))?$/;
const isRoomTab = (tabId) => typeof tabId === "string" && tabId.startsWith("room:");
const roomCall = (fn, args) => isRoomTab(args && args.target && args.target.tabId) ||
  (fn === "newTab" && ROOM_APP.test(String(args && args.app))) ||
  (args && args.target && args.target.tabId == null && ROOM_APP.test(String(args.target.app)));
// A page call's cap: the runtime's POLL_EXEC_SECS, and STEP_EXEC_SECS for a step.
const ROOM_EXEC_SECS = 2, ROOM_STEP_SECS = 5, ROOM_SEND_MS = 30000, ROOM_UPGRADE_MS = 3000;
const ROOM_MAY_HAVE_RUN = "; it may have run, and the page may be navigating; retry after checking the page";

function roomRegistry() {
  const file = join(rooms.home, "rooms.json");
  let reg;
  try { reg = JSON.parse(readFileSync(file, "utf8")); }
  catch (e) { if (e.code === "ENOENT") return {}; throw new Error(`no_browser: can't read ${file}: ${e.message}`); }
  return (reg && reg.rooms) || {};
}

const roomNoReply = (secs) => Object.assign(new Error(`timeout: ${HANG.noReply}${secs}s`), { noReply: true });
const roomDialog = (p) => ({ kind: p.type === "beforeunload" ? "leave" : p.type, message: p.message || "" });

// One browser-level connection per room, kept open: sessions are flattened onto it.
function roomConn(name) {
  let p = rooms.conns.get(name);
  if (!p) {
    p = roomConnect(name);
    p.then((c) => { c.entry = p; }, () => {});
    rooms.conns.set(name, p);
    p.catch(() => { if (rooms.conns.get(name) === p) rooms.conns.delete(name); });
  }
  return p;
}
async function roomConnect(name) {
  const r = roomRegistry()[name];
  if (!r || !r.cdp) throw noRoom(name);
  // Once its endpoint has answered, a room that goes quiet is hung or restarting, not stopped.
  let silent = false;
  const down = () => silent ? roomHung(name) : new Error(`no_browser: room '${name}' is not up; start it: ${roomsCmd()} up ${name}`);
  let url;
  try {
    const res = await rooms.fetch(`http://${r.cdp.host}:${r.cdp.port}/${r.cdp.token}/json/version`, { signal: AbortSignal.timeout(3000) });
    silent = true;
    if (!res.ok) throw down();
    url = (await res.json()).webSocketDebuggerUrl;
  } catch (e) { silent = silent || roomSilent(e); throw down(); }
  if (typeof url !== "string") throw down();
  const sock = new rooms.WebSocket(url);
  await new Promise((res, rej) => {
    let settled = false;
    const fail = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.onopen = sock.onerror = sock.onclose = null;
      try { sock.close(); } catch {}
      rej(down());
    };
    const timer = setTimeout(fail, ROOM_UPGRADE_MS);
    sock.onopen = () => { if (!settled) { settled = true; clearTimeout(timer); res(); } };
    sock.onerror = fail;
    sock.onclose = fail;
  });
  const conn = { name, sock, id: 0, pending: new Map(), sessions: new Map(), bySession: new Map(), closed: false };
  conn.send = (method, params = {}, sessionId, ms = ROOM_SEND_MS) => {
    if (conn.closed) return Promise.reject(down());
    const id = ++conn.id;
    sock.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((res, rej) => {
      const t = setTimeout(() => { conn.pending.delete(id); rej(roomNoReply(Math.round(ms / 100) / 10)); }, ms);
      conn.pending.set(id, { res, rej, t, method, sessionId });
    });
  };
  conn.close = () => { conn.closed = true; try { sock.close(); } catch {} };
  sock.onmessage = (m) => {
    const msg = JSON.parse(typeof m.data === "string" ? m.data : String(m.data));
    if (msg.id != null) {
      const p = conn.pending.get(msg.id);
      if (!p) return;
      conn.pending.delete(msg.id);
      clearTimeout(p.t);
      if (msg.error) p.rej(new Error(`${p.method}: ${msg.error.message}`));
      else p.res(msg.result);
      return;
    }
    const S = msg.sessionId ? conn.bySession.get(msg.sessionId) : null;
    const P = msg.params || {};
    if (msg.method === "Page.javascriptDialogOpening" && S) {
      S.dialog = roomDialog(P);
      // The page is paused: a page call waiting on it gets the dialog now.
      for (const [id, p] of conn.pending) {
        if (p.sessionId !== S.id || p.method !== "Runtime.evaluate") continue;
        conn.pending.delete(id); clearTimeout(p.t); p.rej(dialogOpen(S.dialog));
      }
    } else if (msg.method === "Page.javascriptDialogClosed" && S) S.dialog = null;
    else if (msg.method === "Page.frameNavigated" && S && P.frame && !P.frame.parentId) { S.ctx = null; S.loaderId = P.frame.loaderId; }
    else if (msg.method === "Inspector.targetCrashed" && S) {
      S.crashed = true;
      // Nothing sent to a page with no renderer is ever answered, except a navigation.
      for (const [id, p] of conn.pending) {
        if (p.sessionId !== S.id || p.method === "Page.navigate" || p.method === "Inspector.enable") continue;
        conn.pending.delete(id); clearTimeout(p.t); p.rej(roomCrashed(`room:${name}:${S.targetId}`));
      }
    }
    // Reloaded, by this server's navigate or anyone's: the session never had its page events, so the next call makes another.
    else if (msg.method === "Inspector.targetReloadedAfterCrash" && S) roomForget(conn, S);
    else if (msg.method === "Target.detachedFromTarget") {
      const s = conn.bySession.get(P.sessionId);
      if (s) { conn.bySession.delete(P.sessionId); conn.sessions.delete(s.targetId); }
    }
    else if ((msg.method === "Browser.downloadWillBegin" || msg.method === "Browser.downloadProgress") && conn.download) conn.download(msg.method, P);
  };
  sock.onclose = () => {
    conn.closed = true;
    for (const p of conn.pending.values()) { clearTimeout(p.t); p.rej(down()); }
    conn.pending.clear();
    if (rooms.conns.get(name) === conn.entry) rooms.conns.delete(name);
  };
  // Browser-level default for this room connection. A `download` click
  // (roomDownloadClick) allows one download, then restores deny even if the click fails.
  await conn.send("Browser.setDownloadBehavior", { behavior: "deny" }).catch(() => {});
  return conn;
}

const roomGone = (tabId) => new Error(`stale_tab: ${tabId} is gone (closed or crashed); re-run list_tabs`);
// A page whose renderer ended: rooms' memory guard ends the heaviest one when the room runs low.
// The target stays listed and answers nothing but a navigation, which loads it again.
const roomCrashed = (tabId) => new Error(`stale_tab: ${tabId} crashed, most likely ended by the room when it ran low on memory; navigate it to load the page again (what the page held is gone)`);
function roomForget(conn, S) {
  conn.bySession.delete(S.id);
  conn.sessions.delete(S.targetId);
  conn.send("Target.detachFromTarget", { sessionId: S.id }).catch(() => {});
}
function roomSession(conn, targetId, tabId) {
  let s = conn.sessions.get(targetId);
  if (!s) {
    s = (async () => {
      let r;
      try { r = await conn.send("Target.attachToTarget", { targetId, flatten: true }); }
      catch (e) { throw /No target/i.test(e.message) ? roomGone(tabId) : e; }
      const S = { id: r.sessionId, targetId, ctx: null, dialog: null, loaderId: null, crashed: false };
      conn.bySession.set(S.id, S);
      // A crashed page answers this one, with its targetCrashed event ahead of the reply, and never Page.enable.
      await conn.send("Inspector.enable", {}, S.id);
      if (!S.crashed) await conn.send("Page.enable", {}, S.id);
      return S;
    })();
    conn.sessions.set(targetId, s);
    s.catch(() => { if (conn.sessions.get(targetId) === s) conn.sessions.delete(targetId); });
  }
  return s;
}
async function roomTarget(target, tool) {
  const tabId = roomLabeled(target && target.tabId)?.tabId ?? (target && target.tabId);
  const m = ROOM_HANDLE.exec(String(tabId));
  if (!m) throw new Error(`bad_args: ${tool} on a room needs target.tabId, a room:<name>:<id> handle from list_tabs {app:"room"}`);
  const conn = await roomConn(m[1]);
  const S = await roomSession(conn, m[2], tabId);
  if (S.crashed && tool !== "navigate" && tool !== "close_tab") throw roomCrashed(tabId);
  return { conn, S, name: m[1], targetId: m[2], tabId };
}
const ROOM_NOT_UP = /^no_browser: room '[^']+' is not up;/;
// The room's guard ends the heaviest page when memory runs out: one this short takes no new page.
const roomShort = (mem) => !!mem && mem.availableMb < Math.min(1024, mem.totalMb / 3);
// A page on the Mac, on a private address or blank needs no sign-in (null); else its host.
function roomFallbackHost(url) {
  let h;
  try { h = new URL(url).hostname; } catch { return null; }
  if (!h || h === "localhost" || h === "[::1]" || /\.(local|localhost|test)$/.test(h)) return null;
  if (isIPv4(h) && /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return null;
  return h;
}
// A host-only cookie belongs to that host. A domain cookie also covers subdomains.
// Sharing the last two labels (e.g. co.uk) says nothing about sharing a session.
async function roomFallback(asked, host) {
  const ours = (d) => host === d || (d.startsWith(".") && (host === d.slice(1) || host.endsWith(d)));
  const rows = await Promise.all(Object.keys(roomRegistry()).filter((n) => n !== asked).map(async (n) => {
    try {
      const conn = await roomConn(n), mem = await roomMemory(n);
      if (roomShort(mem)) return null;
      if (host && !(await conn.send("Storage.getCookies", {})).cookies.some((c) => ours(c.domain))) return null;
      return { n, free: mem ? mem.availableMb : -1 };
    } catch { return null; }
  }));
  return rows.filter(Boolean).sort((x, y) => y.free - x.free)[0]?.n ?? null;
}
// rooms' size rule: size=, else a --window-size flag, else 1440x900.
const roomSizeOf = (r) => r.size ?? ((r.flags ?? []).map((f) => /^--window-size=(\d+),(\d+)$/.exec(f)).find(Boolean)?.slice(1).join("x")) ?? "1440x900";
// The tab looks as it would in the room it was asked for: its size, and a phone room's
// scale, touch and user agent. For as long as this server's session to the tab lives.
async function roomFitAs(conn, targetId, tabId, asked, host) {
  const reg = roomRegistry(), r = reg[asked], flags = r.flags ?? [];
  const flag = (k) => flags.map((f) => f.startsWith(k + "=") ? f.slice(k.length + 1) : null).find((v) => v != null);
  const touch = flag("--touch-events") === "enabled", scale = Number(flag("--force-device-scale-factor")) || 0, ua = flag("--user-agent");
  if (roomSizeOf(r) === roomSizeOf(reg[host]) && !touch && !scale && !ua) return;
  const S = await roomSession(conn, targetId, tabId);
  const [width, height] = roomSizeOf(r).split("x").map(Number);
  await conn.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: touch }, S.id);
  if (ua) await conn.send("Emulation.setUserAgentOverride", { userAgent: ua }, S.id);
  if (touch) await conn.send("Emulation.setTouchEmulationEnabled", { enabled: true }, S.id);
}
// rooms' memory guard, as its relay reports it: {totalMb, availableMb, ended, last}, or null.
async function roomMemory(name) {
  const r = roomRegistry()[name];
  try {
    const res = await rooms.fetch(`http://${r.cdp.host}:${r.cdp.port}/${r.cdp.token}/rooms/memory`, { signal: AbortSignal.timeout(1000) });
    const m = res.ok ? await res.json() : null;
    return m && Number.isFinite(m.totalMb) && Number.isFinite(m.availableMb) ? m : null;
  } catch { return null; }
}
// Chrome's own UI (the omnibox popup, chrome://<x>.top-chrome/) is a "page" target
// too since Chrome 156; it is no tab, and a screenshot of it is a 16px strip.
const CHROME_UI = /^chrome:\/\/[^/]*\.top-chrome\//;
const roomPages = async (conn) => (await conn.send("Target.getTargets")).targetInfos.filter((x) => x.type === "page" && !CHROME_UI.test(x.url || ""));

// Page JS in perch's isolated world. A world lost to a navigation is made again
// and the script sent again: a world that's gone ran nothing.
async function roomExec(t, js, secs = ROOM_EXEC_SECS) {
  const { conn, S } = t;
  for (let i = 0; ; i++) {
    if (S.dialog) throw dialogOpen(S.dialog);
    let ctx, r;
    try {
      ctx = await roomCtx(t);
      r = await conn.send("Runtime.evaluate", { expression: js, contextId: ctx, returnByValue: true }, S.id, secs * 1000);
    } catch (e) {
      if (/Cannot find context|Session with given id not found|No frame/i.test(e.message)) {
        if (/Session with given id/i.test(e.message)) { conn.sessions.delete(S.targetId); throw roomGone(t.tabId); }
        S.ctx = null;
        if (i < 3) continue;
      }
      throw e;
    }
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`tab_not_scriptable: the page script did not run: ${String((d.exception && d.exception.description) || d.text).split("\n")[0].slice(0, 200)}`);
    }
    return r.result ? r.result.value : undefined;
  }
}
function roomCtx(t) {
  const { conn, S } = t;
  if (S.ctx == null) {
    S.ctx = (async () => {
      const { frameTree } = await conn.send("Page.getFrameTree", {}, S.id);
      return (await conn.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "perch" }, S.id)).executionContextId;
    })();
    S.ctx.catch(() => {});
  }
  return S.ctx;
}
// eval_js {world:"main"} and {awaitPromise}: one Runtime.evaluate that awaits the
// script, in the page's own world (no injected <script>, so no CSP or Trusted
// Types refusal) or perch's, with the result shapes of the kicked protocol.
async function roomEval(js, target, { main, awaitPromise, timeout, shape }) {
  const t = await roomTarget(target, "eval_js"), what = main ? "world main" : "awaitPromise";
  if (t.S.dialog) throw dialogOpen(t.S.dialog);
  const run = awaitPromise ? `await (async function(){${js}\n})()` : `(function(){${js}\n})()`;
  const expression = `(async function(){var E=${main ? MW_ERROR_SHAPE : ERROR_SHAPE},o;try{var r=${run};o={value:r===undefined?null:${shape ? `(${EVAL_SHAPE})(r)` : "r"}}}catch(e){o=E(e)}try{return JSON.stringify(o)}catch(e){return JSON.stringify(E(e))}})()`;
  let r;
  for (let i = 0; ; i++) {
    try {
      r = await t.conn.send("Runtime.evaluate", { expression, ...(main ? {} : { contextId: await roomCtx(t) }), awaitPromise: true, returnByValue: true }, t.S.id, timeout + JXA_OVERHEAD);
      break;
    } catch (e) {
      if (e.noReply) throw new Error(`timeout: eval_js (${what}) timed out after ${timeout}ms; the code ran and may still be running, so check the page before running it again`);
      if (/Cannot find context/i.test(e.message) && i < 2) { t.S.ctx = null; continue; }
      if (/context was destroyed|Inspected target navigated/i.test(e.message)) throw new Error(`timeout: eval_js (${what}) lost its result before ${main ? "it" : "the promise"} settled${ROOM_MAY_HAVE_RUN}; don't await across a click that navigates: click, then wait {url} or wait {quiet}, then read in a new call`);
      throw e;
    }
  }
  if (r.exceptionDetails) throw new Error(`tab_not_scriptable: the page script did not run: ${String((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text).split("\n")[0].slice(0, 200)}`);
  const text = r.result ? r.result.value : "";
  if (main) return mainResult(text);
  const v = parsePage(text);
  return v && Object.hasOwn(v, "value") ? v.value : v;
}
const roomValue = (r) => { try { return r != null && r !== "" ? JSON.parse(String(r)) : null; } catch { return null; } };
// A read is sent once more after a dropped reply; a step never is.
async function roomRead(t, js) {
  try { return JSON.parse(String(await roomExec(t, js))); }
  catch (e) { if (!e.noReply) throw e; return JSON.parse(String(await roomExec(t, js, 2 * ROOM_EXEC_SECS))); }
}
async function roomStep(t, js) {
  try { return JSON.parse(String(await roomExec(t, js, ROOM_STEP_SECS))); }
  catch (e) { if (e.noReply) throw new Error(`timeout: ${HANG.noReply}${ROOM_STEP_SECS}s${ROOM_MAY_HAVE_RUN}`); throw e; }
}
async function roomAfterStep(tool, f) {
  try { return await f(); } catch (e) {
    if (!e.noReply) throw e;
    throw new Error(`timeout: the ${tool}${HANG.ranNoReply}; the page may be navigating; don't ${tool} again, check the page`);
  }
}
const roomFatal = (e) => /^(stale_tab|dialog_open|no_browser): /.test(e.message);
// The runtime's poll: `js` until non-null/non-false (or `done(v)`), each failed
// run a "not yet"; with `step`, a dropped reply ends it.
async function roomPoll(t, js, timeout, interval, step, done, start = Date.now()) {
  const deadline = start + timeout;
  for (;;) {
    let v = null;
    const src = typeof js === "function" ? js() : js;
    try { v = roomValue(await roomExec(t, src, step ? ROOM_STEP_SECS : Math.max(0.1, Math.min(ROOM_EXEC_SECS, (deadline - Date.now()) / 1000)))); }
    catch (e) { if (roomFatal(e) || (step && e.noReply)) throw e; }
    if (done ? done(v) : v !== null && v !== false) return { value: v, waited: Date.now() - start };
    const left = deadline - Date.now();
    if (left > 0) await sleep(Math.min(typeof interval === "function" ? interval(Date.now() - start) : interval, left));
    if (Date.now() >= deadline) return null;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The runtime's pace.
const roomPace = (waited) => (waited < 3000 ? 50 : Math.min(1000, Math.round(waited / 20)));
const roomThrew = (v) => !!v && v.__perch_error != null;
const roomFault = (v) => { const n = v && v.__perch_error_name; return typeof n === "string" && /^[A-Za-z_$][\w$]{0,39}$/.test(n) ? n : "Error"; };
const roomArmFault = (tool, v) => ({ ok: false, error: `${tool}: the page script failed on this page (${roomFault(v)}); nothing was ${tool === "press" ? "pressed" : "clicked"}` });
const roomCheckFault = (tool, v) => `${tool}: the ${tool === "press" ? "key" : "click"} was sent; the page script failed checking it (${roomFault(v)}); outcome unverified`;
// The tab is shown inside the room (no window of the user's moves) so it paints
// for a screenshot and takes input like a foreground tab.
export const roomShotWait = { ms: 5000 };
const roomShow = (t) => t.conn.send("Target.activateTarget", { targetId: t.targetId });
// Answers what the trusted recorder saw at the press, read before the release:
// a link's click navigates on release, and the check after it would read the
// next document.
const ROOM_DOWN = "(function(){var t=window.__perch_trusted;return JSON.stringify(t?{down:t.down===null&&t.miss?false:t.down}:null)})()";
async function roomMouseClick(t, x, y) {
  const at = { x, y, button: "left", clickCount: 1 };
  await t.conn.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, t.S.id);
  await t.conn.send("Input.dispatchMouseEvent", { type: "mousePressed", buttons: 1, ...at }, t.S.id);
  let down = null;
  try { down = roomValue(await roomExec(t, ROOM_DOWN)); } catch {}
  await t.conn.send("Input.dispatchMouseEvent", { type: "mouseReleased", buttons: 0, ...at }, t.S.id);
  return down;
}
// A check that read another document (hit undefined) after a press the page
// recorded: the click landed and the page navigated.
function roomLanded(check, down) {
  if (!check || check.hit !== undefined || !down || down.down == null) return check;
  return Object.assign({}, check, { hit: down.down, note: "the page navigated after the click" });
}
// CDP modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8. The room is Linux, where
// cmd does nothing, so cmd is sent as ctrl. A chord types no text.
async function roomKey(t, chord) {
  const k = parseKey(chord);
  const ctrl = k.ctrlKey || k.metaKey, chorded = ctrl || k.altKey;
  const text = chorded ? undefined : k.key === "Enter" ? "\r" : k.key.length === 1 ? k.key : undefined;
  const ev = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, modifiers: (k.altKey ? 1 : 0) | (ctrl ? 2 : 0) | (k.shiftKey ? 8 : 0) };
  await t.conn.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...ev, ...(text && { text, unmodifiedText: text }) }, t.S.id);
  await t.conn.send("Input.dispatchKeyEvent", { type: "keyUp", ...ev }, t.S.id);
}

async function roomClickBlank(t, href, tok, go) {
  let before = null;
  try { before = new Set((await roomPages(t.conn)).map((p) => p.targetId)); } catch {}
  const r = await go();
  if (!r) return r;
  const mine = r.tok === tok, taken = r.taken === tok;
  delete r.tok; delete r.taken;
  if (taken) return { ok: false, error: "click: another perch call on this tab sent this click; not verified" };
  if (r.ok !== true) return r;
  if (!mine) return { ok: false, error: "click: sent on another perch call's element; not verified" };
  return before ? roomOpened(t, r, before, href) : r;
}
// The tab a click opened, by the room's target list before and after.
async function roomOpened(t, r, before, href) {
  const cancelled = !!r.cancelled;
  delete r.cancelled;
  for (const end = Date.now() + (cancelled ? 0 : 500); ;) {
    const fresh = (await roomPages(t.conn).catch(() => [])).find((p) => !before.has(p.targetId));
    if (fresh) {
      delete r.blocked; delete r.href; delete r.note;
      r.opened = { tabId: `room:${t.name}:${fresh.targetId}`, url: fresh.url };
      return r;
    }
    if (Date.now() >= end) break;
    await sleep(50);
  }
  if (!cancelled && !r.opened && !r.blocked) {
    r.unconfirmed = true; r.href = href;
    r.note = "no new tab within 0.5s; it may be blocked or still opening: list_tabs urlContains href";
  }
  return r;
}
async function roomReadback(t, a, tok) {
  let lost = false;
  const mine = (v) => { if (v && ((v.tok != null && v.tok !== tok) || v.done)) lost = true; return !lost; };
  const v = await roomAfterStep("click", async () => {
    const r = await roomPoll(t, a.read, a.settle, 50, false, (x) => !mine(x) || (!!x && !x.pending));
    if (lost) return null;
    const f = r ? r.value : await roomRead(t, a.readFinal);
    mine(f);
    return f;
  });
  if (lost) return { ok: false, error: "timeout: click sent, but another perch call on this tab took over its readback state; the outcome is not verified" };
  if (roomThrew(v)) return { ok: false, error: `click: the click was sent; the page script failed reading it back (${roomFault(v)}); outcome unverified` };
  if (v) delete v.tok;
  return v;
}
async function roomProbe(t, js) {
  for (let i = 0; ; i++) {
    const p = await roomRead(t, js);
    if (!p || !p.retry) return p;
    if (i >= 20) return { ok: false, error: "tab never became visible to measure" };
    await sleep(50);
  }
}
// A room tab is one server's at a time (its lease), so the recorder's token is only dropped.
const noRec = (c) => { if (c && typeof c === "object") delete c.rec; return c; };
const roomClickCheck = async (t, a) => {
  const r = a.wait ? await roomPoll(t, a.wait, 300, 25) : null;
  return noRec(r ? r.value : await roomRead(t, a.check));
};
// A trusted click at the probed element's center, in page (CSS) pixels: CDP's
// own coordinate space, so no calibration or Accessibility walk is needed.
async function roomAimedClick(t, a, tool, before) {
  const p = await roomProbe(t, a.probe);
  if (!p || !p.ok) return { stop: p };
  if (a.tok != null && p.tok !== a.tok) return { stop: { ok: false, lost: true } };
  const bad = before && await before(p);
  if (roomThrew(bad)) return { stop: roomArmFault(tool, bad) };
  if (bad && bad.ok === false) return { stop: bad };
  const pt = { x: Math.round(p.cx), y: Math.round(p.cy) };
  const down = await roomMouseClick(t, pt.x, pt.y);
  const check = roomLanded(await roomAfterStep(tool, () => roomClickCheck(t, a)), down);
  const out = { ok: check.hit === true, el: p.el, point: pt, aim: "cdp", delivery: "cdp" };
  return { out: roomThrew(check) ? Object.assign(out, { ok: false, error: roomCheckFault(tool, check) }) : Object.assign(out, check), probe: p };
}
function roomLastSeen(v) {
  if (!v) return "";
  if (v.x != null) return "; the expression threw " + v.x;
  return v.n === false ? "" : "; last value: " + JSON.stringify(v.n);
}
async function roomListTabs(only, quiet) {
  const reg = roomRegistry();
  if (only && !reg[only]) throw noRoom(only);
  const names = only ? [only] : Object.keys(reg);
  const lists = await Promise.all(names.map(async (n) => {
    try {
      const conn = await roomConn(n), at = Date.now(), pages = await roomPages(conn);
      await roomReap(n, pages, at);
      return { rows: pages.map((p) => roomRow(n, p)) };
    }
    catch (e) { return { rows: [], failed: `room:${n} not listed: ${(await roomWentQuiet(e, n)).message}` }; }
  }));
  // Quiet leaves out a room that is stopped, never one that stopped answering: its tabs are still there.
  const rows = lists.flatMap((l) => l.rows), failed = lists.filter((l) => l.failed && (!quiet || / (is not|stopped) answering /.test(l.failed))).map((l) => l.failed);
  return { rows, failed };
}

// holder: who has the tab ("user" at rooms' viewer, a claim's label or pid, or a lease's pid); mine: this server.
function roomRow(n, p) {
  const tabId = `room:${n}:${p.targetId}`, row = { app: `room:${n}`, tabId, url: p.url || "", title: p.title || "" };
  let c = null, s = null;
  try { c = readJson(roomClaimFile(tabId)); s = readJson(roomLeaseFile(tabId)); } catch {}
  if (roomClaimLive(c) && c.label) row.tabId = `room:${n}:${c.label}`;
  if (roomViewing(tabId)) row.holder = "user";
  else if (roomClaimLive(c)) {
    row.holder = c.label || `pid ${c.pid}`;
    if (roomOwn(c)) row.mine = true;
  } else if (roomLeaseHeld(s)) {
    row.holder = `pid ${s.pid}`;
    if (s.owner === ROOM_OWNER) row.mine = true;
  }
  return row;
}

export const ROOM_LOGIN_PATH = /(^|\/)(login|log-in|signin|sign-in|sign_in|auth|session\/new)([\/?#]|$)/i;
async function roomHandoff(t, href) {
  let u, login = false;
  try {
    u = new URL(href);
    login = HANDOFF_HOST.test(u.hostname.toLowerCase()) || ROOM_LOGIN_PATH.test(u.pathname + u.search);
    const site = roomRegistry()[t.name]?.sites?.find((s) => s.origin === u.origin);
    if (site && new RegExp(site.signedOut, "i").test(u.pathname + u.search)) login = true;
  } catch {}
  let page;
  try {
    page = await roomRead(t, `JSON.stringify({password:[...document.querySelectorAll('input[type=password]')].some(x=>!x.hidden&&getComputedStyle(x).display!=='none'&&getComputedStyle(x).visibility!=='hidden'),frames:[...document.querySelectorAll('iframe')].map(x=>x.src)})`);
  } catch { return login ? "login_path" : null; }
  const challenge = page.frames?.some((src) => {
    try { return handoffFrame(src) && /^https?:/.test(src); } catch { return false; }
  });
  if (challenge) return "challenge_frame";
  if (login) return "login_path";
  return page.password ? "password_field" : null;
}

const ROOM_FNS = {
  async evalJs(a) {
    const t = await roomTarget(a.target, a.tool || "eval_js");
    const v = await roomExec(t, a.js);
    if (!a.reread) return v;
    let o = null;
    try { o = JSON.parse(String(v)); } catch {}
    if (!o || typeof o !== "object" || o.fr == null) return v;
    const js = a.reread.split('"@perch_fr_tok@"').join(JSON.stringify(o.fr));
    try { o.rr = JSON.parse(String(await roomExec(t, js))); } catch (e) { o.rr = e.noReply ? { dropped: true } : null; }
    return JSON.stringify(o);
  },
  async reread(a) {
    const t = await roomTarget(a.target, "fill");
    try { return await roomExec(t, a.js); } catch (e) { if (e.noReply) return JSON.stringify({ dropped: true }); throw e; }
  },
  async wait(a) {
    const t = await roomTarget(a.target, "wait"), start = Date.now();
    if (a.quiet) {
      let last = start, quietFor = 0, armed = false, tok = null, act = null;
      const r = await roomPoll(t, () => (armed ? a.js : a.arm), a.timeout, 50, false, (v) => {
        const now = Date.now();
        if (v && v.__perch_error) return true;
        if (!v || v.fresh || v.tok !== tok || v.act !== act) last = now;
        if (v) { armed = true; tok = v.tok; act = v.act; }
        quietFor = now - last;
        return quietFor >= a.quiet;
      }, start);
      if (!r) throw new Error(`timeout: wait timed out after ${a.timeout}ms; the page never stayed quiet for ${a.quiet}ms`);
      if (r.value.__perch_error) throw new Error(`wait: the page script failed on this page (${roomFault(r.value)}); nothing verified`);
      return { waited: Date.now() - start, quietFor };
    }
    let last = null;
    const done = a.tok ? (v) => !!v && (!!v.seen || !!v.lost || v.tok !== a.tok)
      : a.expr ? (v) => { if (v) last = v; return !!v && !!v.y; } : null;
    const r = await roomPoll(t, a.js, a.timeout, a.interval || roomPace, false, done, start);
    if (!r) throw new Error(`timeout: wait timed out after ${a.timeout}ms${a.expr ? roomLastSeen(last) : ""}`);
    if (r.value && r.value.bad && a.selector) throw new Error("wait: bad selector: " + a.selector);
    if (r.value && r.value.__perch_error) throw new Error(`wait: the page script failed on this page (${roomFault(r.value)}); nothing verified`);
    return r;
  },
  // Done when the main frame has committed the navigation's own loader (from
  // Page.frameNavigated) and its document reads complete. A same-document
  // navigation has no loader and is done at once.
  async navigate(a) {
    let t = await roomTarget(a.target, "navigate");
    const start = Date.now(), crashed = t.S.crashed;
    if (t.S.dialog) throw dialogOpen(t.S.dialog);
    const r = await t.conn.send("Page.navigate", { url: a.url }, t.S.id, a.timeout);
    if (r.errorText) return { loadFailed: true };
    // A crashed page's session had no page events to follow the load by: take a new one on the new renderer.
    if (crashed) {
      roomForget(t.conn, t.S);
      t = await roomTarget(a.target, "navigate");
      if (t.S.crashed) throw roomCrashed(t.tabId);
    }
    const state = "JSON.stringify({href:location.href,ready:document.readyState})";
    if (!r.loaderId) {
      const href = (await roomRead(t, state)).href;
      return { href, waited: true, handoff: await roomHandoff(t, href) };
    }
    const left = () => a.timeout - (Date.now() - start);
    while (!crashed && t.S.loaderId !== r.loaderId && left() > 0) await sleep(25);
    if (!crashed && t.S.loaderId !== r.loaderId) {
      const now = (await roomPages(t.conn).catch(() => [])).find((p) => p.targetId === t.targetId);
      return { notCommitted: now ? now.url : "", after: a.timeout };
    }
    const done = await roomPoll(t, state, Math.max(0, left()), 50, false, (v) => !!v && v.ready === "complete");
    if (done) return { href: done.value.href, waited: true, handoff: await roomHandoff(t, done.value.href) };
    let now = null;
    try { now = await roomRead(t, state); } catch {}
    const href = now ? now.href : a.url;
    return { href, waited: false, handoff: now ? await roomHandoff(t, href) : null };
  },
  async newTab(a) {
    const asked = ROOM_APP.exec(String(a.app))[1];
    if (!asked) throw new Error("bad_args: new_tab in a room takes app:\"room:<name>\"");
    const label = a.label ?? null;
    if (label != null && !ROOM_LABEL.test(String(label))) throw new Error("bad_args: new_tab label is lowercase letters, digits and dashes, starting with a letter (31 at most)");
    // A room that is down costs a VM to start (and past the memory limit can't): the tab
    // goes to a room that is up and signed in to the site instead, at the down room's size.
    let name = asked, conn;
    try { conn = await roomConn(asked); }
    catch (e) {
      if (label || a.pinned || !ROOM_NOT_UP.test(e.message)) throw e;
      const host = roomFallbackHost(a.url);
      name = await roomFallback(asked, host);
      if (!name) throw Object.keys(roomRegistry()).length < 2 ? e : new Error(`${e.message}; ${host ? `no room that is up has ${host}'s cookies` : "no other room is up with memory to spare"}`);
      conn = await roomConn(name);
    }
    const run = async () => {
    const at = Date.now();
    const pages = await roomPages(conn);
    const out = (tabId, reused) => ({ app: `room:${name}`, tabId: label ? `room:${name}:${label}` : tabId, ...(reused ? { reused } : {}), ...(name !== asked && { instead_of: `room:${asked}` }) });
    const claim = (tabId) => roomClaimSet(tabId, roomClaimNew(name, tabId, label));
    // A label already claimed is its server's to have back, or a dead server's to take over.
    const had = label && roomClaims().find((c) => c.room === name && c.label === label && pages.some((p) => c.tabId === `room:${name}:${p.targetId}`));
    if (had) {
      await roomLeaseChange(had.tabId, () => {
        const c = roomClaim(had.tabId);
        if (c && !roomOwn(c)) throw new Error(roomClaimHeld(c));
        if (roomKin(c)) roomClaimSet(had.tabId, { ...c, last: Date.now() });
        else claim(had.tabId);
        return undefined;
      });
      return out(had.tabId, true);
    }
    await roomReap(name, pages, at);
    // A blank tab nobody has driven (the room starts with one) is handed out
    // before a new one is made; writing its lease and claim first keeps two callers off it.
    if (a.url === "about:blank") {
      for (const p of pages) {
        if (p.url !== "about:blank" || p.attached || p.openerId) continue;
        const tabId = `room:${name}:${p.targetId}`;
        const { next } = await roomLeaseChange(tabId, (s) => {
          if (s || roomClaim(tabId)) return undefined;
          claim(tabId);
          return roomLeaseNew(tabId);
        });
        if (next) { if (name !== asked) await roomFitAs(conn, p.targetId, tabId, asked, name); return out(tabId, true); }
      }
    }
    // The room's guard ends the heaviest page once memory runs out, which is rarely the new one:
    // a room that can't hold another refuses it instead. An image from before the guard says nothing.
    const mem = await roomMemory(name);
    if (roomShort(mem)) {
      throw new Error(`no_browser: room '${name}' has ${mem.availableMb} MB free of ${mem.totalMb} MB, and another page could make it end one that is open; close_tab one you are done with, or give the room more memory, which restarts it: ${roomsCmd()} down ${name}; ${roomsCmd()} set ${name} memory=${2 * Math.ceil(mem.totalMb / 1024)}G; ${roomsCmd()} up ${name}`);
    }
    // Its own window: a room tab behind another in one window is hidden and gets no animation
    // frames (requestAnimationFrame never fires), so canvas apps like Figma stall until activated.
    // Leased and claimed as made, or a blank one is the next caller's unused tab above.
    const { targetId } = await conn.send("Target.createTarget", { url: a.url, background: true, newWindow: true });
    const tabId = `room:${name}:${targetId}`;
    await roomLeaseChange(tabId, () => { claim(tabId); return roomLeaseNew(tabId); });
    if (name !== asked) await roomFitAs(conn, targetId, tabId, asked, name);
    return out(tabId);
    };
    return label ? withRoomLabel(name, label, run) : run();
  },
  async activate(a) {
    const t = await roomTarget(a.target, "activate_tab");
    await roomShow(t);
    return true;
  },
  async closeTab(a) {
    const t = await roomTarget(a.target, "close_tab");
    if ((await roomPages(t.conn)).length <= 1) return { ok: false, error: "last tab in the room; closing it would leave the room with no page" };
    await t.conn.send("Target.closeTarget", { targetId: t.targetId });
    await roomLeaseChange(t.tabId, () => { roomClaimSet(t.tabId, null); return null; });
    t.conn.sessions.delete(t.targetId);
    t.conn.bySession.delete(t.S.id);
    return { ok: true, closed: t.tabId };
  },
  async clickPage(a) {
    const t = await roomTarget(a.target, "click");
    const v = await roomExec(t, a.click);
    let r = null;
    try { r = JSON.parse(String(v)); } catch {}
    if (!r || !r.blank) return v;
    return JSON.stringify(await roomClickBlank(t, r.blank.href, r.tok, async () => JSON.parse(String(await roomExec(t, a.go)))));
  },
  async click(a) {
    const t = await roomTarget(a.target, "click");
    let r = await roomStep(t, a.click);
    if (r && r.blank) r = await roomClickBlank(t, r.blank.href, r.tok, () => roomStep(t, a.go));
    if (!r || r.ok !== true) return r;
    const tok = r.rbTok;
    delete r.rbTok;
    return Object.assign(r, await roomReadback(t, a, tok));
  },
  async trustedClick(a) {
    const t = await roomTarget(a.target, "click");
    await roomShow(t);
    let tok = null, before = null, href = null;
    const arm = async (A) => {
      if (A && A.blank) { before = new Set((await roomPages(t.conn)).map((p) => p.targetId)); href = A.blank.href; }
      const r = a.arm ? await roomStep(t, a.arm) : null;
      if (r && r.tok) tok = r.tok;
      return r;
    };
    let out;
    if (a.x != null) {
      const f = await roomRead(t, a.frames);
      if (!f || !f.rects) return { ok: false, error: "could not check the page for embedded frames at that point, so nothing was clicked" + (roomThrew(f) ? ` (${roomFault(f)})` : "") };
      if (f.rects.some((r) => a.x >= r[0] && a.x < r[2] && a.y >= r[1] && a.y < r[3])) {
        return { ok: false, error: `point ${Math.round(a.x)},${Math.round(a.y)} is on an embedded frame; reach frame controls with eval_js in the frame's own tab, or click the element by ref` };
      }
      const bad = await arm();
      if (roomThrew(bad)) return roomArmFault("click", bad);
      if (bad && bad.ok === false) return bad;
      const down = await roomMouseClick(t, a.x, a.y);
      const check = roomLanded(await roomAfterStep("click", () => roomClickCheck(t, a)), down);
      out = { ok: true, point: { x: a.x, y: a.y }, delivery: "cdp" };
      if (roomThrew(check)) return Object.assign(out, { ok: false, error: roomCheckFault("click", check) });
      if (check.hit === undefined) out.note = "the page changed after the click (it may have navigated), so whether it landed is unknown";
      else if (check.hit !== true) return Object.assign(out, { ok: false, hit: false, error: `no click reached the page at ${a.x},${a.y}` });
      else Object.assign(out, { hit: true }, check.el ? { el: check.el } : {});
    } else {
      const c = await roomAimedClick(t, a, "click", arm);
      if (c.stop) return c.stop;
      out = c.out;
      if (before && out.ok) await roomOpened(t, out, before, href);
      delete out.cancelled;
    }
    return a.arm ? Object.assign(out, await roomReadback(t, a, tok)) : out;
  },
  async trustedFill(a) {
    const t = await roomTarget(a.target, "fill");
    await roomShow(t);
    const p = await roomProbe(t, a.probe);
    if (!p || !p.ok) return p;
    const pt = { x: Math.round(p.cx), y: Math.round(p.cy) };
    await roomMouseClick(t, pt.x, pt.y);
    await t.conn.send("Input.insertText", { text: a.chunks.join("") }, t.S.id);
    const out = Object.assign({ el: p.el, aim: "cdp", delivery: "cdp" }, await roomAfterStep("fill", async () => noRec(await roomRead(t, a.check))));
    if (!roomThrew(out) && out.ok !== false && (p.tok != null || out.pending) && !(out.pending && out.tok === p.tok)) {
      return { ok: false, kind: "typeahead", el: p.el, hit: out.hit, delivery: "cdp", error: "another perch call on this tab took over this fill's suggestions; not verified" };
    }
    return out;
  },
  async trustedPress(a) {
    const t = await roomTarget(a.target, "press");
    await roomShow(t);
    const arm = await roomStep(t, a.arm);
    if (roomThrew(arm)) return roomArmFault("press", arm);
    if (!arm || arm.ok === false || arm.__perch_ref_miss) return arm;
    await roomKey(t, a.key);
    const check = await roomAfterStep("press", async () => {
      const r = await roomPoll(t, a.check, 1000, 25);
      return noRec(r ? r.value : await roomRead(t, a.final));
    });
    if (roomThrew(check)) return { ok: false, el: arm.el, key: a.key, delivery: "cdp", error: roomCheckFault("press", check) };
    const out = Object.assign({ ok: check.hit === true, el: arm.el, key: a.key }, check, { delivery: "cdp" });
    if (check.hit === null) out.error = "no key reached the page";
    return out;
  },
  async select(a) {
    const t = await roomTarget(a.target, a.tool || "select");
    const r = a.start ? await roomStep(t, a.start) : { pending: true };
    if (!r || !r.pending) return r;
    const tok = r.tok != null ? r.tok : a.tok;
    let lost = false, last = null;
    const own = (v) => { if (tok != null && v && typeof v === "object" && (v.lost || (v.tok != null && v.tok !== tok))) lost = true; return !lost; };
    const until = (js, ms, step) => roomPoll(t, js, ms, roomPace, step, (v) => { if (!own(v)) return true; if (v && v.pending) last = v; return v != null && v !== false && !v.pending; });
    const once = (v) => { own(v); return v; };
    return roomAfterStep(a.tool || "select", async () => {
      const X = a.trusted, used = [];
      const done = (o) => {
        if (lost) o = a.tool === "fill" ? { ok: false, kind: "typeahead", error: "another perch call on this tab took over this fill's suggestions; not verified" } : { ok: false, error: "another perch call on this tab took over this select; not verified" };
        if (used.length && o) o.trusted = used;
        if (o && typeof o === "object") delete o.tok;
        return o;
      };
      const selectClick = async (part) => {
        await roomShow(t);
        const c = await roomAimedClick(t, { probe: part, check: X.check, tok }, "select");
        if (c.stop) return c.stop.lost ? (lost = true) : c.stop.gone ? null : c.stop;
        if (!c.out.ok) return { ok: false, hit: c.out.hit, el: c.out.el, error: `the trusted click on ${c.out.el} did not land on it (hit: ${c.out.hit}); nothing was picked` };
        used.push(part === X.option ? "option" : "control");
        return null;
      };
      let typed = false;
      if (X && !(await until(X.open, 400))) {
        if (lost) return done(null);
        const c = await selectClick(X.control);
        if (c) return done(c);
        if (!(await until(X.open, 400))) {
          if (lost) return done(null);
          const r2 = once(await roomStep(t, X.type));
          if (lost) return done(null);
          if (r2 && r2.ok) { used.push("typed"); typed = true; }
          else if (!r2 || !r2.none) return done(r2);
        }
      }
      if (lost) return done(null);
      let picked = await until(a.pick, a.short || a.wait || 2500, true);
      if (!picked && !lost && a.short) {
        let p = once(await roomRead(t, a.probe)), spent = a.short;
        if (p === "declared" && a.step) {
          picked = await until(a.pick, a.step, true);
          spent += a.step;
          if (!picked && !lost) p = once(await roomRead(t, a.probe));
        }
        if (!picked && !lost && p === true) picked = await until(a.pick, a.wait - spent, true);
      }
      if (!picked && !lost && last && last.busy) picked = await until(a.pick, 2000, true);
      if (lost) return done(null);
      if (picked && picked.value.settled) picked = null;
      if (!picked && !a.missFinal) return done(once(await roomRead(t, a.miss)));
      if (!picked) {
        const m = await until(a.miss, a.settle);
        if (lost) return done(null);
        return done(m ? m.value : once(await roomRead(t, a.missFinal)));
      }
      if (picked.value.ok === false || picked.value.__perch_error != null) return done(picked.value);
      const pressed = picked.value.picked;
      if (X && !typed && !(await until(X.keep, 500))) {
        if (lost) return done(null);
        const c = await selectClick(X.option);
        if (c) return done(c);
      }
      if (lost) return done(null);
      const read = await until(a.read, 500);
      const out = read ? read.value : once(await roomRead(t, a.readFinal));
      if (out && out.ok === false && typeof pressed === "string" && /^the page changed/.test(out.error)) out.pressed = pressed;
      return done(out);
    });
  },
  // The page rows only: a room's embedded frames aren't walked (no Accessibility
  // tree of the VM's windows reaches the host), so frame rows say so.
  async snapshotFrames(a) {
    const t = await roomTarget(a.target, "accessibility_snapshot");
    return { page: await roomExec(t, a.js), tabId: t.tabId, error: "frames_unreadable: a room's embedded frames aren't walked; the page rows are unaffected" };
  },
  async frameClick() {
    throw new Error("tab_not_scriptable: frame refs (fN) don't reach into a room; click the element by its page ref");
  },
  async shot(a) {
    const t = await roomTarget(a.target, "screenshot");
    await roomShow(t);
    const format = a.format === "jpeg" ? "jpeg" : "png";
    let clip = null, c = null;
    if (a.clip) {
      c = await roomRead(t, a.clip);
      if (!c || c.ok !== true) {
        if (c && c.unpainted) return { ok: false, error: "screenshot: the window isn't painting (covered or hidden); show the window or scroll the element into view and call again; nothing was captured" };
        if (!roomThrew(c)) return c;
        return roomFault(c) === "PerchStaleRef" ? c : { ok: false, error: `screenshot: the page script failed on this page (${roomFault(c)}); nothing was captured` };
      }
      if (c.moved) await roomPoll(t, a.painted, 500, 25, false, (v) => !v || v.painted || v.gone || v.token !== c.token);
      clip = { x: c.x, y: c.y, width: c.w, height: c.h, scale: a.maxWidth > 0 && Math.max(c.w, c.h) > a.maxWidth ? a.maxWidth / Math.max(c.w, c.h) : 1 };
    }
    // Mid-navigation Chrome may never answer a capture, or say the page isn't
    // attached; so a capture waits roomShotWait.ms, and is sent once more after that.
    const send = (extra) => t.conn.send("Page.captureScreenshot", { format, ...(format === "jpeg" && { quality: 80 }), ...extra }, t.S.id, roomShotWait.ms);
    const cap = async (extra) => {
      try { return await send(extra); } catch (e) {
        if (!e.noReply && !/Not attached to an active page/.test(e.message)) throw e;
        await new Promise((r) => setTimeout(r, Math.min(300, roomShotWait.ms)));
        try { return await send(extra); } catch (e2) {
          if (!e2.noReply && !/Not attached to an active page/.test(e2.message)) throw e2;
          throw new Error(`timeout: screenshot: the page sent no frame within ${Math.round(roomShotWait.ms / 100) / 10}s, twice; it may be loading; wait {for:"load"}, then call again; nothing was captured`);
        }
      }
    };
    let data;
    try {
      ({ data } = await cap(clip ? { clip } : {}));
      let dims = imageDims(Buffer.from(data, "base64"));
      if (!clip && dims && a.maxWidth > 0 && Math.max(dims.w, dims.h) > a.maxWidth) {
        const vp = await roomRead(t, "JSON.stringify({w:innerWidth,h:innerHeight})");
        ({ data } = await cap({ clip: { x: 0, y: 0, width: vp.w, height: vp.h, scale: (a.maxWidth / Math.max(dims.w, dims.h)) * (dims.w / vp.w) } }));
        dims = imageDims(Buffer.from(data, "base64"));
      }
      const out = { data, image: dims, geom: { x: 0, y: 0, w: dims ? dims.w : 0, h: dims ? dims.h : 0 }, windowNumber: -1 };
      try { out.appearance = (await roomRead(t, "JSON.stringify(matchMedia('(prefers-color-scheme: dark)').matches)")) === true ? "dark" : "light"; } catch {}
      if (clip) Object.assign(out, { clip: { x: c.x, y: c.y, w: c.w, h: c.h }, aim: "cdp" });
      return out;
    } finally {
      if (a.restore) await roomRead(t, a.restore).catch(() => {});
    }
  },
  async chooser(a) {
    if (a.probe) return { open: false };
    throw new Error("tab_not_scriptable: a room has no file chooser perch can answer; file_upload sets the file through the page");
  },
  async dialogs(a) {
    const t = await roomTarget(a.target, "press");
    return t.S.dialog ? [t.S.dialog] : [];
  },
  async answerDialog(a) {
    const t = await roomTarget(a.target, "press");
    const d = t.S.dialog;
    if (!d) return { ok: false, error: "no dialog is open on the target tab" };
    if (a.text != null && d.kind !== "prompt") return { ok: false, error: `the open dialog is ${d.kind === "alert" ? "an alert" : "a " + d.kind}, not a prompt; answer it without text` };
    await t.conn.send("Page.handleJavaScriptDialog", { accept: a.key === "Enter", ...(a.text != null && { promptText: a.text }) }, t.S.id);
    t.S.dialog = null;
    const r = { ok: true, dialog: d.kind, message: d.message, answer: a.key === "Enter" ? "accept" : "dismiss" };
    if (a.text != null) r.text = a.text;
    return r;
  },
};

async function roomRt(fn, args) {
  const f = Object.hasOwn(ROOM_FNS, fn) ? ROOM_FNS[fn] : null;
  if (!f) throw new Error(`tab_not_scriptable: ${fn} isn't available on a room tab`);
  try { return await f(args); }
  catch (e) {
    const a = args || {}, h = ROOM_HANDLE.exec(String((a.target && a.target.tabId) || a.tabId || "")), m = ROOM_APP.exec(String(a.app || (a.target && a.target.app) || ""));
    throw await roomWentQuiet(e, (h && h[1]) || (m && m[1]));
  }
}

// ---- tools ----

export function shapeTabs(rows, { urlContains, titleContains, limit = 20 } = {}) {
  const has = (v, q) => v.toLowerCase().includes(String(q).toLowerCase());
  if (urlContains) rows = rows.filter((t) => has(t.url, urlContains));
  if (titleContains) rows = rows.filter((t) => has(t.title, titleContains));
  return { tabs: rows.slice(0, Math.max(0, limit)), total: rows.length };
}

// A browser list_tabs couldn't read, coded as for any call except that it is
// never stale_tab: a listing names no tab to go stale, and "re-run list_tabs"
// would only repeat the call. A failed or misunderstood event (-10000, -1708) is
// a browser too busy to answer, so a transient timeout.
function listFailure(f) {
  const msg = codeOsaError(f.error);
  if (!/^stale_tab: /.test(msg)) return msg;
  const num = / \((-\d+)\)$/.exec(f.error);
  return `timeout: ${f.app} did not answer the tab listing (busy, starting up or showing a dialog); wait a moment and try again, or pass app to list another browser` + (num ? ` (AppleScript ${num[1]})` : "");
}

async function listTabs(args = {}) {
  const { urlContains = null, titleContains = null, limit = 20 } = args;
  const room = ROOM_APP.exec(String(args.app));
  if (room) {
    const r = await roomListTabs(room[1]);
    if (r.failed.length && !r.rows.length) throw new Error(r.failed[0].replace(/^room:[^ ]+ not listed: /, ""));
    const out = shapeTabs(r.rows, args);
    if (r.failed.length) out.warning = r.failed.join("; ");
    return out;
  }
  // Rooms that are up list after the browsers when no app is named; one that is down is left out quietly.
  const [r, roomed] = await Promise.all([
    rt("listTabs", { app: args.app || null, urlContains, titleContains, limit }),
    args.app ? null : roomListTabs(null, true).catch(() => null),
  ]);
  if (roomed && roomed.rows.length) r.rows = r.rows.concat(roomed.rows);
  const quietRooms = roomed && roomed.failed.length ? roomed.failed.join("; ") : null;
  // A browser that couldn't be read fails the call when nothing else listed, so
  // "no tabs" always means none.
  if (r.failed && !r.rows.length && !r.more) throw new Error(listFailure(r.failed[0]));
  const out = shapeTabs(r.rows, args);
  out.total += r.more;
  const claims = out.tabs.length ? tabClaimsLive() : null;
  if (claims && claims.size) for (const t of out.tabs) {
    const c = claims.get(tabBase(t.tabId));
    if (c) { t.holder = `pid ${c.pid}`; if (roomOwn(c)) t.mine = true; }
  }
  if (r.failed) out.warning = r.failed.map((f) => `${f.app} not listed: ${listFailure(f)}`).join("; ");
  if (quietRooms) out.warning = out.warning ? `${out.warning}; ${quietRooms}` : quietRooms;
  return out;
}

// An await past the default timeout holds its lane until the promise settles, so
// concurrent ones (figma-cdp's parallel workers on one tab) each take a long lane
// of their own: "long", then "long2".. up to LONG_LANES, each spawned on first use.
// With all of them busy an await queues on "long".
const LONG_LANES = 4, longBusy = new Set();
function takeLongLane() {
  for (let i = 1; i <= LONG_LANES; i++) {
    const lane = i === 1 ? "long" : "long" + i;
    if (longBusy.has(lane)) continue;
    if (!DAEMONS[lane]) {
      if (!(DAEMONS.long instanceof OsaDaemon)) continue;
      DAEMONS[lane] = new OsaDaemon({ prelude: DAEMON_PRELUDE });
    }
    longBusy.add(lane);
    return lane;
  }
  return "long";
}

async function evalJs(script, target, { awaitPromise = false, timeout = JXA_DEFAULT_TIMEOUT, tool = "eval_js", reread, world, shape = false } = {}) {
  if (world != null && world !== "main") throw new Error(`eval_js: unknown world '${world}' (expected main)`);
  // Safari runs Apple Events JS in the page's own world already, so world:"main"
  // on a Safari tab is a plain eval: one execute, and no injected <script> for a
  // Content-Security-Policy to block. An untargeted call can't tell its browser
  // here and keeps the main-world protocol.
  const pageWorld = typeof target?.tabId === "string" ? target.tabId.startsWith("safari:") : /^safari$/i.test(target?.app || "");
  const main = world === "main" && !pageWorld;
  if ((main || awaitPromise) && isRoomTab(target && target.tabId)) return roomEval(script, target, { main, awaitPromise, timeout, shape });
  if (!main && !awaitPromise) return parsePage(await rt("evalJs", { target, js: buildEvalWrapper(script, shape), tool, ...(reread ? { reread } : {}) }, { raw: true }));
  const key = `__perch_${main ? "mw" : "async"}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  return kicked({ main, key, timeout, target, kick: buildKick(script, key, { world: main ? "main" : undefined, awaitPromise, shape }) });
}

// The longest one call may take, for a client that cuts calls short
// (PERCH_CALL_MAX_MS): an await past it answers a job that wait {job} picks up,
// each call within it. A 2s margin covers the call's own Apple Events.
const callBudget = () => { const n = Number(process.env.PERCH_CALL_MAX_MS); return n > 0 ? Math.max(1000, n - 2000) : null; };
const JOB_RE = /^(i|m):(__perch_(?:async|mw)_[a-z0-9]+):(\d+):(\d+)$/;

// Runs (or with no `kick`, resumes) a kicked eval_js until its result, or until
// the call budget is spent: then {ok:true, pending:true, job}. The page side keeps
// the clock: `deadline` is when the job's own timeout ends, there.
async function kicked({ main, key, deadline, timeout, target, kick }) {
  // The page decides whether the budget cuts this call short; Node only bounds it.
  const budget = callBudget(), most = budget != null ? Math.min(budget, timeout) : timeout;
  const lane = most > JXA_DEFAULT_TIMEOUT ? takeLongLane() : "slow";
  const w = main ? "main" : undefined;
  let raw;
  try {
    raw = await rt("evalKicked", { target, world: w, kick, resume: !kick, read: buildRead(key, w), drop: main ? buildDrop(key) : undefined, timeout, total: timeout, deadline, budget: budget != null ? budget : undefined },
      { raw: true, lane, timeout: Math.max(most, JXA_DEFAULT_TIMEOUT) + (main ? MW_READ_MS : 0) + JXA_OVERHEAD });
  } finally { longBusy.delete(lane); }
  if (raw[0] === "p") return { ok: true, pending: true, job: `${main ? "m" : "i"}:${key}:${raw.slice(1)}:${timeout}`, note: "still running; wait {job, target} picks it up" };
  if (raw[0] === "m") return mainResult(raw.slice(1));
  const r = parsePage(raw.slice(1));
  return !main && r && Object.hasOwn(r, "value") ? r.value : r;
}

async function wait(args = {}) {
  if (args.user !== undefined) return waitUser(args);
  const { selector, readyState = "complete", expression, timeout = 10000, target, quiet, job } = args;
  if (job != null) {
    const m = JOB_RE.exec(String(job));
    if (!m) throw new Error("bad_args: wait `job` takes the job an eval_js answered with pending:true");
    return kicked({ main: m[1] === "m", key: m[2], deadline: Number(m[3]), timeout: Number(m[4]), target });
  }
  // Under 100 is most likely seconds given by mistake. Shorter waits than a
  // second are real (a brief check), so the floor is lower than eval_js's.
  if (typeof timeout !== "number" || !(timeout >= WAIT_MIN_MS)) throw new Error(`bad_args: wait timeout is in milliseconds (at least ${WAIT_MIN_MS}); got ${typeof timeout === "number" ? String(timeout) : JSON.stringify(timeout)}`);
  if (quiet != null) return waitQuiet(args, timeout);
  const js = expression ? waitExpr(expression) : buildEvalWrapper(pageScript("wait_check", { selector, readyState }));
  const r = await rt("wait", { target, js, timeout, selector: expression ? undefined : selector, expr: !!expression }, { lane: "slow", timeout: Math.max(timeout, JXA_DEFAULT_TIMEOUT) + JXA_OVERHEAD });
  return expression ? { ok: true, waited: r.waited, value: r.value.v } : { ok: true, waited: r.waited };
}

// Each poll answers {y, v} once the expression is truthy, {n} with a falsy value,
// or {x} naming what it threw (serializing included), so the runtime tells "not
// yet" from "broken" and a timeout can say which. The script is parsed here
// first, as the page parses it, so a syntax error costs no Apple Event.
const WAIT_SHOWN = 200, WAIT_MIN_MS = 100;
function waitExpr(expression) {
  const js = `(function(){var __r;try{__r=(${expression});return JSON.stringify(__r?{y:1,v:__r}:{n:__r===undefined?null:__r})}catch(e){return JSON.stringify({x:String(e&&e.name?e.name+": "+e.message:e).slice(0,${WAIT_SHOWN})})}})()`;
  try { new Function(js); } catch (e) { throw new Error(`bad_args: wait \`expression\` does not parse: ${e.name}: ${e.message}`); }
  return js;
}

async function waitQuiet({ quiet, selector, expression, target }, timeout) {
  if (typeof quiet !== "number" || !(quiet > 0)) throw new Error("wait: `quiet` must be a positive number of ms");
  if (!(quiet < timeout)) throw new Error("wait: `quiet` must be shorter than `timeout`");
  if (selector != null || expression != null) throw new Error("wait: `quiet` takes no selector or expression");
  const A = { life: timeout };
  const arm = buildEvalWrapper(pageScript("wait_quiet_arm", A)), js = buildEvalWrapper(pageScript("wait_quiet", A));
  const r = await rt("wait", { target, arm, js, timeout, quiet }, { lane: "slow", timeout: Math.max(timeout, JXA_DEFAULT_TIMEOUT) + JXA_OVERHEAD });
  return { ok: true, waited: r.waited, quietFor: r.quietFor };
}

// wait {user}: notifies the user once, then reads the page until it shows the step done:
// a loaded document with no sign-in UI (a visible password or one-time-code field, a
// sign-in or challenge frame, a login path) that moved on from the start (sign-in UI
// then, or another URL now). The start and the notice are kept here by handle, so a
// call after a timeout resumes, even on the document a sign-in loaded in between. The
// page only reports; its script is the same bytes every call. Reads back off to 1s.
export const userWaits = new Map();
// The clock behind it, a seam for tests.
export const userClock = { now: () => Date.now(), sleep: (ms) => sleep(ms) };
const USER_WAIT_MS = 300000, USER_RESUME_MS = 15 * 60000;
// Built on first use: HANDOFF_HOST and ROOM_LOGIN_PATH are defined further down.
let userJs = null;
function userReport() {
  if (userJs) return userJs;
  return (userJs = buildEvalWrapper(`var H=new RegExp(${JSON.stringify(HANDOFF_HOST.source)}),L=new RegExp(${JSON.stringify(ROOM_LOGIN_PATH.source)},"i");function f(){if(L.test(location.pathname))return true;var q=document.querySelectorAll('input[type=password],input[autocomplete~="one-time-code"],iframe[src]');for(var i=0;i<q.length;i++){var e=q[i];if(e.tagName==="IFRAME"){var u=null;try{u=new URL(e.src,location.href)}catch(x){}if(!u||!(H.test(u.hostname.toLowerCase())||/^(www\\.)?google\\.com$/.test(u.hostname)&&/^\\/recaptcha(\\/|$)/.test(u.pathname)))continue}var r=e.getBoundingClientRect(),st=getComputedStyle(e);if(r.width>0&&r.height>0&&st.visibility!=="hidden")return true}return false}return{signin:f(),url:location.href,host:location.host,title:document.title,ready:document.readyState};`));
}
async function waitUser(args) {
  const { user, target } = args;
  const bad = (why) => new Error(`bad_args: wait \`user\` ${why}`);
  if (typeof user !== "string" || !user.trim()) throw bad("takes what the user must do, as a non-empty string");
  if (args.selector != null || args.expression != null || args.quiet != null || args.job != null) throw bad("takes no selector, expression, quiet or job");
  const tab = target && target.tabId;
  if (typeof tab !== "string" || !tab) throw bad("needs target.tabId, the tab the user acts in");
  if (isRoomTab(tab)) throw bad("is for browser tabs; a room tab's sign-in is the rooms CLI's (rooms signin)");
  let timeout = args.timeout == null ? USER_WAIT_MS : args.timeout;
  if (typeof timeout !== "number" || !(timeout >= WAIT_MIN_MS)) throw bad(`timeout is in milliseconds (at least ${WAIT_MIN_MS})`);
  const budget = callBudget();
  if (budget != null) timeout = Math.min(timeout, Math.max(WAIT_MIN_MS, budget - 1000));
  const start = userClock.now(), signal = callNotes.getStore()?.signal;
  // A Safari handle follows the URL, so a sign-in that moves the tab stales it.
  const lost = (e) => !/^stale_tab: /.test(e && e.message) ? null
    : tab.startsWith("safari:") ? { ok: false, outcome: "moved", note: "the tab's handle went stale, as Safari's do when the URL changes; list_tabs to find it" }
    : { ok: false, outcome: "closed", note: "the tab closed" };
  const read = async () => {
    const r = parsePage(await rt("evalJs", { target, js: userReport(), tool: "wait" }, { raw: true }));
    if (!r || r.__perch_error != null || typeof r.url !== "string") throw new Error("wait: the page script failed on this page; nothing verified");
    return r;
  };
  for (const [k, b] of userWaits) if (userClock.now() - b.at > USER_RESUME_MS) userWaits.delete(k);
  let r;
  try { r = await read(); } catch (e) { const g = lost(e); if (g) { userWaits.delete(tab); return g; } throw e; }
  let base = userWaits.get(tab);
  if (!base) {
    userWaits.set(tab, base = { url: r.url, signin: r.signin, at: userClock.now() });
    try { await deps.notify({ message: user, title: "perch needs you", subtitle: r.host || undefined }); } catch {}
  } else base.at = userClock.now();
  for (let n = 0; ; n++) {
    if (r.ready === "complete" && !r.signin && (base.signin || r.url !== base.url)) {
      userWaits.delete(tab);
      return { ok: true, outcome: "continued", waited: userClock.now() - start, url: r.url, title: r.title };
    }
    const left = timeout - (userClock.now() - start);
    if (left <= 0) return { ok: false, outcome: "timeout", waited: timeout, note: "not done yet; wait {user} again keeps waiting, with no second notice" };
    await userClock.sleep(Math.min(left, n < 6 ? 500 : 1000));
    if (signal && signal.aborted) throw cancelled();
    try { r = await read(); } catch (e) { const g = lost(e); if (g) { userWaits.delete(tab); return g; } throw e; }
  }
}

const NAV_TIMEOUT = 15000;

// The error names only the scheme: a data: url can be megabytes. A bare host
// gets a hint, never a guess at what was meant: http for a local host, which
// rarely serves https.
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])$|\.(localhost|test)$/i;
const NOT_HOST = /^(javascript|data|vbscript|mailto|tel|blob|ws|wss|chrome|edge|about|view-source|file|https?)$/i;
function checkUrl(tool, url) {
  const bad = (got) => new Error(`bad_url: ${tool} takes an absolute http(s) or file URL, or about:blank; got ${got}`);
  if (typeof url !== "string") throw bad(`a ${typeof url}`);
  const s = url.trim();
  if (/^about:blank$/i.test(s)) return s;
  if (/^https?:\/\//i.test(s)) {
    try { const u = new URL(s); if (/^https?:$/.test(u.protocol) && u.hostname) return s; } catch {}
  }
  if (/^file:\/\//i.test(s)) return s;
  // host:port reads as a scheme, so a bare host is tried first; a known scheme
  // (javascript:1) or a dotless name that isn't a local host is not one.
  const host = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:\d+)?(?=[/?#]|$)/i.exec(s);
  if (host && !NOT_HOST.test(host[1]) && (host[1].includes(".") || host[1][0] === "[" || LOCAL_HOST.test(host[1]))) {
    let hint = "";
    try { const h = new URL("http://" + host[0]).host; hint = `; pass ${LOCAL_HOST.test(new URL("http://" + h).hostname) ? "http" : "https"}://${h}`; } catch {}
    throw bad("no scheme" + hint);
  }
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(s);
  if (scheme) throw bad(scheme[0].slice(0, -1).toLowerCase());
  throw bad("no scheme");
}

// Some handles follow the page's URL, so navigate returns the tab's current one.
async function navigate(url, target, raise) {
  url = checkUrl("navigate", url);
  const r = await rt("navigate", { target, url, raise: !!raise, timeout: NAV_TIMEOUT }, { lane: "slow", timeout: NAV_TIMEOUT + JXA_OVERHEAD });
  const same = (x, y) => { try { return new URL(x).href === new URL(y).href; } catch { return x === y; } };
  const tab = r && r.tabId ? { tabId: r.tabId } : {};
  if (r && r.loadFailed) return { ok: false, error: `load_failed: ${url} did not load; the browser showed its error page; it may retry on its own, so check the tab's url before navigating again`, ...tab };
  // A reload that settles on the url it started from is not a failure.
  if (r && r.stayed != null && !same(r.stayed, url)) {
    const blocked = /^file:/i.test(url) && /^file:/i.test(r.stayed) ? "; if the browser keeps pages from loading file: URLs, raise:true loads it from outside the page" : "";
    return { ok: false, error: `load_failed: the tab stayed on ${r.stayed}, as a download, a 204 or a load the page dropped leaves it${blocked}`, ...tab };
  }
  if (r && r.notCommitted != null) {
    return { ok: false, error: `timeout: ${url} had not committed after ${r.after ?? NAV_TIMEOUT}ms; the tab shows ${r.notCommitted}; it may still load, check before retrying`, ...tab };
  }
  // waited:false: the timeout ran out after the new document committed but before
  // it finished loading, with no check ever answered, or on a tab that can't be
  // checked (the browser's own pages).
  const committed = r && r.href != null ? r.href : url;
  if (r && r.handoff && isRoomTab(target?.tabId)) {
    const room = ROOM_HANDLE.exec(target.tabId)[1];
    const kind = r.handoff === "challenge_frame" ? "challenge" : "signed_out";
    const command = `rooms signin ${room} ${committed}`;
    try { await rooms.notify({ title: `Room ${room} needs you`, message: `Open ${command} to complete ${kind === "challenge" ? "the challenge" : "sign-in"}.` }); } catch {}
    return { ok: false, error: `${kind}: ${committed} needs the user; run ${command}`, url: committed,
      handoff: { status: "pending", room, reason: r.handoff, command }, ...tab };
  }
  const out = { ok: true, url: committed };
  if (!same(committed, url)) out.requested = url;
  out.waited = !!(r && r.waited);
  Object.assign(out, tab);
  if (r && r.warning) out.warning = r.warning;
  return out;
}

// ---- loft ----
// loft (github.com/sryo/loft) adds a display the user never sees; a window there
// stays visible, painting and uncovered. Its holder process records the display
// in $LOFT_HOME/holder.json (or lofts/<id>.json) while it lives; perch reads that,
// checks the pid here and the display itself in the runtime. perch makes and
// closes only its own windows there: `wins` (app -> window ids) is what it made
// in this server's life. The one loft it runs `loft` for is its own: new_tab
// {loft:"WxH"} makes one that size for that window alone (`owned`: its ids) with
// this process as its owner, so the loft can't outlive perch, and removes it when
// the window perch put there (`winLoft`: app NUL window id -> loft id) closes.
export const loft = { wins: new Map(), rects: [], displays: [], ever: false, owned: new Set(), winLoft: new Map(), tabWin: new Map(), parked: new Map(), winInfo: new Map(), gens: new Map() };
// The desk (see the runtime's parkWin): parked windows (app NUL id -> {app, id, raw,
// want, displayId}) stay in `wins`, so untargeted calls skip them and the idle close
// and perch exiting still close them; `winInfo` is each window's loft request (`want`:
// its WxH or loft id) and display; `gens` each parked tab's generation (handle's ~n).
// At most DESK_CAP wait; the oldest closes past it.
const DESK_CAP = 2;
// An agent can't run `loft up`; a size is the call it can make.
const LOFT_DOWN = "no_browser: the loft is down; ask for a size and perch makes one: new_tab {url, loft:\"1280x800\"}";
// loft's ids are rooms' names: a letter first, so a WxH size is never one.
const LOFT_ID = /^[a-z][a-z0-9-]{0,30}$/, LOFT_SIZE = /^\d{3,4}x\d{3,4}$/;
// new_tab's loft: true or "default" is the default loft (holder.json), "WxH" one
// perch makes that size, any other id one made with `loft up WxH --id <id>`
// (lofts/<id>.json); null when invalid.
export const loftId = (v) => (v === true || v === "default" ? "default" : typeof v === "string" && (LOFT_ID.test(v) || LOFT_SIZE.test(v)) ? v : null);
// The app's PATH may lack Homebrew's bin; LOFT_BIN overrides.
const LOFT_BINS = () => (process.env.LOFT_BIN ? [process.env.LOFT_BIN] : ["loft", "/opt/homebrew/bin/loft", "/usr/local/bin/loft"]);
// At macOS's display limit a loft:"WxH" call waits this long for another loft to go.
const LOFT_WAIT_S = 60;
async function loftRun(args, timeout = 15000) {
  let last;
  for (const bin of LOFT_BINS()) {
    try { return (await exec(bin, args, { timeout })).stdout; } catch (e) { last = e; if (e.code !== "ENOENT") throw e; }
  }
  throw last;
}
// The loft's label in `loft list`: the folder this server runs in, so a loft
// left up names the project that made it.
const loftLabel = () => basename(process.cwd()).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
// A loft for one window: every loft:"WxH" call makes its own, so two windows of
// one size never share a frame (perch tells a browser's windows apart by frame).
async function loftMake(size) {
  const label = loftLabel();
  const up = (wait) => loftRun(["up", size, "--new", ...(label ? ["--label", label] : []), "--wait", String(wait), "--json"], (wait + 15) * 1000);
  let out;
  // Parked desk windows hold displays: at macOS's limit they go first, rather than a wait.
  if (deskParked().length) {
    try { out = await up(0); } catch (e) {
      let j = null; try { j = JSON.parse(e.stdout); } catch {}
      if (j?.code !== "display_limit") out = null;
      else await deskEvict();
    }
  }
  if (out == null) try { out = await up(LOFT_WAIT_S); } catch (e) {
    if (e.code === "ENOENT") throw new Error(`no_browser: loft:"${size}" makes a loft, which needs loft installed (github.com/sryo/loft)`);
    let j = null; try { j = JSON.parse(e.stdout); } catch {}
    if (j?.code === "bad_size") throw new Error(`bad_args: ${j.error}`);
    if (j?.code === "display_limit") {
      const free = / \(loft down ([a-z][a-z0-9-]*)\)/.exec(j.error)?.[1];
      throw new Error(`no_browser: ${j.error.replace(/ Take down .*$/, "")} close_tab a loft tab you're done with and retry, ${free ? `ask the user to free one (loft down ${free}), ` : ""}or use a room`);
    }
    throw new Error(`no_browser: loft up ${size} failed: ${j?.error ?? e.message}`);
  }
  const id = JSON.parse(out).id;
  loft.owned.add(id);
  return id;
}
// Removes a loft perch made once no window perch put there is left.
// Its own by `owned` or by the loft's record (owner: this process), so one
// `owned` lost still goes.
async function loftRelease(id) {
  const mine = loft.owned.has(id) || loftHolder(id)?.owner === process.pid;
  if (!mine || [...loft.winLoft.values()].includes(id)) return;
  if (await loftDown(id)) loft.owned.delete(id);
}
// Takes loft `id` down unless a browser window still sits on its display, or perch
// can't tell: macOS would move that window onto the user's screen. Answers whether it went.
// A refused one waits on the desk (`downs`) for the reaper to retry.
async function loftDown(id, displayId = loftHolder(id)?.displayId, retry = true) {
  if (displayId != null) {
    let n;
    try { n = await rt("loftOccupied", { displayId }); } catch { n = 1; }
    if (n) {
      const started = loftHolder(id)?.started ?? null;
      if (retry) {
        await deskChange((d) => { d.downs = (d.downs || []).filter((x) => x.lid !== id).concat([{ lid: id, displayId, started }]); });
        deskReaperEnsure();
      }
      return false;
    }
  }
  try { await loftRun(["down", id]); } catch {}
  return true;
}
// Retries the downs loftDown was refused: each goes once its display holds no window,
// and is dropped once its id is no longer that loft (loft reuses ids).
async function deskDowns() {
  let downs = [];
  await deskChange((d) => { downs = d.downs || []; });
  const done = [];
  for (const x of downs) {
    const h = loftHolder(x.lid);
    if (!h || h.displayId !== x.displayId || (h.started ?? null) !== x.started || (await loftDown(x.lid, x.displayId, false))) done.push(x.lid);
  }
  if (done.length) await deskChange((d) => { d.downs = (d.downs || []).filter((x) => !done.includes(x.lid)); if (!d.downs.length) delete d.downs; });
}
// Every loft's display, from loft's records as well as perch's own.
function loftDisplayIds() {
  const ids = new Set(loft.displays), h = loftHolder();
  if (h) ids.add(h.displayId);
  try { for (const f of readdirSync(join(loftHome(), "lofts"))) { const r = f.endsWith(".json") && loftHolder(f.slice(0, -5)); if (r) ids.add(r.displayId); } } catch {}
  return [...ids];
}
const LOFT_HINT = "or new_tab {url, loft:true}";

// A loft window, and a loft perch made for it, is the agent's that opened it, like a
// room: it says close_tab when done, and one its tabs got no call for loftIdle.ms
// (ten minutes; PERCH_LOFT_IDLE_MS, 0: never) is closed, and its loft taken down.
// Counted per window, not per server: subagents share one perch, so one agent's
// calls would otherwise keep every other agent's loft up. `used` is the last call
// per window key; `closed` keeps the handles of tabs that went with them, so a
// later call says why they are gone.
export const LOFT_IDLE_MS = 600000;
export const loftIdle = { ms: LOFT_IDLE_MS, timer: null, busy: 0, closed: new Set(), used: new Map() };
const LOFT_IDLE_GONE = "stale_tab: perch closed this tab's loft window after it went unused; reopen it with new_tab {url, loft}";
const loftIdleNote = (id) => `${id ? id + " is this tab's alone: " : ""}close_tab when you're done${id ? " and it goes" : ""}; unused for ${loftIdle.ms < 120000 ? Math.round(loftIdle.ms / 1000) + " seconds" : Math.round(loftIdle.ms / 60000) + " minutes"}, perch closes it`;
const loftKeys = () => [...loft.wins].flatMap(([app, ids]) => [...ids].map((id) => `${app}\0${id}`));
function loftIdleArm(delta, tab) {
  loftIdle.busy += delta;
  const key = tab != null && loft.tabWin.get(tab);
  if (key) loftIdle.used.set(key, Date.now());
  clearTimeout(loftIdle.timer);
  loftIdle.timer = null;
  if (loftIdle.busy > 0 || !loft.wins.size || !(loftIdle.ms > 0)) return;
  const now = Date.now(), next = Math.min(...loftKeys().map((k) => (loftIdle.used.get(k) ?? now) + loftIdle.ms));
  loftIdle.timer = setTimeout(() => {
    loftIdle.timer = null;
    const at = Date.now(), stale = loftKeys().filter((k) => at - (loftIdle.used.get(k) ?? at) >= loftIdle.ms);
    loftIdleClose(stale).catch(() => {}).finally(() => loftIdleArm(0));
  }, Math.max(0, next - now));
  loftIdle.timer.unref?.();
}
// Closes the loft windows named by key (app NUL id; every one when not given) and
// downs the lofts perch made for them.
// Unused loft windows park (desk); parked ones unused that long, and every one when
// perch exits (force: their lofts go down with it), close.
export async function loftIdleClose(keys, force = false) {
  if ((loftIdle.busy > 0 && !force) || !loft.wins.size) return;
  if (force || !keys) return loftCloseKeys(keys);
  await loftCloseKeys(keys.filter((k) => loft.parked.has(k)));
  const live = keys.filter((k) => !loft.parked.has(k) && KIND_OF_APP(k.split("\0")[0]) === "chrome");
  const rest = keys.filter((k) => !loft.parked.has(k) && !live.includes(k));
  if (rest.length) await loftCloseKeys(rest);
  if (!live.length) return;
  const res = await rt("parkLoftWins", { wins: live.map((k) => { const [app, id] = k.split("\0"); return { app, id }; }), rects: loft.rects, displays: loft.displays, lofts: loftDisplayIds() });
  const lofts = new Set();
  for (const { app, id, base, closed } of res) {
    const key = `${app}\0${id}`;
    if (base) { for (const [tab, k] of loft.tabWin) if (k === key) loftIdle.closed.add(tab); deskPark(key, base); }
    else loftForget(app, id, closed, lofts);
  }
  for (const lid of lofts) await loftRelease(lid);
  await deskFlush();
  await deskCap();
}
const KIND_OF_APP = (name) => BROWSERS.find((b) => b.app === name)?.kind;
function loftForget(app, id, closed, lofts) {
  deskGone.push({ app, id: String(id) });
  const ids = loft.wins.get(app);
  if (ids) { ids.delete(id); if (!ids.size) loft.wins.delete(app); }
  const key = `${app}\0${id}`, lid = loft.winLoft.get(key);
  loftIdle.used.delete(key);
  loft.parked.delete(key);
  loft.winInfo.delete(key);
  if (lid) { loft.winLoft.delete(key); lofts.add(lid); }
  for (const [tab, k] of loft.tabWin) if (k === key) { loft.tabWin.delete(tab); if (closed) loftIdle.closed.add(tab); }
}
function deskPark(key, base) {
  const [app, id] = key.split("\0"), info = loft.winInfo.get(key) || {};
  for (const [tab, k] of loft.tabWin) if (k === key) loft.tabWin.delete(tab);
  loft.gens.set(base, (loft.gens.get(base) || 0) + 1);
  loft.parked.delete(key);
  loft.parked.set(key, { app, id, raw: base.slice(base.indexOf(":") + 1), want: info.want, displayId: info.displayId });
  loftIdle.used.set(key, Date.now());
}
async function deskCap() {
  const over = loft.parked.size - DESK_CAP;
  if (over > 0) await loftCloseKeys([...loft.parked.keys()].slice(0, over));
}
// A parked window of the size (or loft) asked for and the browser asked for, still as
// it was left, loads the url from its page: no window made, so nothing raised.
async function reuseWindow(app, url, windows) {
  const cands = windows.map(({ app, id, raw, displayId }) => ({ app, id, raw, displayId }));
  try { return await rt("loftReuse", { app: app || null, url, cands }); }
  catch (e) { throw new Error("timeout: the loft tab may have loaded; check list_tabs before retrying (" + e.message + ")"); }
}
async function deskTake(want, app, url) {
  const cands = [...loft.parked.values()].filter((e) => e.want === want).reverse();
  if (!cands.length) return null;
  const r = await reuseWindow(app, url, cands);
  if (r.bad.length) await loftCloseKeys(cands.filter((c) => r.bad.includes(c.id)).map((c) => `${c.app}\0${c.id}`));
  if (!r.hit) return null;
  const { loftWin, ...out } = r.hit, key = `${out.app}\0${loftWin.id}`, lid = loft.winLoft.get(key);
  loft.parked.delete(key);
  loft.tabWin.set(out.tabId, key);
  loftIdle.used.set(key, Date.now());
  if (lid) out.loft = lid;
  out.note = loftIdleNote(out.loft);
  return out;
}
async function loftCloseKeys(keys) {
  if (keys && !keys.length) return;
  const arg = loftArg();
  if (keys) {
    const want = new Set(keys);
    for (const app of Object.keys(arg.wins)) { arg.wins[app] = arg.wins[app].filter((id) => want.has(`${app}\0${id}`)); if (!arg.wins[app].length) delete arg.wins[app]; }
    if (!Object.keys(arg.wins).length) return;
  }
  const res = await rt("closeLoftWins", { ...arg, lofts: loftDisplayIds() });
  const lofts = new Set();
  for (const { app, id, closed } of res) loftForget(app, id, closed, lofts);
  for (const lid of lofts) await loftRelease(lid);
  await deskFlush();
}
// perch exiting downs every loft it owns (loft's --owner), and a window still on
// one would land on the user's display: its loft windows close first, even mid-call.
export async function loftShutdown() {
  try { await deskHandOver(); } catch {}
  try { await loftIdleClose(undefined, true); } catch {}
  for (const id of [...loft.owned]) await loftRelease(id);
  try { await deskFlush(); const d = readJson(deskPath()); if (d?.wins?.length || d?.downs?.length) deskReaperEnsure(); } catch {}
}

// ---- the desk across perch servers ----
// One perch runs per agent stage, so a window parked by one server is worth most to
// the next. run/loft-desk.json (locked like a room lease) lists every loft window a
// perch made: {app, id, raw, base, gen, want, displayId, rect, lid (a loft perch made
// for it), pid (the server using it; null: parked for any server), until}. Lofts are
// made without loft's --owner, so a parked window outlives its server on its loft; a
// window whose server died, or parked past `until`, or past DESK_MAX parked, is closed
// (only while its display is still a loft's) and its loft taken down, by the next
// perch to make a loft tab, by a server exiting, or by the reaper a server leaves
// behind (`node server.js --loft-reap`, one at a time, gone once the desk is empty).
const DESK_MAX = 4;
const deskPath = () => join(rooms.home, "run", "loft-desk.json");
const deskReaperPath = () => join(rooms.home, "run", "loft-reaper.json");
const deskGone = [];
// Other perches' desk windows (parked, or theirs), read again only when the file changed.
const deskSeen = { mtime: -1, wins: [] };
function deskOthers() {
  let m = 0;
  try { m = statSync(deskPath()).mtimeMs; } catch { deskSeen.mtime = -1; deskSeen.wins = []; return []; }
  if (m !== deskSeen.mtime) {
    deskSeen.mtime = m;
    try { deskSeen.wins = readJson(deskPath())?.wins || []; } catch { deskSeen.wins = []; }
  }
  return deskSeen.wins.filter((w) => w.pid !== process.pid);
}
async function deskChange(update) {
  try {
    const r = await roomFileChange(deskPath(), (s) => {
      const d = s && Array.isArray(s.wins) ? s : { wins: [] };
      update(d);
      return d.wins.length || d.downs?.length ? d : null;
    });
    return r.next;
  } catch { return undefined; }
}
const sameWin = (a, b) => a.app === b.app && String(a.id) === String(b.id);
async function deskFlush() {
  if (!deskGone.length) return;
  const gone = deskGone.splice(0);
  await deskChange((d) => { d.wins = d.wins.filter((w) => !gone.some((g) => sameWin(g, w))); });
}
async function deskAdd(w) {
  await deskChange((d) => { d.wins = d.wins.filter((x) => !sameWin(x, w)); d.wins.push(w); });
  deskReaperEnsure();
}
const deskParked = () => deskOthers().filter((w) => w.pid == null);
// Closes every parked desk window, and its loft.
async function deskEvict() {
  const gone = [];
  await deskChange((d) => { d.wins = d.wins.filter((w) => { if (w.pid == null) gone.push(w); return w.pid != null; }); });
  if (gone.length) await deskClose(gone);
}
// Closes desk windows past their time or whose server is gone, and the parked ones
// past DESK_MAX (the soonest due first); answers how many went.
export async function deskReap(now = Date.now()) {
  const gone = [];
  await deskChange((d) => {
    d.wins = d.wins.filter((w) => {
      const dead = w.pid != null ? w.pid !== process.pid && !pidAlive(w.pid) : now >= w.until;
      if (dead) gone.push(w);
      return !dead;
    });
    const parked = d.wins.filter((w) => w.pid == null).sort((a, b) => a.until - b.until);
    for (const w of parked.slice(0, Math.max(0, parked.length - DESK_MAX))) { gone.push(w); d.wins.splice(d.wins.indexOf(w), 1); }
  });
  if (gone.length) await deskClose(gone);
  await deskDowns();
  return gone.length;
}
async function deskClose(ws) {
  try { await rt("closeDeskWins", { wins: ws.map(({ app, id, displayId }) => ({ app, id, displayId })), lofts: loftDisplayIds() }); } catch {}
  // loft reuses ids: only the loft this entry was made on (its display and start) goes down.
  for (const w of ws) {
    const h = w.lid ? loftHolder(w.lid) : null;
    if (h && h.displayId === w.displayId && h.started === w.started) await loftDown(w.lid, w.displayId);
  }
}
// Exiting: this server's Chromium loft windows park, and as many as the desk takes
// (DESK_MAX parked) go to it, newest first, unowned; the rest close as before.
async function deskHandOver() {
  const live = loftKeys().filter((k) => !loft.parked.has(k) && KIND_OF_APP(k.split("\0")[0]) === "chrome");
  if (live.length) {
    const res = await rt("parkLoftWins", { wins: live.map((k) => { const [app, id] = k.split("\0"); return { app, id }; }), rects: loft.rects, displays: loft.displays, lofts: loftDisplayIds() });
    const lofts = new Set();
    for (const { app, id, base, closed } of res) { if (base) deskPark(`${app}\0${id}`, base); else loftForget(app, id, closed, lofts); }
    for (const lid of lofts) await loftRelease(lid);
  }
  if (!loft.parked.size) return;
  const until = Date.now() + (loftIdle.ms > 0 ? loftIdle.ms : LOFT_IDLE_MS), handed = [];
  await deskChange((d) => {
    let room = DESK_MAX - d.wins.filter((w) => w.pid == null).length;
    for (const [key, e] of [...loft.parked].reverse()) {
      if (room-- <= 0) break;
      const info = loft.winInfo.get(key) || {}, base = `${KEY_OF_APP(e.app)}:${e.raw}`;
      const old = d.wins.find((w) => sameWin(w, e));
      d.wins = d.wins.filter((w) => !sameWin(w, e));
      d.wins.push({ app: e.app, id: String(e.id), raw: e.raw, base, gen: loft.gens.get(base) || 0, want: e.want, displayId: e.displayId, rect: info.rect || null, lid: loft.winLoft.get(key) || null, started: old ? old.started : null, pid: null, until });
      handed.push(key);
    }
  });
  // Handed windows leave this server's lists, so neither its close nor its loft downs touch them.
  for (const key of handed) {
    const [app, id] = key.split("\0"), ids = loft.wins.get(app), lid = loft.winLoft.get(key);
    if (ids) { ids.delete(id); if (!ids.size) loft.wins.delete(app); }
    if (lid) { loft.winLoft.delete(key); loft.owned.delete(lid); }
    loft.parked.delete(key);
    loft.winInfo.delete(key);
    loftIdle.used.delete(key);
  }
}
const KEY_OF_APP = (name) => BROWSERS.find((b) => b.app === name)?.key;
// new_tab {loft} from a window another server parked: claimed under the lock, then
// re-proven and loaded from its page as deskTake does; one that isn't as left closes.
async function deskAdopt(want, app, url) {
  for (let n = 0; n < DESK_MAX; n++) {
    let w = null;
    const now = Date.now();
    await deskChange((d) => {
      const c = d.wins.filter((x) => x.pid == null && x.want === want && (!app || x.app === app) && now < x.until).sort((a, b) => b.until - a.until)[0];
      if (c) { c.pid = process.pid; w = { ...c }; }
    });
    if (!w) return null;
    const prior = loft.gens.get(w.base);
    loft.gens.set(w.base, Math.max(prior || 0, w.gen || 0));
    loft.ever = true;
    let r;
    try { r = await reuseWindow(app, url, [w]); }
    finally {
      if (!r || !r.hit) {
        if (prior == null) loft.gens.delete(w.base);
        if (!r || !r.bad.length) await deskChange((d) => { for (const x of d.wins) if (sameWin(x, w) && x.pid === process.pid) x.pid = null; });
      }
    }
    if (r.hit) {
      const { loftWin, ...out } = r.hit, key = `${out.app}\0${loftWin.id}`;
      if (!loft.wins.has(out.app)) loft.wins.set(out.app, new Set());
      loft.wins.get(out.app).add(loftWin.id);
      if (w.lid) { loft.winLoft.set(key, w.lid); loft.owned.add(w.lid); out.loft = w.lid; }
      loft.winInfo.set(key, { want, displayId: w.displayId, rect: loftWin.rect });
      loft.tabWin.set(out.tabId, key);
      loftIdle.used.set(key, Date.now());
      const R = loftWin.rect;
      if (!loft.rects.some((x) => x.x === R.x && x.y === R.y && x.w === R.w && x.h === R.h)) loft.rects.push(R);
      if (!loft.displays.includes(w.displayId)) loft.displays.push(w.displayId);
      out.note = loftIdleNote(out.loft);
      return out;
    }
    if (!r.bad.length) return null;
    await deskChange((d) => { d.wins = d.wins.filter((x) => !sameWin(x, w)); });
    await deskClose([w]);
  }
  return null;
}
// The reaper a server leaves when the desk holds windows: one at a time, by its pid file.
function deskReaperEnsure() {
  try {
    if (pidAlive(readJson(deskReaperPath())?.pid)) return;
    deps.reaper();
  } catch {}
}
export async function deskReaperLoop() {
  const mine = readJson(deskReaperPath());
  if (mine && mine.pid !== process.pid && pidAlive(mine.pid)) return;
  writeJson(deskReaperPath(), { pid: process.pid });
  try {
    for (;;) {
      await deskReap();
      const d = readJson(deskPath());
      if (!d || !(d.wins?.length || d.downs?.length)) return;
      const due = Math.min(Date.now() + 30000, ...(d.wins || []).map((w) => (w.pid == null ? w.until : Date.now() + 30000)));
      await sleep(Math.max(2000, Math.min(15000, due - Date.now())));
    }
  } finally { if (readJson(deskReaperPath())?.pid === process.pid) rmSync(deskReaperPath(), { force: true }); }
}
const loftHome = () => process.env.LOFT_HOME || join(homedir(), "Library", "Application Support", "loft");
export function loftHolder(id = "default") {
  let h;
  const f = id === "default" ? join(loftHome(), "holder.json") : join(loftHome(), "lofts", `${id}.json`);
  try { h = JSON.parse(readFileSync(f, "utf8")); } catch { return null; }
  if (!h || !Number.isInteger(h.pid) || h.pid <= 0 || !Number.isInteger(h.displayId)) return null;
  try { process.kill(h.pid, 0); } catch (e) { if (e.code !== "EPERM") return null; }
  return h;
}
function loftArg() {
  const wins = {};
  for (const [app, ids] of loft.wins) wins[app] = [...ids];
  const out = { wins, rects: loft.rects, displays: loft.displays, gens: Object.fromEntries(loft.gens) };
  const others = deskOthers();
  if (others.length) {
    out.hide = {};
    for (const w of others) if (!(wins[w.app] || []).includes(w.id)) (out.hide[w.app] ||= []).push(w.id);
    out.rects = loft.rects.concat(others.map((w) => w.rect).filter(Boolean));
  }
  return out;
}
async function loftTab(url, app, from, label, onLoft) {
  let id = loftId(onLoft);
  if (id == null) throw new Error("bad_args: new_tab loft takes true, a loft id or WxH (an id: a letter, then a-z, 0-9 and -)");
  if (from != null || label != null || ROOM_APP.test(String(app))) throw new Error("bad_args: new_tab loft:true opens a browser window; it takes no from, label or room app");
  let size = LOFT_SIZE.test(id) ? id : null;
  const at = url == null ? "about:blank" : checkUrl("new_tab", url);
  // The default loft down: perch makes one of the routed size for this window, so the
  // job never needs a window of the user's (which they may have minimized).
  if (id === "default" && !loftHolder(id)) { size = ROUTE_LOFT; id = size; }
  const want = size || id;
  await deskReap();
  if (/^(https?:|about:blank$)/i.test(at)) { const hit = (await deskTake(want, app, at)) || (await deskAdopt(want, app, at)); if (hit) return hit; }
  // A parked window holds a display, and macOS takes only so many.
  if (size && loft.parked.size) await loftCloseKeys([...loft.parked.keys()]);
  if (size) id = await loftMake(size);
  const h = loftHolder(id);
  if (!h) throw new Error(id === "default" ? LOFT_DOWN : `no_browser: loft ${id} is down; make it with loft up WIDTHxHEIGHT --id ${id} (github.com/sryo/loft), then retry`);
  const req = { app: app || null, url: at, loft: { displayId: h.displayId } };
  let r;
  try { r = await rt("newTab", req); } catch (e) { if (size) await loftRelease(id); throw e; }
  const { loftWin, ...out } = r;
  if (size && loftWin) { loft.winLoft.set(`${out.app}\0${loftWin.id}`, id); out.loft = id; }
  if (loftWin) {
    loft.tabWin.set(out.tabId, `${out.app}\0${loftWin.id}`);
    loft.winInfo.set(`${out.app}\0${loftWin.id}`, { want, displayId: h.displayId, rect: loftWin.rect });
    const base = out.tabId.replace(/~\d+$/, "");
    await deskAdd({ app: out.app, id: String(loftWin.id), raw: base.slice(base.indexOf(":") + 1), base, gen: 0, want, displayId: h.displayId, rect: loftWin.rect, lid: size ? id : null, started: h.started ?? null, pid: process.pid, until: 0 });
    if (!loft.wins.has(out.app)) loft.wins.set(out.app, new Set());
    loft.wins.get(out.app).add(loftWin.id);
    loftIdle.used.set(`${out.app}\0${loftWin.id}`, Date.now());
    out.note = (out.note ? out.note + "; " : "") + loftIdleNote(out.loft);
    const r = loftWin.rect;
    if (!loft.rects.some((x) => x.x === r.x && x.y === r.y && x.w === r.w && x.h === r.h)) loft.rects.push(r);
    if (!loft.displays.includes(h.displayId)) loft.displays.push(h.displayId);
    loft.ever = true;
  }
  return out;
}

// A click on a loft tab that opened a window: that window is moved onto the opener's
// loft and kept as perch's loft window, or left with a warning when it can't be.
async function loftAdopt(name, opener, result) {
  const tabId = name === "click" && result && typeof result === "object" && result.opened && result.opened.tabId;
  const key = typeof tabId === "string" && loft.tabWin.get(opener);
  if (!key || loft.tabWin.has(tabId)) return result;
  const [app, win] = key.split("\0");
  let r;
  try { r = await rt("loftAdopt", { app, opener: win, tabId, rects: loft.rects, displays: loft.displays, lofts: loftDisplayIds() }); } catch (e) { r = { why: e.message }; }
  if (r && r.id) {
    const k = `${app}\0${r.id}`, lid = loft.winLoft.get(key);
    loft.tabWin.set(tabId, k);
    if (!loft.wins.has(app)) loft.wins.set(app, new Set());
    loft.wins.get(app).add(r.id);
    if (lid) loft.winLoft.set(k, lid);
    loftIdle.used.set(k, Date.now());
    const c = tabClaim(tabId);
    if (c && roomOwn(c)) tabClaimSet(tabId, { ...c, loft: true });
    return result;
  }
  if (!r || r.same) return result;
  const warning = `the window it opened was not moved onto the loft (${r.why}), so it may show on the user's display; close_tab it when done`;
  return { ...result, warning: result.warning ? `${result.warning}; ${warning}` : warning };
}

async function newTab(url, app, from, label, onLoft) {
  if (onLoft != null && onLoft !== false) return loftTab(url, app, from, label, onLoft);
  if (label != null && !ROOM_APP.exec(String(app))?.[1]) throw new Error("bad_args: new_tab label claims a room tab; it takes app:\"room:<name>\"");
  if (from != null) return moveToRoom(from, app, label);
  return rt("newTab", { app: app || null, url: url == null ? "about:blank" : checkUrl("new_tab", url), label, lofts: loftDisplayIds() });
}

// new_tab {from, app:"room:<name>"}: the browser tab's current URL, opened again
// in the room. Only the URL moves: page state (a half-filled form) stays behind,
// and the room's own sign-in decides what loads, so navigate's handoff applies.
async function moveToRoom(from, app, label) {
  if (!ROOM_APP.exec(String(app))?.[1]) throw new Error("bad_args: new_tab `from` takes app:\"room:<name>\"");
  if (isRoomTab(from)) throw new Error("bad_args: new_tab `from` is a browser tab, not a room tab");
  const source = BROWSERS.find((b) => b.key === String(from).split(":")[0]);
  const row = source && (await listTabs({ app: source.app, limit: 1e4 })).tabs.find((t) => t.tabId === from);
  if (!row) throw new Error(`stale_tab: ${from} is gone; re-run list_tabs`);
  const url = checkUrl("new_tab", row.url);
  const tab = await rt("newTab", { app, url: "about:blank", label, pinned: true });
  const nav = await navigate(url, { tabId: tab.tabId });
  return { ...nav, ...tab, from };
}

// A browser call that failed for want of the user's window names the rooms that
// could carry on unattended, the ones registered for the URL first.
const ROOM_SLOT = 'new_tab {from, app:"room:<name>"}';
const ROOM_HINTED = /^(window_offscreen|tab_not_visible|no_browser): /;
export function roomHint(msg, args) {
  // A tab for the user to see has no place in a room.
  if (!ROOM_HINTED.test(msg) || roomArgs(args) || / is signed in to |for the user to see|off the user.s screens/.test(msg)) return msg;
  // A loft window is never the key window, so it can't help a trusted press.
  if (!/^no_browser|needs the keyboard|loft:true/.test(msg)) msg = `${msg}; ${LOFT_HINT}`;
  let reg;
  try { reg = Object.values(roomRegistry()); } catch { return msg; }
  let origin = null;
  try { origin = new URL(args.url).origin; } catch {}
  const fits = origin ? reg.filter((r) => (r.sites || []).some((s) => s.origin === origin)) : [];
  const names = (fits.length ? fits : reg).slice(0, 3).map((r) => r.name);
  if (!names.length) return msg;
  const more = names.length > 1 ? ` (rooms: ${names.join(", ")})` : "";
  if (msg.includes(ROOM_SLOT)) return msg.replace(ROOM_SLOT, `new_tab {from, app:"room:${names[0]}"}${more}`);
  return `${msg}; or new_tab {from, app:"room:${names[0]}"}${names.length > 1 ? ` (rooms: ${names.join(", ")})` : ""}`;
}

// Browser names are matched loosely (case-insensitive app name, key such as
// "canary", or a unique substring), so callers needn't spell them exactly.
export function matchApp(name) {
  if (name == null || name === "") return null;
  if (ROOM_APP.test(String(name))) return String(name);
  const q = String(name).toLowerCase();
  const b = BROWSERS.find((x) => x.app.toLowerCase() === q) || BROWSERS.find((x) => x.key === q);
  if (b) return b.app;
  const hits = BROWSERS.filter((x) => x.app.toLowerCase().includes(q));
  if (hits.length === 1) return hits[0].app;
  throw new Error(`no_browser: ${hits.length ? "ambiguous" : "unknown"} browser '${name}'; one of: ${BROWSERS.map((x) => x.app).join(", ")}`);
}

// activate_tab is for the user to see the tab: a perch loft window is handed to
// them first (as notify {tabId} does, onto their screen), and the runtime moves any
// other window off their screens onto the main one, or refuses.
async function activateTab(target) {
  const tabId = target?.tabId;
  const handed = typeof tabId === "string" && loft.tabWin.has(tabId) ? await handOff(tabId, false) : null;
  const r = await rt("activate", { target, lofts: loftDisplayIds() });
  return r?.moved || handed?.moved ? { ok: true, moved: true } : { ok: true };
}

async function closeTab({ tabId } = {}) {
  if (typeof tabId !== "string" || !tabId) throw new Error("close_tab requires `tabId`");
  const r = await rt("closeTab", { target: { tabId }, park: loft.tabWin.has(tabId) });
  if (r && r.loftParked) {
    const { loftParked: p, ...out } = r;
    deskPark(`${p.app}\0${p.id}`, p.base);
    await deskCap();
    return { ...out, window: true };
  }
  if (!r || !r.loftClosed) return r;
  const { loftClosed, ...out } = r, lofts = new Set();
  loftForget(loftClosed.app, loftClosed.id, false, lofts);
  for (const lid of lofts) await loftRelease(lid);
  await deskFlush();
  return { ...out, window: true };
}

// Pixel size from the PNG IHDR or the JPEG SOFn header, so no `sips -g` spawn.
export function imageDims(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < buf.length;) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}

// Process spawning behind a seam so tests can fake screencapture/sips.
// The Mac's appearance ("Dark" in dark mode, no key in light), which a browser's pages
// follow unless the browser overrides it: a screenshot says which it was taken in.
async function macAppearance() {
  try { return /^Dark/.test((await exec("defaults", ["read", "-g", "AppleInterfaceStyle"], { timeout: 2000 })).stdout) ? "dark" : "light"; }
  catch { return "light"; }
}
export const deps = { exec, dialogs: probeDialogs,
  reaper: () => { const c = spawn(process.execPath, [fileURLToPath(import.meta.url), "--loft-reap"], { detached: true, stdio: "ignore", env: process.env }); c.unref(); }, appearance: macAppearance, notify: (a) => notify(a), grantee: responsibleApp,
  post: (message, opts) => jxa(`
    const app = Application.currentApplication();
    app.includeStandardAdditions = true;
    app.displayNotification(${JSON.stringify(message)}, ${JSON.stringify(opts)});
    'ok';
  `),
};

// The app macOS charges this process's privacy grants to: the first process up
// the parent chain that runs from an .app bundle, named by the outermost bundle
// in its path (VS Code for its helpers; Claude Code's CLI is its own claude.app,
// which Claude's disclaimer helper makes responsible). Null when none is found.
// Read only when an error names it, then kept.
async function responsibleApp() {
  let pid = process.ppid;
  for (let i = 0; i < 16 && pid > 1; i++) {
    const out = await new Promise((done) => execFile("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { timeout: 1000 }, (e, so) => done(e ? "" : String(so))));
    const m = /^\s*(\d+)\s+(.+)$/.exec(out.trim());
    if (!m) return null;
    const app = /^[^]*?\/([^/]+)\.app(\/|$)/.exec(m[2]);
    if (app) return app[1];
    pid = Number(m[1]);
  }
  return null;
}
const GRANTEE = "the app running perch", grantee = { p: null, fn: null };
// Permission errors say "the app running perch"; this adds its name, so the
// user grants the right app.
async function withGrantee(out) {
  const c = out?.content?.[0];
  if (c?.type !== "text" || !c.text.includes(GRANTEE)) return out;
  if (grantee.fn !== deps.grantee) grantee.p = null, grantee.fn = deps.grantee;
  const app = await (grantee.p ||= Promise.resolve().then(() => deps.grantee()).catch(() => null));
  if (app) c.text = c.text.split(GRANTEE).join(`${GRANTEE} (${JSON.stringify(String(app)).slice(1, -1)})`);
  return out;
}

// The runtime's clipPixels, for a screencapture of W x H pixels.
function clipPixels(m, W, H) {
  const k = W / m.cw, px = (o, v) => k * (o + m.s * v);
  const x0 = Math.floor(px(m.ox, m.box.x0) + 1e-6), y0 = Math.floor(px(m.oy, m.box.y0) + 1e-6);
  const x1 = Math.ceil(px(m.ox, m.box.x1) - 1e-6), y1 = Math.ceil(px(m.oy, m.box.y1) - 1e-6);
  const x = Math.max(0, x0), y = Math.max(0, y0);
  return { x, y, w: Math.min(W, x1) - x, h: Math.min(H, y1) - y, cut: x0 < 0 || y0 < 0 || x1 > W || y1 > H };
}

// Node's screencapture/sips fallback, bounded like the runtime's capture
// (SHOT_CAPTURE_SECS there). A failed run says what the call can act on, never
// execFile's command line or a temp path. The window is not resolved again to
// tell why a capture came back empty: a window that closed, minimized or left
// the Space since it was measured is the case that happens.
const NODE_SHOT_SECS = 3;
const NODE_SHOT_NO_IMAGE = `timeout: screenshot: the window capture gave no image within ${NODE_SHOT_SECS}s; nothing was captured`;
const NODE_SHOT_GONE = "window_offscreen: screenshot: the window capture gave no image (the window closed, minimized or left this Space since it was measured); nothing was captured";
const NODE_SHOT_UNPLACED = "window_offscreen: screenshot: could not place the element in the window's capture (the window may have changed since it was measured); nothing was cropped";
const NODE_SHOT_CROP_TIMEOUT = `timeout: screenshot: could not place the element in the window's capture within ${NODE_SHOT_SECS}s; nothing was cropped`;

// Runs screencapture or sips into the path it ends with: the image read back
// with its size, "killed" for a run stopped at the bound, or null for any other
// failure (nonzero exit, no file, not a PNG or JPEG).
async function shotChild(cmd, argv) {
  try {
    await deps.exec(cmd, argv, { timeout: NODE_SHOT_SECS * 1000, killSignal: "SIGKILL" });
  } catch (e) {
    return e && e.killed ? "killed" : null;
  }
  const buf = await readFile(argv[argv.length - 1]).catch(() => null);
  const dims = buf && imageDims(buf);
  return dims ? { buf, dims } : null;
}

let nodeShotSeq = 0;
async function screenshot(args = {}) {
  const { raise = false, target, format = "png", maxWidth = 1568, ref, selector } = args;
  const aimed = (ref != null && ref !== "") || (selector != null && selector !== "");
  // PERCH_CAPTURE_HELPER=0: every capture goes to screencapture (see the runtime's helperUp).
  const noHelper = {
    ...(process.env.PERCH_CAPTURE_HELPER === "0" && { noHelper: true }),
    ...(process.env.PERCH_CAPTURE_SKYLIGHT === "0" && { noSky: true }),
  };
  // A room tab answers with its own page's scheme; a browser's follows the Mac's.
  const [g, mac] = await Promise.all([rt("shot", aimed
    ? { target, raise, format, maxWidth, ...noHelper, clip: pageFn("shot_clip", { ref, selector }), painted: pageFn("shot_painted", {}), restore: pageFn("shot_restore", {}) }
    : { target, raise, format, maxWidth, ...noHelper }), isRoomTab(target && target.tabId) ? null : deps.appearance().catch(() => null)]);
  // A refusal, or the element's own outcome: a ref miss, no match, a page fault, nothing visible.
  if (!g || g.ok === false || (aimed && g.windowNumber == null)) return g;
  const ext = format === "jpeg" ? "jpg" : "png";
  // Both captures cover the CG bounds (titlebar included), not AppleScript's inner geom.
  const rect = g.cgBounds || g.geom;
  const meta = (image, clip = g.clip, clipped = g.clipped) => ({
    window: rect, image,
    ...((g.appearance || mac) && { appearance: g.appearance || mac }),
    ...(aimed && { clip, aim: g.aim }),
    ...(clipped && { clipped: true }),
    ...(g.warning && { warning: g.warning }),
  });
  if (g.data) return { __image: true, data: g.data, mimeType: ext === "jpg" ? "image/jpeg" : "image/png", meta: meta(g.image) };
  const base = join(tmpdir(), `perch-${process.pid}-${++nodeShotSeq}-${Date.now().toString(36)}`);
  const files = [`${base}.${ext}`];
  const quality = ext === "jpg" ? ["-s", "formatOptions", "80"] : [];
  try {
    // A missing CGWindowID is rejected by shotGeom: a screen-rect capture would
    // show the user's foreground app rather than a minimized browser window.
    let img = await shotChild("screencapture", ["-l", String(g.windowNumber), "-x", "-o", "-t", ext, files[0]]);
    if (img === "killed") throw new Error(NODE_SHOT_NO_IMAGE);
    if (!img) throw new Error(NODE_SHOT_GONE);
    let { buf, dims } = img;
    let clip, clipped = g.clipped;
    if (g.map) {
      const c = clipPixels(g.map, dims.w, dims.h);
      if (!(c.w > 0 && c.h > 0)) throw new Error(NODE_SHOT_UNPLACED);
      files.push(`${base}-c.${ext}`);
      img = await shotChild("sips", ["--cropToHeightWidth", String(c.h), String(c.w), "--cropOffset", String(c.y), String(c.x), ...quality, files[0], "--out", files[1]]);
      if (img === "killed") throw new Error(NODE_SHOT_CROP_TIMEOUT);
      if (!img) throw new Error(NODE_SHOT_UNPLACED);
      ({ buf, dims } = img);
      clip = { x: c.x, y: c.y, w: c.w, h: c.h };
      clipped = clipped || c.cut;
    }
    if (maxWidth > 0 && Math.max(dims.w, dims.h) > maxWidth) {
      const src = files[files.length - 1];
      files.push(`${base}-s.${ext}`);
      // Best effort: if sips fails, the full-size capture still goes back.
      img = await shotChild("sips", ["-Z", String(maxWidth), ...quality, src, "--out", files[files.length - 1]]);
      if (img && img !== "killed") ({ buf, dims } = img);
    }
    return { __image: true, data: buf.toString("base64"), mimeType: ext === "jpg" ? "image/jpeg" : "image/png", meta: meta(dims, clip, clipped) };
  } finally {
    await Promise.all(files.map((f) => unlink(f).catch(() => {})));
  }
}

// ---- page scripts ----
//
// Page code is plain strings (String.raw, no `${`): one shared prelude plus one
// body per tool. Tool arguments enter only through `const A = <json>`, so no
// user value is ever spliced into code. test/page.test.mjs runs every script
// in happy-dom through the same wrappers the bridge uses.
export const PAGE_PRELUDE = String.raw`
const INPUT_SKIP = ["hidden", "checkbox", "radio", "file", "submit", "button", "image", "reset", "range", "color"];
function attr(el, k) { return (el && el.getAttribute && el.getAttribute(k)) || ""; }
// Format characters (zero-width spaces and joiners, bidi marks, soft hyphens)
// vanish; private-use icon-font glyphs read as spaces.
function clip(s, n) { s = String(s == null ? "" : s).replace(/\p{Cf}/gu, "").replace(/[\s\p{Co}]+/gu, " ").trim(); return s.length > n ? s.slice(0, n) + "…" : s; }
function textOf(n) { return n ? (n.innerText || n.textContent || "") : ""; }
// The window an element lives in: a same-origin frame's own, else this one.
// A frame document that lost its window throws rather than borrow this one.
function viewOf(el) {
  const d = el && el.ownerDocument;
  if (!d || d === document) return window;
  if (!d.defaultView) throw Object.assign(new Error("stale ref"), { name: "PerchStaleRef" });
  return d.defaultView;
}
// A same-origin frame that navigates or reloads leaves its old document alive,
// and the nodes a ref kept there still read isConnected: such a document is
// live only while a connected iframe still shows it, in this page or (up to 3
// frames deep) in a live same-origin frame.
function frameOf(d, root, depth) {
  for (const x of root.getElementsByTagName("iframe")) {
    let c = null;
    try { c = x.contentDocument; } catch (e) {}
    if (!c) continue;
    if (c === d) return x;
    const f = depth < 3 && frameOf(d, c, depth + 1);
    if (f) return f;
  }
  return null;
}
function liveDoc(d, depth) {
  if (d === document) return true;
  depth = depth || 1;
  const v = d && d.defaultView;
  if (!v || depth > 3) return false;
  let f = null;
  try { f = v.frameElement; } catch (e) {}
  if (f == null) f = frameOf(d, document, 1);
  if (!f || !f.isConnected) return false;
  try { if (f.contentDocument !== d) return false; } catch (e) { return false; }
  return liveDoc(f.ownerDocument, depth + 1);
}
function getComputedStyle(el, p) { return (el.ownerDocument === document ? window : viewOf(el)).getComputedStyle(el, p); }
// querySelectorAll over the document and every open shadow root, in document
// order: a shadow tree's matches follow its host. Closed roots stay unreachable.
function deepAll(sel, root) {
  const out = [];
  for (const el of (root || document).querySelectorAll("*")) {
    if (el.matches(sel)) out.push(el);
    if (el.shadowRoot) out.push.apply(out, deepAll(sel, el.shadowRoot));
  }
  return out;
}
// A <label>'s own words: not the control(s) it wraps, nor hidden text or a
// suggestion popup ("Loading", "No results") that some widgets keep inside it.
const LABEL_SKIP = "select, input, textarea, button, [role=listbox], [role=status], [role=alert], [aria-live], [class*=dropdown]";
function labelWords(l) {
  let s = "";
  (function walk(n) {
    for (const c of n.childNodes) {
      if (c.nodeType === 3) s += c.nodeValue;
      else if (c.nodeType === 1 && !c.hidden && !c.matches(LABEL_SKIP)) {
        const cs = getComputedStyle(c);
        if (cs.display !== "none" && cs.visibility !== "hidden") walk(c);
      }
    }
  })(l);
  return s;
}
function editable(el) { return !!el && (el.isContentEditable === true || (!!el.hasAttribute && el.hasAttribute("contenteditable") && attr(el, "contenteditable") !== "false")); }
function vis(el) {
  if (!el || el.hidden) return false;
  const cs = getComputedStyle(el);
  if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") return false;
  const r = el.getBoundingClientRect();
  return !(r.width === 0 && r.height === 0);
}
// A text input or textarea placed where no one can see it: wholly above or left
// of the document, under aria-hidden, or (unless a combobox, whose input shrinks
// while empty) shrunk or clipped to a pixel. A 0x0 box is plain hidden, not a
// trap. Bots fill these; people never do.
// labelled: a visible label names it, so a pixel or clip is an sr-only custom
// input, not a trap.
function honeypot(el, labelled) {
  if (!el || !(el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !/^(checkbox|radio|file|hidden)$/i.test(el.type || "")))) return false;
  if (el.closest("[aria-hidden=true]")) return true;
  const r = el.getBoundingClientRect();
  if (!r.width && !r.height) return false;
  const v = viewOf(el);
  if (r.right + (v.scrollX || 0) <= 0 || r.bottom + (v.scrollY || 0) <= 0) return true;
  if (labelled || attr(el, "role") === "combobox" || el.hasAttribute("aria-autocomplete")) return false;
  return r.width <= 1 || r.height <= 1 || pxClip(el);
}
// A CSS clip rect that leaves at most a pixel showing.
function pxClip(el) {
  const m = /rect\(([-\d.]+)px,?\s*([-\d.]+)px,?\s*([-\d.]+)px,?\s*([-\d.]+)px/.exec(getComputedStyle(el).clip || "");
  return !!m && (m[2] - m[4] <= 1 || m[3] - m[1] <= 1);
}
// A honeypot, an untabbable field with autofill off, or one whose name says to
// leave it empty.
// Words may be joined by spaces, underscores or dashes (leave_blank, do-not-fill).
function leaveBlank(el) { return /(^|[^a-z0-9])(leave[ _-](this[ _-]|it[ _-])?(field[ _-])?(blank|empty)|do[ _-]not[ _-]fill)($|[^a-z0-9])/i.test(labelText(el) + " " + attr(el, "name")); }
// tabindex below 0 takes a field out of the tab order.
function untabbable(el) { return el.hasAttribute("tabindex") && el.tabIndex < 0; }
function trapLike(el, labelled) {
  return honeypot(el, labelled) || (attr(el, "tabindex") === "-1" && attr(el, "autocomplete") === "off")
    || leaveBlank(el);
}
// A required field named by visible text (a <label>, or aria-labelledby) is one
// the form wants filled, so fill takes a pixel or clip on it for sr-only styling,
// unless it is untabbable or its label says to leave it blank.
function wanted(el) {
  if (!el || (!el.required && attr(el, "aria-required") !== "true")) return false;
  if (untabbable(el) || leaveBlank(el)) return false;
  return Array.from(el.labels || []).some(vis)
    || attr(el, "aria-labelledby").split(/\s+/).some(function (id) { const t = id && el.ownerDocument.getElementById(id); return !!t && vis(t) && !!t.textContent.trim(); });
}
// vis(), plus a styled control's own input faded (opacity 0) or shrunk to a
// pixel inside a visible, sized box at most 3 levels up that contains it: a
// combobox input (react-select after a pick) or a custom checkbox or radio.
// A combobox's box must paint something besides the input (its value, a
// placeholder, an arrow). A plain faded input is a honeypot, not a control, and
// so is anything untabbable (tabindex=-1) or aria-hidden. display:none,
// visibility:hidden and a box that is itself hidden still hide it.
function fieldVis(el) {
  if (honeypot(el, wanted(el))) return false;
  if (vis(el)) return true;
  if (!el || el.hidden || el.tagName !== "INPUT") return false;
  const t = (el.type || "").toLowerCase();
  const check = /^(checkbox|radio)$/.test(t);
  if (!check && attr(el, "role") !== "combobox" && !el.hasAttribute("aria-autocomplete")) return false;
  if (untabbable(el) || el.closest("[aria-hidden=true]")) return false;
  const cs = getComputedStyle(el);
  if (cs.display === "none" || cs.visibility === "hidden") return false;
  const r = el.getBoundingClientRect();
  for (let p = el.parentElement, i = 0; p && i < 3 && !/^(BODY|HTML)$/.test(p.tagName); p = p.parentElement, i++) {
    if (!vis(p)) continue;
    const b = p.getBoundingClientRect();
    if (b.width > 1 && b.height > 1 && r.left >= b.left - 1 && r.top >= b.top - 1 && r.right <= b.right + 1 && r.bottom <= b.bottom + 1 && (check || paints(p, el))) return true;
  }
  return false;
}
// Box p shows visible text or a visible element that doesn't wrap el.
function paints(p, el) {
  const tw = p.ownerDocument.createTreeWalker(p, 5);
  for (let k = 0; k < 60 && tw.nextNode(); k++) {
    const n = tw.currentNode;
    if (n.nodeType === 3) { if (n.nodeValue.trim() && vis(n.parentElement)) return true; }
    else if (n !== el && !n.contains(el) && vis(n)) return true;
  }
  return false;
}
// el.labels, unless the script set LABELS to a cheaper lookup (the snapshot's).
let LABELS = null;
// Strong label sources, in accessible-name precedence order.
function labelText(el) {
  const ids = attr(el, "aria-labelledby");
  if (ids) {
    const r = el.getRootNode(), root = r.getElementById ? r : document;
    const t = ids.split(/\s+/).map(function (id) { return textOf(root.getElementById(id)); }).join(" ");
    if (t.trim()) return clip(t, 120);
  }
  const al = attr(el, "aria-label");
  if (al.trim()) return clip(al, 120);
  const ls = LABELS ? LABELS(el) : el.labels, own = ls && ls[0] ? labelWords(ls[0]) : "";
  if (own.trim()) return clip(own, 120);
  // Custom widgets aren't labelable; a wrapping <label> still names them.
  const wrap = !ls && el.closest && el.closest("label");
  return wrap ? clip(labelWords(wrap), 120) : "";
}
function hintText(el) { return attr(el, "placeholder") || attr(el, "name") || attr(el, "data-tooltip") || attr(el, "title"); }
const REVEAL_SKIP = /submit|apply|next|continue|save/i;
const REVEAL_TYPING = /\b(enter|type|write|paste|add|edit)\b|manual/i;
const FIELD_CTL = "input, select, textarea, button, [role=combobox], [role=textbox], [contenteditable]";
function isField(el) {
  if (el.tagName === "INPUT") return !/^(submit|button|image|reset|hidden)$/i.test(el.type);
  return /^(SELECT|TEXTAREA)$/.test(el.tagName) || /^(combobox|textbox)$/.test(attr(el, "role"));
}
// Text nodes joined by spaces, so "Question?<span>*</span>" reads "Question? *".
function sibText(sib) {
  const parts = [], tw = sib.ownerDocument.createTreeWalker(sib, 4);
  while (parts.length < 40 && tw.nextNode()) parts.push(tw.currentNode.nodeValue);
  return clip(parts.join(" "), 120);
}
// Question text laid out before an unlabeled field: the nearest earlier sibling
// of the field or of one of its 3 nearest ancestors, not crossing a list item,
// fieldset or form, and stopping at a sibling that holds a control (that text
// names the other control). skip: siblings passed over uncounted; stop: the
// ancestor tags not crossed, in place of list item, fieldset and form.
function nearText(el, skip, stop) {
  let n = el;
  for (let up = 0; up < 4 && n && !(stop || /^(LI|FIELDSET|FORM|BODY)$/).test(n.tagName); up++, n = n.parentElement) {
    let sib = n.previousElementSibling;
    for (let k = 0; sib && k < 3; sib = sib.previousElementSibling) {
      if (skip && skip(sib)) continue;
      k++;
      if (sib.matches(FIELD_CTL) || sib.querySelector(FIELD_CTL)) return "";
      if (!vis(sib)) continue;
      const t = sibText(sib);
      if (t) return t;
    }
  }
  return "";
}
function accName(el) {
  let s = labelText(el) || (isField(el) ? nearText(el) : "") || attr(el, "placeholder") || attr(el, "alt");
  if (!s && el.tagName === "INPUT" && /^(submit|button|reset)$/i.test(el.type)) s = el.value;
  // A <select>'s text is its options, not a name.
  if (!s && !/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) s = textOf(el);
  if (!s) s = attr(el, "title") || attr(el, "name");
  return clip(s, 120);
}
function role(el) {
  const ex = attr(el, "role");
  if (ex) return ex;
  const tag = el.tagName.toLowerCase();
  if (tag === "a") return el.hasAttribute("href") ? "link" : "generic";
  if (tag === "button" || tag === "summary") return "button";
  if (tag === "select") return "combobox";
  if (tag === "textarea") return "textbox";
  if (tag === "input") {
    const t = (el.type || "text").toLowerCase();
    if (t === "checkbox" || t === "radio") return t;
    if (/^(submit|button|image|reset)$/.test(t)) return "button";
    if (t === "range") return "slider";
    return "textbox";
  }
  if (/^h[1-6]$/.test(tag)) return "heading";
  if (editable(el)) return "textbox";
  return "generic";
}
function ident(el) { return role(el) + " " + JSON.stringify(accName(el)) + (fieldVis(el) ? "" : " hidden"); }
// The prototype setter reaches React-controlled fields whose instance setter is
// patched. k: the property, value unless given.
function setNativeValue(el, v, k) {
  const V = viewOf(el);
  const P = el.tagName === "TEXTAREA" ? V.HTMLTextAreaElement : el.tagName === "SELECT" ? V.HTMLSelectElement : V.HTMLInputElement;
  const d = Object.getOwnPropertyDescriptor(P.prototype, k = k || "value");
  if (d && d.set) d.set.call(el, v); else el[k] = v;
}
// A form control the form leaves out of its submission: disabled itself or by a fieldset.
function unsent(el) {
  return /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !!(el.disabled || el.closest("fieldset[disabled]"));
}
function unsentOut(el) { return { ok: false, el: ident(el), error: ident(el) + " is disabled; the form will not submit it" }; }
function fire(el, types) { types.forEach(function (t) { el.dispatchEvent(new Event(t, { bubbles: true })); }); }
// -> {el} or {out}, where out is the tool's return value (ref miss or no match).
function resolveEl(a, dflt) {
  if (a.ref) {
    const el = a.rid && a.rid === window.__perch_refsId ? (window.__perch_refs || {})[a.ref] : null;
    return el && el.isConnected && liveDoc(el.ownerDocument) ? { el: el } : { out: { __perch_ref_miss: true, ref: String(a.ref) } };
  }
  const sel = a.selector || dflt;
  if (!sel) return { el: null };
  let el;
  try { el = document.querySelector(sel) || deepAll(sel)[0]; } catch (e) { return { out: { ok: false, error: "bad selector: " + sel } }; }
  return el ? { el: el } : { out: { ok: false, error: "no element for selector " + sel } };
}
function isDisabled(el) { return el.disabled === true || attr(el, "aria-disabled") === "true"; }
const WORD_CH = /[\p{L}\p{N}_]/u;
// How well a pattern names s: 0 the whole name (whole matches the anchored
// pattern), 1 a match that starts and ends on word boundaries, 2 any other
// match, 3 none. re carries the "g" flag.
function nameTier(whole, re, s) {
  if (whole.test(s)) return 0;
  let best = 3;
  re.lastIndex = 0;
  for (let m; (m = re.exec(s)); ) {
    if (!m[0]) { re.lastIndex++; continue; }
    const a = m.index, b = a + m[0].length;
    const cutIn = WORD_CH.test(s[a - 1] || "") && WORD_CH.test(m[0][0]);
    const cutOut = WORD_CH.test(s[b] || "") && WORD_CH.test(m[0][m[0].length - 1]);
    best = Math.min(best, cutIn || cutOut ? 2 : 1);
  }
  return best;
}
`;

// Click targeting, shipped only with the scripts that click or hover by label.
const CLICK_LIB = String.raw`
const CLICKABLE = "button, a[href], [role=button], [role=link], [role=menuitem], [role=tab], [role=checkbox], [role=radio], [role=option], input[type=submit], input[type=button], input[type=reset], summary";
// The form control holding el when it is natively disabled: browsers drop clicks on it
// and its descendants. A disabled fieldset spares its first legend's controls; the
// walk covers engines whose :disabled skips fieldset inheritance.
function inertCtl(el) {
  const c = el.closest("button, input, select, textarea");
  if (!c) return null;
  try { if (c.disabled || c.matches(":disabled")) return c; } catch (e) {}
  for (let f = c.closest("fieldset[disabled]"); f; f = f.parentElement && f.parentElement.closest("fieldset[disabled]")) {
    const lg = Array.prototype.find.call(f.children, function (k) { return k.tagName === "LEGEND"; });
    if (!(lg && lg.contains(c))) return c;
  }
  return null;
}
function inertOut(c) { return { ok: false, el: ident(c), error: ident(c) + " is disabled; nothing was clicked" }; }
// The one control whose accessible name (or button value) best fits a.label_pattern:
// enabled and visible ones first, then by nameTier. A tie refuses rather than guess.
function clickableByLabel(a) {
  const whole = new RegExp("^(?:" + a.label_pattern + ")$", "i"), re = new RegExp(a.label_pattern, "gi");
  const tierOf = function (el) {
    const t = nameTier(whole, re, accName(el));
    return t && el.tagName === "INPUT" && el.value ? Math.min(t, nameTier(whole, re, clip(el.value, 120))) : t;
  };
  const rank = function (pool) {
    let tier = 3, hits = [];
    pool.forEach(function (el) {
      const t = tierOf(el);
      if (t < tier) { tier = t; hits = [el]; } else if (t === tier && t < 3) hits.push(el);
    });
    // A control inside another hit (a button in a link) is the same target.
    return hits.filter(function (el) { return !hits.some(function (o) { return o !== el && el.contains(o); }); });
  };
  const pat = "/" + a.label_pattern + "/i";
  let all = Array.from(document.querySelectorAll(CLICKABLE)), hits = [];
  for (let pass = 0; pass < 2 && !hits.length; pass++) {
    // Open shadow roots only when the light DOM has no enabled match.
    if (pass) all = deepAll(CLICKABLE);
    const on = all.filter(function (el) { return !isDisabled(el); });
    hits = rank(on.filter(vis));
    if (!hits.length) hits = rank(on);
  }
  if (hits.length === 1) return { el: hits[0] };
  if (hits.length > 1) return { out: { ok: false, error: "ambiguous: " + pat + " names " + hits.length + " controls equally; narrow it, or use a selector or ref", candidates: hits.slice(0, 8).map(ident) } };
  const off = rank(all.filter(isDisabled));
  if (off.length) return { out: { ok: false, error: pat + " matches only disabled: " + off.slice(0, 3).map(ident).join(", ") } };
  const names = [];
  all.filter(function (el) { return vis(el) && !isDisabled(el); }).forEach(function (el) { const n = accName(el); if (n && names.indexOf(n) < 0 && names.length < 8) names.push(n); });
  return { out: { ok: false, error: "no button or link matched " + pat, names: names } };
}
function resolveClick(a) { return a.label_pattern ? clickableByLabel(a) : resolveEl(a); }
`;
const TABBABLE_LIB = String.raw`
// Sequential focus order, approximated as DOM order of visible focusables.
function tabbables() {
  return Array.prototype.filter.call(document.querySelectorAll("a[href], button, input, select, textarea, summary, [tabindex], [contenteditable]"), function (n) {
    return n.tabIndex >= 0 && !n.disabled && n.type !== "hidden" && vis(n);
  });
}
`;

const SELECT_LIB = String.raw`
// Curly quotes and dashes fold to ASCII, so typed text matches typographic options.
const norm = function (s) { return clip(s, 1e9).replace(/[\u2018\u2019\u02bc]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2010-\u2015]/g, "-").toLowerCase(); };
// Accents fold away for comparison only, so "Cordoba" matches "Córdoba".
const fold = function (s) { return String(s || "").normalize("NFD").replace(/\p{M}+/gu, ""); };
const wordsOf = function (s) { return String(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean); };
const reEsc = function (s) { return s.replace(/[.*+?^$(){}|[\]\\/]/g, "\\$&"); };
// Each of want's items equals one of have's, in the same order.
function inOrder(have, want) {
  let i = 0;
  for (const w of want) {
    while (i < have.length && have[i] !== w) i++;
    if (i++ >= have.length) return false;
  }
  return want.length > 0;
}
// A folded text's comma parts as places: a part PLACES names (pageScript's map
// of the place names in this call's args to "#" and their group) is its group,
// else itself; dots and a leading "the" never count ("U.S." is "us").
function placesOf(t) {
  return t.split(",").map(function (p) {
    p = p.replace(/\.|^ *(the )?| +$/g, "");
    return typeof PLACES == "object" && PLACES[p] || p;
  });
}
// A radio group as results name it.
function groupId(g) { return "radiogroup " + JSON.stringify(clip(g.q, 80)); }
// The best tier's hits: exact text, then a whole-word hit, then a word prefix,
// then every typed word whole and in order; never mid-word. -> {hits, exact}
function matchTier(list, key, want) {
  want = fold(want);
  if (!want) return { hits: [], exact: false };
  const esc = reEsc(want), ws = wordsOf(want);
  const word = new RegExp("(?:^|[^\\p{L}\\p{N}])" + esc + "(?:$|[^\\p{L}\\p{N}])", "u");
  const pre = new RegExp("(?:^|[^\\p{L}\\p{N}])" + esc, "u");
  const tiers = [function (t) { return t === want; }, function (t) { return word.test(t); }, function (t) { return pre.test(t); },
    function (t) { return inOrder(wordsOf(t), ws); }, function (t) { return inOrder(placesOf(t), placesOf(want)); }];
  const keys = list.map(function (x) { return fold(key(x)); });
  for (let i = 0; i < tiers.length; i++) {
    const hits = list.filter(function (x, j) { return tiers[i](keys[j]); });
    if (hits.length) return { hits: hits, exact: i === 0 };
  }
  return { hits: [], exact: false };
}
// -> {el} (the select or combobox), {group} (a radio group, only when groups,
// a function listing them, is given) or {out}. A select and a radio group both
// matching, or two radio groups, is ambiguous; among selects the first wins.
function findCtl(a, groups, only) {
  if (a.ref || a.selector) {
    const r = resolveEl(a);
    const g = r.el && groups && (r.el.closest(RADIO_OPT) || r.el.querySelector(RADIO_OPT)) && groupOf(r.el, groups());
    return g ? { group: g } : r;
  }
  const re = new RegExp(a.label_pattern, "i");
  const cands = Array.from(document.querySelectorAll("select, [role=combobox], [aria-haspopup=listbox], [aria-haspopup=dialog], [role=listbox]"));
  // ctlNamed ships only with select's own scripts (SELECT_PICK_LIB).
  const hit = typeof ctlNamed == "function" ? function (el) { return ctlNamed(re, el); } : function (el) { return re.test(labelText(el)) || re.test(hintText(el)); };
  const el = cands.filter(vis).find(hit) || cands.find(hit);
  const gs = groups ? groups().filter(function (g) { return re.test(g.q); }) : [];
  const shownGs = gs.filter(function (g) { return g.shown; });
  const anyShown = (el && vis(el)) || shownGs.length > 0;
  const sel = el && (!anyShown || vis(el)) ? el : null;
  const pool = anyShown ? shownGs : gs;
  if ((sel ? 1 : 0) + pool.length > 1) {
    const c = (sel ? [ident(sel)] : []).concat(pool.map(groupId));
    return { out: { ok: false, ambiguous: true, error: "several controls matched /" + a.label_pattern + "/i; give a more specific label_pattern", candidates: c.slice(0, 30) } };
  }
  if (sel) return { el: sel };
  if (pool.length) return { group: pool[0] };
  const out = { ok: false, error: "no " + (groups ? "select, combobox or radio group" : "select/combobox") + " matched /" + a.label_pattern + "/i" };
  if (only) out.absent = true;
  return { out: out };
}
// The first 30 options' texts, for a miss's candidates.
function optTexts(os) { return os.slice(0, 30).map(function (o) { return clip(o.text, 60); }); }
function nativeOf(ctl) { return ctl.tagName === "SELECT" ? ctl : (ctl.querySelector && ctl.querySelector("select")) || null; }
// text may be an ordered preference list: a missing or disabled one moves on to
// the next, a tie stops there, and when all miss the first one's error says so.
function pickNative(nat, text) {
  if (unsent(nat)) return unsentOut(nat);
  const prefs = Array.isArray(text) ? text : [text];
  const opts = Array.from(nat.options);
  let first = null;
  for (let i = 0; i < prefs.length; i++) {
    const m = nativeMatch(nat, opts, prefs[i]);
    if (m.opt) return setNative(nat, opts, m.opt, i);
    if (m.out.ambiguous) { if (i) m.out.pref = i; return m.out; }
    if (!first) first = m.out;
  }
  if (Array.isArray(text)) {
    first.tried = prefs;
    if (!first.candidates) first.candidates = optTexts(opts);
  }
  return first;
}
// -> {opt} or {out}: the one enabled option text names, else why not.
function nativeMatch(nat, opts, text) {
  const w = norm(text);
  const on = function (o) { return !o.disabled && !(o.parentElement && o.parentElement.tagName === "OPTGROUP" && o.parentElement.disabled); };
  // Matching runs over every option so a disabled best match is named, never
  // traded for a weaker enabled one; an enabled twin of equal rank still wins.
  const offOut = function (hits) {
    return { ok: false, el: ident(nat), error: "option " + JSON.stringify(clip(hits[0].text, 60)) + " is disabled in " + ident(nat) + "; the form will not submit it",
      disabled: optTexts(hits).slice(0, 5) };
  };
  const byValue = w ? opts.filter(function (o) { return norm(o.value) === w; }) : [];
  let opt = byValue.filter(on)[0];
  if (!opt && byValue.length) return { out: offOut(byValue) };
  if (!opt) {
    // Several equal hits short of exact are a tie, never settled by length or
    // order; of exact ones (equal once accents fold) the unfolded match goes first.
    const m = matchTier(opts, function (o) { return norm(o.text); }, w);
    const hits = m.hits.filter(on);
    if (m.hits.length && !hits.length) return { out: offOut(m.hits) };
    if (hits.length > 1 && !m.exact) {
      return { out: { ok: false, ambiguous: true, error: "several options matched " + JSON.stringify(String(text)) + " equally; give a more specific text",
        candidates: optTexts(hits) } };
    }
    opt = hits.find(function (o) { return norm(o.text) === w; }) || hits[0];
  }
  return opt ? { opt: opt } : { out: { ok: false, error: "no matching option", candidates: optTexts(opts) } };
}
function setNative(nat, opts, opt, pref) {
  const prior = nat.selectedIndex;
  // Setting .value selects the first option holding it, so a later twin goes by index.
  if (opts.some(function (o) { return o.index < opt.index && o.value === opt.value; })) setNativeValue(nat, opt.index, "selectedIndex");
  else setNativeValue(nat, opt.value);
  fire(nat, ["input", "change"]);
  const shown = nat.options[nat.selectedIndex];
  const ok = { ok: true, selected: clip(opt.text, 80), el: ident(nat) };
  if (pref) ok.pref = pref;
  if (shown === opt) return ok;
  const kept = clip(shown ? shown.text : "", 80);
  return { ok: false, el: ident(nat), kept: kept, error: ident(nat) + " kept " + JSON.stringify(kept) + (nat.selectedIndex === prior
    ? " instead of " + JSON.stringify(clip(opt.text, 60)) + "; the page reverted the pick" : "; the page changed the pick to another option") };
}
`;

// Whether window[slot] is this call's, by the args every phase of a call passes
// alike: <p>Now is the state, <p>Lost {lost, tok} when it is another call's.
const ownLib = (p, slot, args) => String.raw`
const ${p}Key = JSON.stringify([A.ref, A.selector, A.label_pattern, ${args}]);
const ${p}Now = window.${slot};
const ${p}Lost = ${p}Now && ${p}Now.key !== ${p}Key ? { lost: true, tok: ${p}Now.tok } : null;
`;

// select's own phases, not typeahead's: whether window.__perch_select is this
// call's. Another perch server's select on this tab may have replaced it, and a
// phase must not press, type or Escape on a state made under other args.
const SELECT_OWN_LIB = String.raw`
// Where a custom control's choice shows (box) and the lists it names (named).
// react-select v5 puts role=combobox on an inner <input> that it empties after a
// pick, so its surrounding control (wrap) is read instead. A bare input's parent
// is its box only when it is the control's alone: body or html, a parent holding
// the list the input names, or one holding two or more other fields is the
// page's, and taking it would count every list and open menu there as the
// control's own, and its text as the pick. Such an input is its own box.
function ctlBox(ctl, input) {
  const wrap = ctl.closest && ctl.closest('.select__control, [class*="-control"], [class*="__control"]');
  const named = [ctl, input].filter(Boolean).map(function (e) { return idNear(attr(e, "aria-controls"), e); }).filter(Boolean);
  const up = ctl.parentElement;
  const pageLevel = function (p) {
    if (/^(BODY|HTML)$/.test(p.tagName) || named.some(function (l) { return p.contains(l); })) return true;
    return Array.prototype.filter.call(p.querySelectorAll("input:not([type=hidden]), select, textarea"), function (x) { return x !== ctl && x !== input; }).length >= 2;
  };
  return { wrap: wrap, named: named, box: wrap || (ctl.tagName === "INPUT" && up && !pageLevel(up) ? up : ctl) };
}
// In select scripts textOf reads a node whose own text is blank through
// slots and shadow roots (flatText).
const lightText = textOf;
textOf = function (n) { const t = lightText(n); return t.trim() ? t : flatText(n) || t; };
` + ownLib("sel", "__perch_select", "A.text, !!A.trusted");

// The same for fill's typeahead state, keyed as fillOne's taKey.
const TA_OWN_LIB = ownLib("ta", "__perch_ta", "A.text, !!A.trusted");

// An owner token: a per-document counter plus a random suffix, made in the page
// so no per-call value enters script source.
const TOK_LIB = String.raw`
function rbTok() {
  window.__perch_tok_n = (window.__perch_tok_n | 0) + 1;
  return window.__perch_tok_n + "." + Math.random().toString(36).slice(2, 10);
}
`;

// What select's picker steps use beyond the matching that fill_fields shares.
const SELECT_PICK_LIB = String.raw`
// Ties go to the shortest.
function bestMatch(list, key, want) {
  const hits = matchTier(list, key, want).hits;
  return hits.length ? hits.sort(function (a, b) { return key(a).length - key(b).length; })[0] : null;
}
// What the box shows as a whole, or "" while it shows a placeholder.
function shownWhole(box) { return !box || box.tagName === "INPUT" || box.querySelector("[class*=placeholder], [data-placeholder]") ? "" : norm(textOf(box)); }
// fill may pass an ordered preference list; the first is the one typed as a filter.
const wantL = Array.isArray(A.text) ? A.text.map(norm) : [norm(A.text)];
const wantN = wantL[0];
const wantT = String(Array.isArray(A.text) ? A.text[0] : A.text);
const OPT = "[role=option], [cmdk-item]";
// A react-select style shell: the nearest ancestor, at most 6 up, holding the
// control's live region; a pick's value lands in its hidden inputs.
function shellOf(s) {
  for (let p = s.ctl.parentElement, k = 0; p && k < 6; p = p.parentElement, k++) if (p.querySelector("[role=log]")) return p;
  return null;
}
function shellHid(s) {
  const sh = shellOf(s), h = sh ? Array.from(sh.querySelectorAll("input[type=hidden]")) : [];
  return h.length ? h.map(function (i) { return i.value; }).join("\n") : null;
}
const press = function (el) {
  ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].forEach(function (t) {
    const C = t.indexOf("pointer") === 0 && window.PointerEvent ? PointerEvent : MouseEvent;
    el.dispatchEvent(new C(t, { bubbles: true, cancelable: true, button: 0, buttons: 1, view: window }));
  });
};
// Presses target, then focuses el if the press didn't. A background tab moves
// focus but fires no focus event, and widgets that track focus from that event
// (react-select) then never open, so one is sent when none came.
const pressFocus = function (target, el) {
  const was = document.activeElement;
  let fired = false;
  const on = function () { fired = true; };
  el.addEventListener("focus", on);
  press(target);
  if (document.activeElement !== el && el.focus) el.focus();
  el.removeEventListener("focus", on);
  if (fired || was === el || document.activeElement !== el) return;
  el.dispatchEvent(new FocusEvent("focus"));
  el.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
};
const pressEscape = function (el) { el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true })); };
function mine(s, el) { return [s.ctl, s.input, s.box].some(function (m) { return m && (m === el || m.contains(el) || el.contains(m)); }); }
// cmdk writes data-disabled="false" on enabled items; Radix marks disabled ones with a bare data-disabled.
function optOff(o) { const d = o.getAttribute("data-disabled"); return attr(o, "aria-disabled") === "true" || d === "" || d === "true"; }
// The elements a control shows as chosen, each with its own text (a chip, a value
// span), never a placeholder or an icon.
function shownEls(box) {
  if (!box || box.tagName === "INPUT") return [];
  return [box].concat(Array.from(box.querySelectorAll("*"))).filter(function (el) {
    return !el.closest("svg, [class*=placeholder], [data-placeholder]") && vis(el) && ownText(el);
  });
}
function ownText(el) { return clip(Array.prototype.filter.call(el.childNodes, function (n) { return n.nodeType === 3; }).map(function (n) { return n.nodeValue; }).join(""), 80); }
function shownParts(box) {
  const out = [];
  shownEls(box).forEach(function (el) { const t = ownText(el); if (out.indexOf(t) < 0) out.push(t); });
  return out;
}
function commaParts(t) { return String(t || "").split(/[,;\n]/).map(function (x) { return norm(x); }).filter(Boolean); }
// A class word (split at -, _ and camelCase) naming a chip: badge, chip, tag, multi-value.
function chipLike(el) {
  return String(el.className && el.className.baseVal != null ? el.className.baseVal : el.className || "").split(/\s+/).some(function (c) {
    const w = c.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[-_ ]+/);
    return w.some(function (x) { return /^(badge|chip|tag)$/.test(x); }) || w.join(" ").indexOf("multi value") >= 0;
  });
}
// Two or more value elements that are chips, or alike in tag and class under one
// parent; a label (text ending in ":", or the control's own label) is no value.
function multiBox(box, label) {
  if (!box || box.tagName === "INPUT") return false;
  const vals = shownEls(box).filter(function (el) { const t = norm(ownText(el)); return el !== box && !/:$/.test(t) && t !== norm(label); });
  if (vals.filter(chipLike).length > 1) return true;
  const seen = new Map();
  return vals.some(function (el) {
    const k = el.tagName + "." + el.className;
    const sibs = seen.get(el.parentElement) || [];
    if (sibs.indexOf(k) >= 0) return true;
    sibs.push(k); seen.set(el.parentElement, sibs);
    return false;
  });
}
function isMulti(s, opt) {
  return !!(s.multiBox || attr(s.ctl, "aria-multiselectable") === "true" || (opt && opt.closest("[aria-multiselectable=true]")) ||
    linkedLists(s).some(function (m) { return attr(m, "aria-multiselectable") === "true"; }));
}
// A picked item that already shows as chosen; pressing it again would toggle it off.
// A multi-select shows each choice apart; a single one shows the whole value.
function chosenAlready(s, opt, key) {
  if (attr(opt, "aria-checked") === "true" || attr(opt, "data-state") === "checked") return true;
  if (!s.multi) return (!!s.whole && s.whole === key) || (s.shown || []).some(function (t) { return norm(t) === key; });
  return (s.shown || []).some(function (t) { return norm(t) === key; }) || commaParts(s.whole).indexOf(key) >= 0;
}
// A list still loading, visible on or inside one of roots: aria-busy, a
// progressbar, a loading or spinner class, a Tailwind animate-spin or
// animate-pulse class word, text starting Loading/Searching/Fetching (an
// aria-live region's whole text too), or a role=status that is neither a
// no-results notice nor a live count ("3 results available"). A status asking
// for more characters counts as loading, since a debounced search may still
// replace it. Only elements that can carry a signal are queried, since a root
// may be a whole dialog.
const NONE_SAID = /^(no (results?|options?|match(es|ing)?|items?|suggestions?)|nothing (found|matche[sd])|0 (results?|options?|matches|items?)|not found)\b/i;
// A shown notice in one of roots that the list has nothing for the text.
function noneIn(roots) {
  return roots.some(function (r) {
    if (!r || !r.isConnected || !NONE_SAID.test(norm(r.textContent))) return false;
    const w = document.createTreeWalker(r, 4);
    for (let n = w.nextNode(); n; n = w.nextNode()) if (NONE_SAID.test(norm(n.nodeValue)) && vis(n.parentElement)) return true;
    return false;
  });
}
function loadingIn(roots) {
  const none = NONE_SAID;
  const count = /^\d+ (results?|options?|suggestions?|items?) (are )?available\b/i, word = /^(loading|searching|fetching)\b/i;
  const SIGNS = "[aria-busy=true], [role=progressbar], [role=status], [aria-live], [class*=load], [class*=spin], [class*=animate-]";
  const busy = function (e) {
    const cls = String(e.className && e.className.baseVal != null ? e.className.baseVal : e.className || "");
    const st = attr(e, "role") === "status" ? norm(textOf(e)) : "";
    return (attr(e, "aria-busy") === "true" || attr(e, "role") === "progressbar" || (st && !none.test(st) && !count.test(st)) ||
      /loading|spinner/i.test(cls) || cls.split(/\s+/).some(function (c) { return /^animate-(spin|pulse)$/.test(c.split(":").pop()); }) ||
      (e.hasAttribute("aria-live") && word.test(norm(textOf(e))))) && vis(e);
  };
  const said = function (r) {
    if (!/loading|searching|fetching/i.test(r.textContent)) return false;
    const w = document.createTreeWalker(r, 4);
    for (let n = w.nextNode(); n; n = w.nextNode()) if (word.test(norm(n.nodeValue)) && vis(n.parentElement)) return true;
    return false;
  };
  return roots.some(function (r) {
    return !!r && r.isConnected && ((r.matches && r.matches(SIGNS) && busy(r)) || Array.prototype.some.call(r.querySelectorAll(SIGNS), busy) || said(r));
  });
}
// Whether re names a select's control: its label or hint, each aria-labelledby
// part alone (MUI names its select "<label> <value>"), or, unlabeled, the text
// laid out before it (a <label> not linked by for).
function ctlNamed(re, el) {
  const own = labelText(el), parts = attr(el, "aria-labelledby").split(/\s+/).map(function (id) {
    const r = el.getRootNode(), t = id && (r.getElementById ? r : document).getElementById(id);
    return t && !el.contains(t) ? textOf(t) : "";
  });
  return [own, hintText(el), own ? "" : nearText(el)].concat(parts).some(function (s) { return !!s && re.test(s); });
}
// A loading row in a popup anywhere on the page, for a control that declares a
// list: one portaled to the body shows it before the listbox it names exists.
function popLoading(el) {
  if (!el || !(attr(el, "aria-controls") || attr(el, "aria-owns") || attr(el, "aria-haspopup") || attr(el, "aria-autocomplete") || attr(el, "aria-expanded"))) return false;
  const host = "[role=presentation], [role=listbox], [role=dialog], [role=tooltip], [class*=popper], [class*=popover], [class*=dropdown], [class*=menu], [class*=autocomplete], [class*=suggest]";
  return Array.prototype.some.call(document.querySelectorAll("[aria-busy=true], [role=progressbar], [class*=loading], [class*=Loading], [class*=spinner]"), function (e) {
    return !e.closest("[role=option]") && !!e.closest(host) && vis(e);
  });
}
// Still open: the control says so, or its own list still shows options.
function stillOpen(s) {
  return [s.ctl, s.input].some(function (e) { return attr(e, "aria-expanded") === "true"; }) || ownOptions(s).length > 0;
}
// Escape inside the open popup, where its own key handler listens (a document-level
// one hears it too): the focused element there, else its search box, else the control.
// A control inside a modal is the exception: the dialog's own Escape handler, on
// the dialog or the document, may close the whole dialog, form and all. There the
// popup closes by a second press on what select pressed to open it (a toggle), else
// by Escape on the popup's own list or focused element when that sits outside the
// dialog, and never by Escape inside it. A dialog that closed anyway sets s.dlgGone,
// which the refusal reports (dialogClosed: true).
function escapeOwn(s) {
  const a = document.activeElement, m = modalOf(s);
  if (!m) return pressEscape(inPop(s, a) ? a : s.filter && s.filter.isConnected ? s.filter : s.input || s.ctl);
  const said = function () { return [s.ctl, s.input].some(function (e) { return e && attr(e, "aria-expanded") === "true"; }); };
  const saidOpen = said();
  if (s.opened && s.openEl && s.openEl.isConnected) {
    press(s.openEl);
    if (saidOpen ? !said() : !stillOpen(s)) return;
  }
  const opt = ownOptions(s)[0];
  const list = inPop(s, a) ? a : linkedLists(s)[0] || s.pop || (opt && (opt.closest("[role=listbox]") || opt.parentElement));
  if (list && list.isConnected && !m.contains(list)) pressEscape(list);
  if (!modalUp(m)) s.dlgGone = true;
}
// The open modal holding the control, unless it is the control's own popup.
function modalOf(s) {
  const m = modalAt(s.ctl);
  return !m || m === s.pop || linkedLists(s).indexOf(m) >= 0 ? null : m;
}
function modalAt(el) {
  const m = el && el.closest && el.closest("dialog, [aria-modal=true]");
  return m && modalUp(m) ? m : null;
}
function modalUp(m) { return m.isConnected && (m.tagName === "DIALOG" ? m.hasAttribute("open") : attr(m, "aria-modal") === "true") && vis(m); }
function dlgSays(s, o) { if (s.dlgGone) o.dialogClosed = true; return o; }
function inPop(s, a) { return !!a && (linkedLists(s).some(function (m) { return m.contains(a); }) || (!!s.pop && s.pop.contains(a))); }
// A background tab's blur() fires no events, so send them when the page lacks focus.
function taBlur(el) {
  const had = el.ownerDocument.activeElement === el;
  if (had) el.blur();
  if (!had || !el.ownerDocument.hasFocus()) { el.dispatchEvent(new FocusEvent("blur")); el.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); }
}
// A popup select opened that open() still calls open after a refusal's Escape
// (a widget with no Escape handler) is left open, and the refusal says so
// (open: true). A
// refusal changes nothing else: a blur lets a widget commit its first option,
// and a press outside fires every outside-click handler on the page (a drawer
// the form sits in). -> o.
function saysOpen(open, o) {
  if (open()) o.open = true;
  return o;
}
// The lists a control names as its own: aria-controls/aria-owns targets, and
// react-select's listbox, whose id derives from its input id.
function linkedLists(s) {
  let ids = [];
  [s.ctl, s.input, s.box].forEach(function (el) { if (el) ids = ids.concat((attr(el, "aria-controls") + " " + attr(el, "aria-owns")).split(/\s+/)); });
  const rs = s.input && /^(react-select-.+)-input$/.exec(s.input.id);
  if (rs) ids.push(rs[1] + "-listbox");
  return ids.map(function (id, i) { return id && ids.indexOf(id) === i && byIdNear(id, s.input || s.ctl); }).filter(function (m) { return m && !mine(s, m); });
}
// Separate React roots can repeat an id; take the copy that shares the deepest
// ancestor with the control. A control in a shadow root names ids in that root.
function byIdNear(id, near) {
  if (near && near.getRootNode && near.getRootNode() !== document) return idNear(id, near);
  let all;
  try { all = document.querySelectorAll(typeof CSS !== "undefined" && CSS.escape ? "#" + CSS.escape(id) : '[id="' + id.replace(/["\\]/g, "\\$&") + '"]'); }
  catch (e) { all = Array.prototype.filter.call(document.querySelectorAll("[id]"), function (m) { return m.id === id; }); }
  if (all.length < 2 || !near) return document.getElementById(id);
  let best = null, depth = -1;
  Array.prototype.forEach.call(all, function (m) {
    let a = m.parentElement, d = 0;
    while (a && !a.contains(near)) a = a.parentElement;
    for (let p = a; p; p = p.parentElement) d++;
    if (d > depth) { depth = d; best = m; }
  });
  return best;
}
// The element with this id in near's own tree (a shadow root's), else in each
// enclosing host's tree out to the document: a web component's input may name
// a list its outer component renders.
function idNear(id, near) {
  if (!id) return null;
  for (let r = near && near.getRootNode ? near.getRootNode() : document; r && r !== document; r = r.host && r.host.getRootNode()) {
    const m = r.getElementById && r.getElementById(id);
    if (m) return m;
  }
  return document.getElementById(id);
}
// The text a node shows through slots and open shadow roots, which innerText
// and textContent leave out (a web component's option or trigger), image alt
// text included as an accessible name reads it.
function flatText(n) {
  if (!n || n.nodeType !== 1 || !shadowy(n)) return "";
  let s = "", k = 0;
  (function walk(x) {
    if (++k > 3000) return;
    if (x.nodeType === 3) { s += x.nodeValue; return; }
    if (x.nodeType === 1) {
      if (/^(STYLE|SCRIPT|TEMPLATE)$/.test(x.tagName) || x.hidden) return;
      const cs = getComputedStyle(x);
      if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") return;
      if (x.tagName === "IMG") { s += " " + attr(x, "alt") + " "; return; }
    }
    const a = x.tagName === "SLOT" ? x.assignedNodes({ flatten: true }) : [];
    Array.prototype.forEach.call(a.length ? a : (x.shadowRoot || x).childNodes, walk);
    if (/^(DIV|P|LI|TD|BR)$/.test(x.tagName)) s += " ";
  })(n);
  return s.replace(/\s+/g, " ").trim();
}
// Whether a list may render its options through slots or shadow roots.
function shadowy(r) { return !!(r.shadowRoot || r.querySelector("slot") || Array.prototype.some.call(r.children, function (c) { return c.shadowRoot; })); }
// A node's textContent, else, when that is blank, its flatText.
function tcOf(n) { const t = n.textContent; return t.trim() ? t : flatText(n) || t; }
// Matches of sel below root in the rendered tree: through open shadow roots and
// into whatever each slot shows (a web component's options, slotted into its list).
function flatAll(sel, root) {
  const out = [];
  (function walk(x) {
    const a = x.tagName === "SLOT" ? x.assignedElements({ flatten: true }) : [];
    Array.prototype.forEach.call(a.length ? a : (x.shadowRoot || x).children, function (c) { if (c.matches(sel)) out.push(c); walk(c); });
  })(root);
  return out;
}
// The control's own options: its linked lists, else a list beside it in a wrapper
// that holds no other control, else options that appeared after select opened it.
// Never the rest of the page. Sets s.filter to a search box inside a linked popup.
function ownOptions(s) {
  const within = function (root) {
    const o = Array.from(root.querySelectorAll(OPT));
    return (o.length || !shadowy(root) ? o : flatAll(OPT, root)).filter(vis);
  };
  if (attr(s.ctl, "role") === "listbox") return within(s.ctl);
  const lists = linkedLists(s);
  if (lists.length) {
    const opts = lists.reduce(function (out, m) { return out.concat(m.matches(OPT) ? [m] : within(m)); }, []);
    lists.forEach(function (m) { if (!s.input && !s.filter) s.filter = popSearch(m, lists, opts); });
    return opts;
  }
  // react-select's options: by id from its input's, then (v3 gives them no
  // role) by its class prefix inside the control's own container.
  const rs = s.input && /^(react-select-.+)-input$/.exec(s.input.id);
  if (rs) {
    const byId = Array.from(document.querySelectorAll('[id^="' + rs[1] + '-option-"]')).filter(vis);
    if (byId.length) return byId;
  }
  const rc = s.ctl.closest && s.ctl.closest("[class*=__control]"), pre = rc && /(?:^|\s)([\w-]+)__control(?:\s|$)/.exec(rc.className);
  if (pre && rc.parentElement) {
    const byCls = Array.from(rc.parentElement.querySelectorAll("." + pre[1] + "__option")).filter(vis);
    if (byCls.length) return byCls;
  }
  for (let p = s.box.parentElement, i = 0; p && p !== document.body && i < 3; p = p.parentElement, i++) {
    const others = Array.from(p.querySelectorAll("select, input:not([type=hidden]), [role=combobox], [aria-haspopup]")).some(function (c) { return !mine(s, c) && !c.closest(OPT); });
    if (others) break;
    const o = within(p).filter(function (x) { return !mine(s, x); });
    if (o.length) return o;
  }
  if (!s.opened) return [];
  const fresh = within(document).filter(function (o) { return s.before.indexOf(o) < 0; });
  if (fresh.length && !s.pop) s.pop = fresh[0].closest("[data-radix-popper-content-wrapper], [cmdk-root], [role=dialog]");
  if (s.pop && !s.input && !s.filter) s.filter = popSearch(s.pop, [], fresh);
  return fresh.length ? fresh : btnPop(s);
}
// A plain button that opened a search box with plain buttons beside it (no
// roles anywhere): the box's nearest wrapper, at most 3 up and apart from the
// control, holding two or more buttons and no other field. Its buttons are the
// options, and the box filters them.
function btnPop(s) {
  if (!/^(BUTTON|A)$/.test(s.ctl.tagName) && attr(s.ctl, "role") !== "button") return [];
  if (!s.btnRoot || !s.btnRoot.isConnected) {
    s.btnRoot = null;
    const boxes = Array.from(document.querySelectorAll("input")).filter(function (i) {
      return /^(text|search)$/.test(i.type) && vis(i) && (s.beforeIn || []).indexOf(i) < 0 && !mine(s, i);
    });
    boxes.some(function (b) {
      for (let p = b.parentElement, k = 0; p && p !== document.body && k < 3 && !p.contains(s.ctl); p = p.parentElement, k++) {
        if (Array.from(p.querySelectorAll("input, select, textarea")).some(function (f) { return f !== b && vis(f); })) return false;
        if (btnsIn(p).length >= 2) { s.btnRoot = p; s.btnBox = b; return true; }
      }
      return false;
    });
    if (!s.btnRoot) return [];
  }
  if (!s.pop) s.pop = s.btnRoot;
  if (!s.input && !s.filter) s.filter = s.btnBox;
  return btnsIn(s.btnRoot);
}
function btnsIn(root) { return Array.from(root.querySelectorAll("button, [role=button]")).filter(function (b) { return vis(b) && textOf(b).trim(); }); }
// A popup's own search box, empty: cmdk's, one inside a Radix popper or cmdk root,
// or a combobox/searchbox naming the list select picks from (one of lists, or one
// holding opts). Never another field of a form.
function popSearch(root, lists, opts) {
  return Array.from(root.querySelectorAll("input")).find(function (i) {
    if (i.value || !vis(i)) return false;
    if (i.matches("[cmdk-input]") || i.closest("[data-radix-popper-content-wrapper], [cmdk-root]")) return true;
    if (!/^(combobox|searchbox)$/.test(attr(i, "role"))) return false;
    return attr(i, "aria-controls").split(/\s+/).some(function (id) {
      const m = id && document.getElementById(id);
      return m && (lists.indexOf(m) >= 0 || opts.some(function (o) { return m === o || m.contains(o); }));
    });
  }) || null;
}
`;

// Sets a checkbox, radio, or ARIA checkbox/radio/switch to a state through
// el.click(), so page handlers (React's included) run as for a user click.
const CHECK_LIB = String.raw`
const CHECKABLE = "input[type=checkbox], input[type=radio], [role=checkbox], [role=radio], [role=switch], [role=menuitemcheckbox]";
// A box wholly above or left of the document that no visible, on-page label
// names (an sr-only input sits off-page under a label people see), or one
// trapLike flags. honeypot() leaves checkboxes and radios to this.
function offDoc(el) {
  const r = el.getBoundingClientRect(), v = viewOf(el);
  return !!(r.width || r.height) && (r.right + (v.scrollX || 0) <= 0 || r.bottom + (v.scrollY || 0) <= 0);
}
function checkTrap(el) {
  if (trapLike(el)) return true;
  if (!offDoc(el)) return false;
  return !labelsOf(el).some(labelSeen);
}
// A checkbox or radio hidden under a visible, on-page <label> it names: a styled
// box (display:none input, the label draws it), clicked like a shown one.
// Never an untabbable or aria-hidden input, nor one whose label is hidden,
// off-page, shrunk or clipped to a pixel, or under an ancestor faded to 0.
function labelSeen(l) {
  if (!vis(l) || offDoc(l) || l.closest("[aria-hidden=true]")) return false;
  const r = l.getBoundingClientRect();
  if (r.width <= 1 || r.height <= 1 || pxClip(l)) return false;
  for (let p = l.parentElement, i = 0; p && i < 4; p = p.parentElement, i++) if (getComputedStyle(p).opacity === "0") return false;
  return true;
}
function labelShown(el) {
  if (el.tagName !== "INPUT" || !/^(checkbox|radio)$/i.test(el.type || "") || untabbable(el) || el.closest("[aria-hidden=true]")) return false;
  return Array.from(el.labels || []).some(labelSeen);
}
// Best-named boxes for a.label_pattern: nameTier over accName, then over the
// hint one tier group lower; a box wrapping another hit is that same hit.
function checkByLabel(a, only) {
  const pat = "/" + a.label_pattern + "/i";
  const whole = new RegExp("^(?:" + a.label_pattern + ")$", "i"), re = new RegExp(a.label_pattern, "gi");
  const tierOf = function (x) {
    const t = nameTier(whole, re, accName(x));
    if (t < 3) return t;
    const h = hintText(x);
    return h ? 3 + nameTier(whole, re, h) : 6;
  };
  const rank = function (pool) {
    let tier = 6, hits = [];
    pool.forEach(function (x) { const t = tierOf(x); if (t < tier) { tier = t; hits = [x]; } else if (t === tier && t < 6) hits.push(x); });
    return hits.filter(function (x) { return !hits.some(function (o) { return o !== x && x.contains(o); }); });
  };
  const all = Array.from(document.querySelectorAll(CHECKABLE));
  const real = all.filter(function (x) { return !checkTrap(x); });
  const shown = rank(real.filter(function (x) { return fieldVis(x) || labelShown(x); }));
  if (shown.length === 1) return { el: shown[0] };
  if (shown.length > 1) {
    const candidates = shown.slice(0, 8).map(ident);
    return { out: only ? { ok: true, skipped: "ambiguous", candidates: candidates } : { ok: false, ambiguous: true, error: "several checkboxes/radios matched " + pat + " equally; narrow it, or use a selector or ref", candidates: candidates } };
  }
  const hidden = rank(real)[0], trap = rank(all.filter(checkTrap))[0];
  if (only) return { out: !hidden && trap ? { ok: true, skipped: "trap", el: ident(trap) } : { ok: true, skipped: "absent" } };
  if (hidden) { const id = ident(hidden); return { out: { ok: false, el: id, error: id + " matched " + pat + " but is hidden; use ref or selector if it is the one" } }; }
  if (trap) { const id = ident(trap); return { out: { ok: false, el: id, error: id + " matched " + pat + " but it looks like a bot trap; leave it unchecked" } }; }
  return { out: { ok: false, error: "no checkbox/radio matched " + pat } };
}
// The radios in el's group: same-name inputs of its form, else its radiogroup's.
function radioMates(el) {
  if (el.tagName !== "INPUT") {
    const g = el.closest("[role=radiogroup]");
    return g ? Array.from(g.querySelectorAll("[role=radio]")) : [el];
  }
  if (!el.name) return [el];
  return Array.from((el.form || el.ownerDocument).querySelectorAll("input[type=radio]")).filter(function (x) { return x.name === el.name && x.form === el.form; });
}
// A click as a person's lands: a role=radio or role=checkbox box holding a
// <label> for its own input gets it on that label, which activates the input
// its framework listens to; a click on the box itself may reach no handler.
function boxClick(el) {
  const l = el.tagName !== "INPUT" && attr(el, "role") === "radio" && el.querySelector("label"), c = l && (l.control || l.querySelector("input"));
  (c && el.contains(c) ? l : el).click();
}
// onLand(el, was, prev) hears of a box that ends in the wanted state, whether
// it was already on, and for a radio the one of its group that was on before.
// onPend(el, ok) hears of a click that changed nothing yet: a React 18 page
// renders it in a microtask after this script returns, so a later page call
// may still find it landed and answer ok instead.
function checkOne(a, only, onLand, onPend) {
  const r = a.ref || a.selector ? resolveEl(a) : checkByLabel(a, only);
  if (r.out) return r.out;
  const el = r.el;
  if (!el.matches(CHECKABLE)) return { ok: false, error: ident(el) + " is not a checkbox or radio" };
  if (isDisabled(el) || el.closest("fieldset[disabled]")) return only ? { ok: true, kind: "check", el: ident(el), skipped: "disabled" } : Object.assign({ ok: false, kind: "check" }, unsentOut(el));
  const want = !!a.checked, was = isOn(el);
  const prev = onLand && role(el) === "radio" ? radioMates(el).filter(isOn)[0] || null : null;
  const out = { ok: true, kind: "check", el: ident(el), checked: want };
  if (was !== want) {
    if (!want && role(el) === "radio") return { ok: false, kind: "check", el: out.el, error: "a radio can't be unchecked; check another option" };
    boxClick(el);
    if (isOn(el) !== want) {
      if (onPend) onPend(el, out);
      return { ok: false, kind: "check", el: out.el, error: "state did not change after click", checked: isOn(el) };
    }
  }
  if (onLand) onLand(el, was, prev);
  return out;
}
// Radio groups, each asked by a question: a [role=radiogroup] (its accessible
// name), else a same-name radio set in one form (a fieldset legend or an
// aria-label(ledby) on an ancestor holding no other group's radios, else the
// nearest question text before it that is neither a control nor an option).
const RADIO_OPT = "input[type=radio], [role=radio]";
function radioGroups() {
  const out = [], taken = new Set(), sets = [];
  const outermost = function (opts) { return opts.filter(function (o) { return !opts.some(function (p) { return p !== o && p.contains(o); }); }); };
  Array.from(document.querySelectorAll("[role=radiogroup]")).forEach(function (box) {
    const opts = outermost(Array.from(box.querySelectorAll(RADIO_OPT)).filter(function (o) { return !taken.has(o); }));
    box.querySelectorAll(RADIO_OPT).forEach(function (o) { taken.add(o); });
    if (opts.length) out.push(radioGroup(box, opts));
  });
  Array.from(document.querySelectorAll("input[type=radio]")).forEach(function (r) {
    if (taken.has(r)) return;
    const scope = r.name ? r.form || document : r.closest("fieldset") || r;
    let s = sets.find(function (x) { return x.name === r.name && x.scope === scope; });
    if (!s) sets.push(s = { name: r.name, scope: scope, opts: [] });
    s.opts.push(r);
  });
  sets.forEach(function (s) {
    let box = s.opts[0].parentElement;
    while (box && !s.opts.every(function (o) { return box.contains(o); })) box = box.parentElement;
    out.push(radioGroup(box || document.body, s.opts));
  });
  return out;
}
function radioGroup(box, opts) {
  const names = opts.map(optName);
  const shown = opts.some(function (o) { return vis(o) || labelsOf(o).some(vis); });
  return { box: box, opts: opts, names: names, shown: shown, q: groupQuestion(box, opts) };
}
function optName(o) {
  if (o.tagName !== "INPUT") return accName(o);
  const l = labelText(o);
  if (l) return l;
  const n = o.nextSibling;
  const t = !n ? "" : n.nodeType === 3 ? n.nodeValue : n.nodeType === 1 && !n.matches(FIELD_CTL) && !n.querySelector(FIELD_CTL) ? textOf(n) : "";
  return clip(t || o.value, 120);
}
function groupQuestion(box, opts) {
  const others = function (n) { return Array.from(n.querySelectorAll(RADIO_OPT)).some(function (r) { return opts.indexOf(r) < 0 && !opts.some(function (o) { return o.contains(r); }); }); };
  for (let n = box, up = 0; n && up < 4 && n !== document.body && !others(n); n = n.parentElement, up++) {
    if (attr(n, "aria-labelledby") || attr(n, "aria-label")) { const t = labelText(n); if (t) return t; }
    if (n.tagName === "FIELDSET") {
      const lg = legendOf(n);
      if (lg && textOf(lg).trim()) return clip(textOf(lg), 120);
    }
    if (n.tagName === "FORM") break;
  }
  const isOpt = function (el) {
    const f = el.tagName === "LABEL" && attr(el, "for") && document.getElementById(attr(el, "for"));
    return opts.some(function (o) { return el === o || el.contains(o) || f === o; });
  };
  let n = opts[0];
  while (n.parentElement && n.parentElement !== box) n = n.parentElement;
  return nearText(n, isOpt, /^(FIELDSET|FORM|BODY)$/);
}
// The group el is an option of, or the box of.
function groupOf(el, gs) {
  return gs.find(function (g) { return g.box === el || g.opts.some(function (o) { return o === el || o.contains(el); }); }) || null;
}
// Picks by select's match tiers, through the option's own click so page
// handlers run, then reads back which option the group shows checked.
// A preference list is tried in order before anything is clicked; a tie stops.
function pickRadio(g, text, onPend) {
  const el = groupId(g);
  const prefs = Array.isArray(text) ? text : [text];
  let m = null, p = 0;
  for (; p < prefs.length; p++) {
    m = matchTier(g.opts.map(function (o, i) { return i; }), function (i) { return norm(g.names[i]); }, norm(prefs[p]));
    if (m.hits.length) break;
  }
  if (p === prefs.length) p = 0;
  if (m.hits.length !== 1) {
    const out = { ok: false, kind: "radio", el: el, error: m.hits.length ? "several options matched " + JSON.stringify(String(prefs[p])) + " equally; give a more specific text" : "no matching option" };
    if (m.hits.length) out.ambiguous = true;
    if (m.hits.length && p) out.pref = p;
    out.candidates = g.names.slice(0, 30).map(function (n) { return clip(n, 60); });
    if (!m.hits.length && Array.isArray(text)) out.tried = prefs;
    return out;
  }
  const i = m.hits[0], o = g.opts[i];
  if (!isOn(o)) boxClick(o);
  const on = g.opts.filter(isOn);
  const ok = { ok: true, kind: "radio", selected: clip(g.names[i], 80), el: el };
  if (p) ok.pref = p;
  if (on.length === 1 && on[0] === o) return ok;
  if (onPend) onPend(o, ok, g.opts);
  return { ok: false, kind: "radio", el: el, error: "clicked " + JSON.stringify(clip(g.names[i], 80)) + " but it did not stick; the group reverted it",
    selected: on.length ? clip(g.names[g.opts.indexOf(on[0])], 80) : null };
}
`;

// A typeahead keeps only a picked suggestion, often mirrored into a hidden
// input: typed text alone is cleared on blur or rejected on submit. fill types,
// then fill_ta_pick / fill_ta_read run polled from JXA, as select's phases do.
const TA_BOX_LIB = String.raw`
// The widget's own box: the highest ancestor (below the form) holding no other control.
function taRoot(el) {
  let root = el;
  for (let p = el.parentElement, i = 0; p && i < 4 && p.tagName !== "FORM" && p !== el.ownerDocument.body; p = p.parentElement, i++) {
    const others = Array.from(p.querySelectorAll("input:not([type=hidden]), select, textarea, button, [role=combobox]")).filter(function (x) { return x !== el; });
    if (others.length) break;
    root = p;
  }
  return root;
}
// A styled select's wrapper box (react-select and kin: "x__control", "x-control").
const ctlOf = function (el) { return el.parentElement && el.parentElement.closest('[class*="__control"], [class*="-control"]'); };
// What such a box shows as picked, unclipped: its single value (marked single), else its chips' labels.
function ctlParts(el) {
  const c = ctlOf(el);
  if (!c) return [];
  const sv = c.querySelector('[class*="single-value"], [class*="singleValue"]');
  if (sv) { const one = [textOf(sv)]; one.single = true; return one; }
  let chips = c.querySelectorAll('[class*="multi-value__label"], [class*="multiValue__label"]');
  if (!chips.length) chips = c.querySelectorAll('[class*="multi-value"]:not([class*="__"]), [class*="multiValue"]:not([class*="__"])');
  return Array.from(chips).map(textOf);
}
function shownValue(el) {
  const p = ctlParts(el);
  return p.single ? clip(p[0], 200) : clip(p.map(function (x) { return clip(x, 60); }).filter(Boolean).join(", "), 200);
}
const TA_POP = "[class*=dropdown], [class*=autocomplete], [class*=suggest], [class*=typeahead], [class*=menu], [role=listbox]";
function taParts(el) {
  const root = taRoot(el);
  return { comp: root === el ? null : root.querySelector("input[type=hidden]"), pop: root === el ? null : root.querySelector(TA_POP) };
}
function isTypeahead(el) {
  if (el.tagName !== "INPUT" || (el.type || "text").toLowerCase() !== "text" || /^(tel|numeric|decimal|email)$/.test(attr(el, "inputmode"))) return false;
  if (el.closest("[role=search]") || el.name === "q" || /search|query/i.test(el.name + " " + el.id + " " + attr(el, "placeholder"))) return false;
  if (role(el) === "combobox" || /^(list|both)$/.test(attr(el, "aria-autocomplete"))) return true;
  const t = taParts(el);
  return !!(t.comp && t.pop);
}
`;
// What a form still wants, for the snapshot header and fill {fields}' result.
const CENSUS_LIB = String.raw`
// vis(), plus inputs a stylesheet shrinks or fades to nothing while their
// widget stays on screen: a radio or checkbox behind its visible label, and a
// combobox input inside a visible select box (hidden after a pick, or a dummy).
function snapVis(el) {
  if (vis(el)) return true;
  if (el.tagName !== "INPUT" || el.hidden) return false;
  const t = (el.type || "").toLowerCase();
  const tick = t === "radio" || t === "checkbox";
  if (!tick && attr(el, "role") !== "combobox") return false;
  if (getComputedStyle(el).visibility === "hidden" || noneShown(el)) return false;
  if (!tick) { const c = ctlOf(el); return !!c && vis(c); }
  return labelsOf(el).some(vis);
}
// Its labels, and a <label> wrapping it.
function labelsOf(el) { return Array.from(el.labels || []).concat(el.closest("label") || []); }
// Typed text a typeahead has not taken: the hidden input in its own box, where
// a pick lands, is still empty. An empty field is ruled out before the typeahead
// checks, which query its ancestors.
function unpicked(el) {
  if (el.readOnly || typeof el.value !== "string" || !el.value.trim() || !isTypeahead(el) || !snapVis(el)) return false;
  const c = taParts(el).comp;
  return !!c && !c.value;
}
const FIELDS = "input, textarea, select, [contenteditable]:not([contenteditable=false])";
const PLACEHOLDERISH = /^[\s\-–—]*((please )?(select|choose|pick)\b.*)?$/i;
function pickBox(el) { return el.closest('.select__control, [class*="-control"], [class*="__control"]') || el; }
// A native select on no option, a valueless or disabled one, or a first
// "Select..."; a custom (non-input) combobox box showing a placeholder or nothing.
function nothingChosen(el) {
  if (el.tagName === "SELECT") {
    const o = el.options[el.selectedIndex];
    return !o || o.value === "" || o.disabled || (el.selectedIndex === 0 && PLACEHOLDERISH.test(o.text));
  }
  const box = pickBox(el);
  return !!box.querySelector("[class*=placeholder], [data-placeholder]") || PLACEHOLDERISH.test(textOf(box).trim());
}
function customBox(el) { return !/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) && attr(el, "role") === "combobox"; }
// loose: unpicked(el), when the caller already has it.
function reqEmpty(el, loose) {
  if (!el.required && attr(el, "aria-required") !== "true") return false;
  if (el.tagName === "SELECT" || customBox(el)) return nothingChosen(el);
  if (String(el.value || el.textContent || "").trim()) return loose == null ? unpicked(el) : loose;
  return !(el.tagName === "INPUT" && attr(el, "role") === "combobox" && shownValue(el));
}
// A file input is a field to fill too (through file_upload). A text field
// both aria-hidden (itself or an ancestor) and out of the tab order is a
// widget's stand-in, not a field of its own: react-select's required input, or
// an address block's autofill catchers the page empties itself (standIn).
function textish(el) {
  const t = (el.type || "text").toLowerCase();
  if (el.tagName === "INPUT" && t !== "file" && INPUT_SKIP.indexOf(t) >= 0) return false;
  return t === "file" || !standIn(el);
}
function standIn(el) {
  if (el.tagName !== "TEXTAREA" && (el.tagName !== "INPUT" || /^(checkbox|radio|file|hidden)$/i.test(el.type || ""))) return false;
  return attr(el, "tabindex") === "-1" && !!el.closest("[aria-hidden=true]");
}
const TICKS = "[role=checkbox][aria-required=true], [role=radiogroup][aria-required=true]";
const BOXES = "[role=combobox][aria-required=true]:not(input)";
function legendOf(fs) { return Array.from(fs.children).find(function (c) { return c.tagName === "LEGEND"; }); }
// Disabled itself or by a fieldset (anywhere but that fieldset's first legend).
function offForm(el) {
  if (el.disabled) return true;
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (p.tagName !== "FIELDSET" || !p.disabled) continue;
    const lg = legendOf(p);
    if (!lg || !lg.contains(el)) return true;
  }
  return false;
}
function noneShown(el) {
  for (let p = el; p; p = p.parentElement) if (getComputedStyle(p).display === "none") return true;
  return false;
}
function ticked(el, t, r) {
  if (t === "checkbox") return el.checked;
  if (r === "checkbox") return attr(el, "aria-checked") === "true";
  return !!el.querySelector("[role=radio][aria-checked=true]") || Array.from(el.querySelectorAll("input[type=radio]")).some(function (x) { return x.checked; });
}
// The question a radio answers: its radiogroup's name, else its fieldset legend.
function question(el) {
  const g = el.closest("[role=radiogroup]"), n = g ? accName(g) : "";
  if (n) return n;
  const fs = el.closest("fieldset"), lg = fs && legendOf(fs);
  return lg ? clip(lg.textContent, 120) : "";
}
function isRadio(el) { return el.tagName === "INPUT" && (el.type || "").toLowerCase() === "radio"; }
function wantName(el) {
  const o = {}, name = clip(el.name, 120), label = isRadio(el) ? question(el) : accName(el);
  if (name) o.name = name;
  if (label && label !== name) o.label = label;
  if (name || label) return o;
  const ph = attr(el, "placeholder"), k = ph ? "placeholder" : el.type ? "type" : el.id ? "id" : "role";
  o[k] = clip(ph || el.type || el.id || role(el), 120);
  return o;
}
// fields: text-like fields, as the header counts them. empty: required ones
// still blank, plus required checkboxes and radio groups (one per group, as its
// first member) left unticked; disabled fields and hidden ticks drop out.
function census(f) {
  const fields = Array.from(f.querySelectorAll(FIELDS)).filter(textish);
  let cands = Array.from(f.querySelectorAll(FIELDS + ", " + TICKS + ", " + BOXES));
  // Only a form= attribute ties a field outside the form to it.
  const outside = f.id ? Array.from(f.getRootNode().querySelectorAll("[form]")).filter(function (el) { return el.form === f && !f.contains(el) && el.matches(FIELDS); }) : [];
  if (outside.length) cands = cands.concat(outside).sort(function (a, b) { return a.compareDocumentPosition(b) & 4 ? -1 : 1; });
  const want = [], loose = [], radios = new Map();
  cands.forEach(function (el) {
    if (offForm(el)) return;
    const t = el.tagName === "INPUT" ? (el.type || "").toLowerCase() : "", r = attr(el, "role");
    const req = el.required || attr(el, "aria-required") === "true";
    if (customBox(el)) {
      if (vis(el) && !Array.from(el.querySelectorAll("input")).some(textish) && reqEmpty(el)) want.push({ el: el, req: true });
    } else if (t === "radio") {
      const ag = el.closest("[role=radiogroup][aria-required=true]");
      if (ag && f.contains(ag)) return;
      const k = el.name || el;
      let g = radios.get(k);
      if (!g) { g = { els: [], req: false, on: false }; radios.set(k, g); want.push(g); }
      g.els.push(el);
      g.req = g.req || req;
      g.on = g.on || el.checked;
    } else if (t === "checkbox" || (!t && (r === "checkbox" || r === "radiogroup"))) {
      if (req && !ticked(el, t, r) && !noneShown(el)) want.push({ el: el, req: true });
    } else if (textish(el)) {
      const u = unpicked(el), e = { el: el, req: reqEmpty(el, u), loose: u };
      if (e.loose) loose.push(el);
      if (e.req || e.loose) want.push(e);
    }
  });
  radios.forEach(function (g) {
    if (g.req && !g.on) g.el = g.els.find(function (x) { return !noneShown(x); });
    if (!g.el) g.req = false;
  });
  const els = function (keep) { return want.filter(keep).map(function (e) { return e.el; }); };
  return { fields: fields, loose: loose, empty: els(function (e) { return e.req && !e.on; }), left: els(function (e) { return e.req && !e.on || e.loose; }) };
}
`;
// Every scroll offset that can move el: its ancestors' (across shadow roots) and
// the window's. scrollBack puts them back, instantly even under
// scroll-behavior: smooth.
const SCROLL_LIB = String.raw`
function scrollsAt(el) {
  const els = [];
  for (let n = el.parentNode; n; n = n.parentNode || n.host) if (n.nodeType === 1) els.push([n, n.scrollLeft, n.scrollTop]);
  return { els: els, x: window.scrollX, y: window.scrollY };
}
function scrollBack(s) {
  const to = function (n, x, y) {
    if (n.scrollLeft === x && n.scrollTop === y) return;
    try { n.scrollTo({ left: x, top: y, behavior: "instant" }); } catch (e) { n.scrollLeft = x; n.scrollTop = y; }
  };
  s.els.forEach(function (e) { to(e[0], e[1], e[2]); });
  if (window.scrollX !== s.x || window.scrollY !== s.y) window.scrollTo({ left: s.x, top: s.y, behavior: "instant" });
}
`;
// select's scroll to press a control, undone once the call answers: s.scroll
// holds the offsets before (from) and after (to) select_start's open. Any of
// them moved since means the page scrolled on its own, and its scroll stays.
// Needs SCROLL_LIB.
const SCROLL_HOME_LIB = String.raw`
function scrollMoved(snap) {
  return window.scrollX !== snap.x || window.scrollY !== snap.y || snap.els.some(function (e) { return e[0].scrollLeft !== e[1] || e[0].scrollTop !== e[2]; });
}
function scrollHome(s) {
  if (s.scroll && !scrollMoved(s.scroll.to)) scrollBack(s.scroll.from);
  s.scroll = null;
}
`;
const TYPEAHEAD_LIB = TA_BOX_LIB + SCROLL_LIB + String.raw`
// Typed with input events and no blur, so the widget runs its own lookup.
// Focusing leaves the window and el's scrolled ancestors where they were, a page
// that scrolls on focus included; a scroll the page makes as the text comes in
// (to show its suggestions) stays.
function taType(el, text) {
  const at = scrollsAt(el);
  if (el.focus) el.focus({ preventScroll: true });
  scrollBack(at);
  setNativeValue(el, text);
  const key = text.slice(-1);
  el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: key }));
  el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
  el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: key }));
}
`;

// A typeahead's shown text and blur, for the scripts that read back or leave a pick.
const TA_UI_LIB = String.raw`
const taNorm = function (s) { return String(s || "").replace(/\s+/g, " ").trim().toLowerCase(); };
// What the field shows: its text, else (an emptied react-select input) its
// control box's single value, else the box's whole text.
function taShown(el) {
  if (el.value) return el.value;
  const ctl = el.closest('.select__control, [class*="-control"], [class*="__control"]');
  return ctl ? shownValue(el) || textOf(ctl) : "";
}
`;

// The typeahead's suggestions come only from its own lists (select's rule), else
// its box's popup; never the rest of the page, so an empty list means keep waiting.
const TA_PICK_LIB = TYPEAHEAD_LIB + TA_UI_LIB + SELECT_LIB + SELECT_PICK_LIB + String.raw`
function taScopes(s) {
  const own = linkedLists({ ctl: s.el, input: s.el, box: s.el });
  return own.length ? own : s.pop ? [s.pop] : [];
}
function taOptions(s) {
  const ITEM = "[role=option], li, [class*=option], [class*=item], [class*=result]";
  const shown = function (o) { return vis(o) && taNorm(tcOf(o)); };
  return taScopes(s).reduce(function (out, scope) {
    let opts = scope.matches("[role=option]") ? [scope] : Array.from(scope.querySelectorAll("[role=option]"));
    if (!opts.length && shadowy(scope)) opts = flatAll("[role=option]", scope);
    if (!opts.length) {
      opts = Array.from(scope.querySelectorAll(ITEM)).filter(function (o) { return !o.querySelector(ITEM); }).filter(shown);
      // A lone match can be the results wrapper ("results" in its class) around
      // plain item elements: its repeated children are the suggestions, and so
      // is its only child when its class says "results" (Lever's pick reads the
      // pressed item itself).
      const kids = opts.length === 1 ? Array.from(opts[0].children).filter(shown) : [];
      const texts = kids.map(function (k) { return taNorm(k.textContent); });
      if ((kids.length > 1 || (kids.length === 1 && /results/i.test(String(opts[0].className)))) && texts.every(function (t, i) { return texts.indexOf(t) === i; }) &&
          !opts[0].querySelector("input, select, textarea, button")) opts = kids;
    }
    return out.concat(opts.filter(function (o) { return shown(o) && !taBusyRow(o) && !NONE_SAID.test(norm(tcOf(o))); }));
  }, []);
}
// A loading row: a busy sign (aria-busy, a progressbar, a loading or spinner
// class) or text that is only the word ("Loading..."); never an option row,
// so a suggestion named "Loading Dock Worker" is matched like any other.
function taBusyRow(e) {
  if (!vis(e) || attr(e, "role") === "option" || e.closest("[role=option]")) return false;
  const cls = String(e.className && e.className.baseVal != null ? e.className.baseVal : e.className || "");
  return attr(e, "aria-busy") === "true" || attr(e, "role") === "progressbar" || /loading|spinner/i.test(cls) ||
    /^(loading|searching|fetching)\b[\s.\u2026]*$/i.test(taNorm(e.textContent));
}
function taBusy(scopes) {
  return scopes.some(function (r) { return r && r.isConnected && [r].concat(Array.from(r.querySelectorAll("*")).slice(0, 300)).some(taBusyRow); });
}
// The options best matching text, most specific tier first: exact; each typed
// comma part equal to one of the option's parts, in order, as written, then as
// places (placesOf); a prefix of the whole option; a prefix of one of its
// words; every typed word whole and in order. Accents fold. A comma tie keeps
// the hits whose first part is the typed first part; a tie as places yields to
// any later tier's hits. -> {hits, exact}
function taMatch(opts, text) {
  const w = fold(taNorm(text));
  const parts = function (t) { return t.split(",").map(function (p) { return p.trim(); }).filter(Boolean); };
  const wp = parts(w), wa = placesOf(w), ws = wordsOf(w);
  const pre = new RegExp("(?:^|[^\\p{L}\\p{N}])" + reEsc(w), "u");
  const tiers = [function (t) { return t === w; }, function (t) { return inOrder(parts(t), wp); }, function (t) { return inOrder(placesOf(t), wa); },
    function (t) { return t.indexOf(w) === 0; }, function (t) { return pre.test(t); }, function (t) { return inOrder(wordsOf(t), ws); }];
  const lead = [null, function (t) { return parts(t)[0] === wp[0]; }, function (t) { return placesOf(t)[0] === wa[0]; }];
  const keys = w ? opts.map(function (o) { return fold(taNorm(tcOf(o))); }) : [];
  let tie = null;
  if (w) for (let i = 0; i < tiers.length; i++) {
    let hits = opts.filter(function (o, j) { return tiers[i](keys[j]); });
    if (hits.length > 1 && lead[i]) {
      const first = hits.filter(function (o) { return lead[i](keys[opts.indexOf(o)]); });
      if (first.length) hits = first;
    }
    // The one hit continuing the typed text past a separator (" - UNC", ", TX",
    // " (Main)") is the thing itself among longer names that merely start alike.
    if (hits.length > 1 && i) {
      const sep = hits.filter(function (o) { const k = keys[opts.indexOf(o)]; return k.indexOf(w) === 0 && /^(\s*[,(]|\s+[-\u2013\u2014]\s)/.test(k.slice(w.length)); });
      if (sep.length === 1) hits = sep;
    }
    if (i === 2 && hits.length > 1) { tie = hits; continue; }
    if (hits.length) return { hits: hits, exact: i === 0 };
  }
  return { hits: tie || [], exact: false };
}
// What an emptied control box shows, folded as pickedN is: its value or each
// chip, else its whole text. chips: a multi-value box.
function taOwn(el) {
  const p = ctlParts(el);
  const ctl = el.closest('.select__control, [class*="-control"], [class*="__control"]');
  const out = (p.length ? p : [ctl ? textOf(ctl) : ""]).map(function (t) { return fold(taNorm(t)); });
  out.chips = p.length > 0 && !p.single;
  return out;
}
`;

// Embedded frames big enough to hold a form: visible iframes of at least
// 200x150 CSS px, in the page and (up to 3 frames deep) inside listed
// same-origin frames, largest first, at most 5, as {f, src, w, h, same, in, p}.
// src keeps only an http(s) URL's origin and path; same says page JS can read
// the frame's document (a cross-origin frame's reads null or throws); a nested
// entry's p is its parent entry and in that entry's index. A nested entry whose
// parent the cap cut is dropped, so in always names a listed entry.
const EMBED_LIB = String.raw`
function embeds() {
  const all = [];
  (function scan(doc, parent, depth) {
    for (const f of doc.getElementsByTagName("iframe")) {
      if (!vis(f)) continue;
      const r = f.getBoundingClientRect();
      if (r.width < 200 || r.height < 150) continue;
      let cd = null;
      try { cd = f.contentDocument; } catch (e) {}
      let src = f.hasAttribute("srcdoc") ? "about:srcdoc" : String(f.src || "about:blank");
      try { const u = new URL(src); if (/^https?:$/.test(u.protocol)) src = u.origin + u.pathname; } catch (e) {}
      const e = { f: f, src: clip(src, 150), w: Math.round(r.width), h: Math.round(r.height), same: !!cd, p: parent };
      all.push(e);
      if (cd && depth < 3) scan(cd, e, depth + 1);
    }
  })(document, null, 1);
  const cut = all.sort(function (a, b) { return b.w * b.h - a.w * a.h; }).slice(0, 5);
  const out = cut.filter(function (e) { for (let p = e.p; p; p = p.p) if (cut.indexOf(p) < 0) return false; return true; });
  out.forEach(function (e) { if (e.p) e.in = out.indexOf(e.p); });
  return out;
}
// For fill's label miss: where the field may live instead. The largest listed
// frame that is cross-origin or whose document holds a field (hasField): a
// fieldless same-origin wrapper never is.
function frameHint(hasField) {
  const list = embeds();
  const i = list.findIndex(function (e) { return !e.same || hasField(e.f.contentDocument); });
  if (i < 0) return "";
  const e = list[i];
  return e.same ? "; the page embeds a same-origin form frame: accessibility_snapshot lists its fields (frame=" + i + "); fill them by ref"
    : "; the page embeds a form frame at " + e.src + ": navigate or new_tab there";
}
`;

// Whether a field still holds the text fill wrote, for the later re-reads.
const HOLDS_LIB = String.raw`
// Masks reformat or drop a country code, so digits also count when one ends the other.
function sameNumber(s, text) {
  const d = String(s || "").replace(/\D/g, ""), t = String(text || "").replace(/\D/g, "");
  return d.length >= 7 && t.length >= 7 && (t.slice(-d.length) === d || d.slice(-t.length) === t);
}
// Text with whitespace runs collapsed and trimmed; g: with none at all, as rich
// editors compare (an unrendered one reads back without its line breaks).
function flat(s, g) { return String(s || "").replace(/\s+/g, g ? "" : " ").trim(); }
// Whether v still holds text as setPlain accepts it on the first read.
function holdsText(v, text) { return flat(v).indexOf(flat(text)) >= 0 || sameNumber(v, text); }
// The text of the option a native select shows, "" for none.
function optText(s) {
  const o = s && s.selectedIndex >= 0 ? s.options[s.selectedIndex] : null;
  return o ? o.text.trim() : "";
}
`;

// isOn: a checkbox, radio or ARIA box's checked state (CHECK_LIB relies on it).
// pendOn: a click that changed nothing when it was sent ({el, ok, mates?}) and
// shows now: the box in the state its ok result names, alone in its group.
const PEND_LIB = String.raw`
function isOn(el) { return el.tagName === "INPUT" ? !!el.checked : attr(el, "aria-checked") === "true"; }
function pendOn(p) {
  return p.el.isConnected && isOn(p.el) === (p.ok.checked !== false) && (!p.mates || p.mates.filter(isOn).length === 1);
}
`;
// Keeps what a write landed for fill_reread; needs TOK_LIB.
const FR_LIB = String.raw`
` + PEND_LIB + String.raw`
// Keeps fields that landed for fill_reread under a fresh owner token, at most
// 20 records a document, and returns the token. until: the page time
// fill_reread watches the record to before its answer is final.
function frRecord(items, until) {
  const m = window.__perch_fr = window.__perch_fr || {}, tok = rbTok(), keys = Object.keys(m);
  if (keys.length >= 20) delete m[keys[0]];
  if (until) items.until = until;
  m[tok] = items;
  return tok;
}
`;

// Judges the fields a write pass landed (frRecord's items) as they stand now.
// -> {recheck: {index: miss}, notes: {index: text}}. Only a field back at what it
// held before the write, or emptied, was reverted. A text field showing some
// other value was reformatted by the page or written by another call, which is
// a note; a select or radio group on another option is a miss, since no page
// formats one option into another, and so is a rich editor whose whole text
// is not the text (old text kept beside it). A field that left the document can't be
// judged here and is left as it was.
const FR_JUDGE_LIB = HOLDS_LIB + PEND_LIB + String.raw`
function frJudge(items) {
  const LATER = " after it was filled; ", BACK = LATER + "the page reverted the write", OTHER = LATER + "another value replaced it", PICKED = LATER + "the page chose another option";
  const changed = function (kept) { return kept ? " changed to " + JSON.stringify(kept) : " was cleared"; };
  const recheck = {}, notes = {};
  const settled = {};
  items.forEach(function (it) {
    const el = it.el;
    if (it.pend) { if (pendOn(it)) settled[it.i] = it.ok; return; }
    if (!el.isConnected) return;
    let o, back;
    if (it.mates) {
      if (isOn(el)) return;
      const cur = it.mates.filter(isOn)[0];
      back = !cur || cur === it.pel;
      const name = cur && it.names ? it.names[it.mates.indexOf(cur)] : "";
      o = { error: it.id + (name ? changed(clip(name, 60)) : " is no longer selected") };
    } else if ("on" in it) {
      const now = isOn(el);
      if (now === it.on) return;
      back = true;
      o = { checked: now, error: it.id + (!it.on ? ' changed to "checked"' : " was cleared") };
    } else if ("st" in it) {
      const now = optText(el);
      if (now === it.st || (it.sv !== "" && el.value === it.sv)) return;
      back = el.selectedIndex < 0 || el.value === "" || now === it.pt;
      o = { kept: clip(now, 60), error: it.id + changed(clip(now, 60)) };
      // A list rebuilt under the pick after an earlier select, radio or text field
      // of the batch landed may be that field's dependent (a country reloading its
      // regions), not a refusal. A checkbox drives no list, so it is never named.
      const e = back && it.o && !el.contains(it.o) && items.filter(function (x) { return x.i < it.i && (!("on" in x) || x.mates); }).pop();
      if (e) {
        recheck[it.i] = Object.assign({ ok: false, kind: it.kind, el: it.id, reverted: true }, o, { error: o.error + LATER + "the page rebuilt its options, and fields[" + e.i + "] (" + e.id + ") may have changed them; fill it again once that settles" });
        return;
      }
    } else {
      const now = it.rich ? textOf(el) : el.value;
      if (it.rich ? flat(now, 1) === flat(it.text, 1) : it.text === "" ? !now.trim() : !!now.trim() && (now === it.want || holdsText(now, it.text))) return;
      back = now === it.prior || (it.text !== "" && !now.trim());
      o = { kept: clip(now, 60), error: it.id + changed(clip(now, 60)) };
    }
    if (it.hid) o.hidden = true;
    if (back) recheck[it.i] = Object.assign({ ok: false, kind: it.kind, el: it.id, reverted: true }, o, { error: o.error + BACK });
    else if (it.mates || "st" in it || it.rich) recheck[it.i] = Object.assign({ ok: false, kind: it.kind, el: it.id }, o, { error: o.error + (it.rich ? OTHER : PICKED) });
    else notes[it.i] = o.error + OTHER;
  });
  const out = { recheck: recheck };
  if (Object.keys(notes).length) out.notes = notes;
  if (Object.keys(settled).length) out.settled = settled;
  return out;
}
`;

const FILL_LIB = TOK_LIB + TYPEAHEAD_LIB + EMBED_LIB + HOLDS_LIB + FR_LIB + String.raw`
// fill's note on text it put in a field that looks like a bot trap, "" for none:
// trapLike, except that untabbable with autofill off as the only sign is no trap
// on a required field (date pickers and masks look like that). A spinbutton in
// a shown group or fieldset with a name is one part of a compound field (a
// date's month or year): a pixel or clip on it is styling too.
function trapWarning(el) {
  const g = attr(el, "role") === "spinbutton" && el.closest("[role=group], fieldset"), w = wanted(el) || vis(g) && (labelText(g) || g.querySelector("legend"));
  if (!trapLike(el, w)) return "";
  const why = leaveBlank(el) ? "its label or name says to leave it blank"
    : honeypot(el, w) ? "it sits where no one can see it" : "";
  // Date pickers and masks are out of the tab order with autofill off too, so
  // that alone never advises clearing what may be a right date.
  if (!why) return el.required || attr(el, "aria-required") === "true" ? "" : ident(el) + " is untabbable, autofill off: bot trap or date picker?";
  return ident(el) + " looks like a bot trap (" + why + ") and was filled anyway; clear it with text \"\" if the form should leave it empty";
}
// Up to 2 visible, enabled buttons that may reveal a field fill found no match
// for, as ident-style lines under the name click {label_pattern} matches: named
// by re themselves, else sitting in a section whose question text matches
// (nearText, or an ancestor up to 4 levels, never the whole form). Submit-bar
// buttons are never listed. Among section matches, names that suggest typing
// ("Enter manually", "Write") come before attach/upload ones.
function revealers(re, nearHit) {
  const found = [];
  // A section ends below the page's main region and any ancestor holding a form
  // or more than 5 fields: text there names the whole page, not one field.
  const wide = new Map();
  const outside = function (p) {
    if (!wide.has(p)) {
      wide.set(p, /^(FORM|MAIN|BODY|HTML)$/.test(p.tagName) || attr(p, "role") === "main" || !!p.querySelector("form") ||
        p.querySelectorAll("input:not([type=hidden]), textarea, select, [contenteditable]").length > 5);
    }
    return wide.get(p);
  };
  document.querySelectorAll("button, [role=button], a[href], input[type=button]").forEach(function (el, i) {
    if (!vis(el) || isDisabled(el) || attr(el, "type").toLowerCase() === "submit") return;
    const name = accName(el);
    if (!name || REVEAL_SKIP.test(name)) return;
    let tier = re.test(name) ? 0 : re.test(nearText(el)) ? 1 : -1;
    for (let p = el.parentElement, d = 0; tier < 0 && d < 4 && p && !outside(p); d++, p = p.parentElement) if (nearHit(p)) tier = 1;
    if (tier < 0) return;
    found.push({ line: role(el) + " " + JSON.stringify(clip(name, 40)), rank: (tier * 2 + (tier && !REVEAL_TYPING.test(name) ? 1 : 0)) * 1e9 + i });
  });
  found.sort(function (x, y) { return x.rank - y.rank; });
  return found.slice(0, 2).map(function (f) { return f.line; });
}
// WHATWG autofill field names, minus payment (cc-*) and credential ones.
const AC_TOKENS = /^(name|honorific-(prefix|suffix)|(given|additional|family)-name|nickname|username|organization(-title)?|street-address|address-line[1-3]|address-level[1-4]|country(-name)?|postal-code|transaction-(currency|amount)|language|bday(-(day|month|year))?|sex|url|photo|tel(-(country-code|national|area-code|local|extension))?|email|impp)$/;
// The last field name in el's autocomplete, skipping section-*, shipping,
// billing, home, work and other modifiers; "" when it has none.
function acToken(el) {
  const t = attr(el, "autocomplete").toLowerCase().split(/\s+/);
  for (let i = t.length - 1; i >= 0; i--) if (AC_TOKENS.test(t[i])) return t[i];
  return "";
}
const REVEAL_HOW = "after clicking one of reveal (click {label_pattern} it, then fill again)";
// A field text can go in: no button, box or file input, no contenteditable=false.
function fillable(el) {
  if (el.tagName === "INPUT" && INPUT_SKIP.indexOf((el.type || "text").toLowerCase()) >= 0) return false;
  return !el.hasAttribute("contenteditable") || editable(el);
}
// -> fill's result for one field {ref|selector|label_pattern, text}. only:
// write nothing to a field that is absent, a trap, ambiguous or already set.
// onLand(el, rich, prior) hears of each field or editor root that took the
// text, and what it held before the write.
function fillOne(a, only, onLand) {
  // A page may undo a write a task later (a timer or a promise its input
  // handler queued), after this script returns. a.fr asks to keep what landed
  // for fill_reread, the next page call, under the token returned as fr.
  if (a.fr && !onLand) {
    let g;
    const out = fillOne(a, only, function (el, rich, prior) { g = { i: 0, el: el, rich: rich, text: a.text, want: rich ? textOf(el) : el.value, prior: prior }; });
    if (g && out.ok === true) { g.id = out.el; g.kind = out.kind; g.hid = !!out.hidden; out.fr = frRecord([g]); }
    return out;
  }
  const text = a.text;
  // Compare non-whitespace counts: rich editors normalize whitespace on the way in.
  const want = Math.floor(text.replace(/\s/g, "").length * 0.9);
  const landed = function (s) {
    s = String(s || "");
    return text === "" ? !s.trim() : s.replace(/\s/g, "").length >= want || sameNumber(s, text);
  };
  const isField = function (el) { return /^(TEXTAREA|INPUT)$/.test(el.tagName); };
  function isRich(el) {
    return !!el && (editable(el) || el.matches(".fr-element, .ql-editor, .ProseMirror"));
  }
  // Input types whose value the browser sanitizes on set: only the exact value
  // counts, and a miss names the format the type accepts.
  const FORMATS = { date: "YYYY-MM-DD", time: "HH:MM", "datetime-local": "YYYY-MM-DDTHH:MM", month: "YYYY-MM", week: "YYYY-Www", color: "#rrggbb", number: "", range: "" };
  const noSeconds = function (s) { return s.replace(/^(.*\d\d:\d\d):00(\.0+)?$/, "$1"); };
  function exact(t, v) {
    if (t === "number" && text === "" && v === "") return true;
    if (t === "number" || t === "range") return v.trim() !== "" && Number(v) === Number(text);
    if (t === "time" || t === "datetime-local") return noSeconds(v) === noSeconds(text);
    if (t === "color") return v.toLowerCase() === text.toLowerCase();
    return v === text;
  }
  function format(el, t) {
    if (FORMATS[t]) return FORMATS[t];
    let f = "a number";
    const lo = attr(el, "min"), hi = attr(el, "max"), step = attr(el, "step");
    if (lo && hi) f += " between " + lo + " and " + hi;
    else if (lo) f += " of at least " + lo;
    else if (hi) f += " of at most " + hi;
    if (step && step !== "any") f += " in steps of " + step;
    return f;
  }
  // -> true, false (not landed), or a miss result for a sanitizing type or a revert.
  let prior = "";
  function setPlain(el) {
    prior = el.value;
    setNativeValue(el, text);
    // focusout too: React's onBlur and widgets that commit on it listen there.
    fire(el, ["input", "change", "blur", "focusout"]);
    const t = el.tagName === "INPUT" ? (el.type || "text").toLowerCase() : "";
    if (!Object.prototype.hasOwnProperty.call(FORMATS, t)) {
      const v = el.value;
      if (text === "") return v === "";
      // A mask that puts back the number it held, in its own format, holds the text.
      if (holdsText(v, text)) return true;
      // Length and digit-suffix checks can't tell a revert from a landed value.
      if (v !== prior) return landed(v);
      return { ok: false, el: ident(el), kept: clip(v, 60), error: ident(el) + " kept its previous value " + JSON.stringify(clip(v, 60)) + " instead of the text; the page reverted the write" };
    }
    if (exact(t, el.value)) return true;
    const kept = clip(el.value, 60);
    return { ok: false, el: ident(el), kept: kept, error: ident(el) + " expects " + format(el, t) + "; the page kept " + JSON.stringify(kept) };
  }
  const taKey = JSON.stringify([a.ref, a.selector, a.label_pattern, text, !!a.trusted]);
  function startTypeahead(el) {
    const t = taParts(el), tok = rbTok();
    window.__perch_ta = { key: taKey, tok: tok, el: el, comp: t.comp, pop: t.pop, text: text, prior: el.value, priorComp: t.comp && t.comp.value };
    taType(el, text);
    return { pending: true, tok: tok };
  }
  // Editors that keep their own model (ProseMirror, Lexical, Draft.js, Slate)
  // take text only from the beforeinput/input the editing commands fire, and
  // re-render a DOM write away: the editor's contents are selected and each
  // line typed, a newline as a line break and a blank line as a paragraph.
  // Only where a command is refused or missing is the text written as
  // innerText (no HTML-string sink, which trips Trusted Types on Gmail-class
  // pages) with synthetic input, change and blur events.
  // The editor's whole text must be the text, whitespace aside: an editor
  // typing at a stale cursor keeps the old text beside the new.
  // -> true, false, or 2 (unseen): the commands ran and the editor still shows
  // what it held, as one that renders from its model a task later does.
  function setRich(root) {
    prior = textOf(root);
    root.focus();
    const doc = root.ownerDocument, ex = function (c, v) { return doc.execCommand(c, false, v); };
    let typed;
    try {
      typed = (doc.getSelection().selectAllChildren(root), text ? text.split(/(\n+)/).every(function (s) {
        return s[0] != "\n" ? !s || ex("insertText", s) : ex(s[1] ? "insertParagraph" : "insertLineBreak");
      }) : ex("delete"));
    } catch (e) {}
    if (!typed) { root.innerText = text; fire(root, ["input", "change", "blur"]); }
    return flat(textOf(root), 1) === flat(text, 1) || (typed && textOf(root) === prior && 2);
  }
  function tryFill(el, host) {
    // A blank file input reads as a textbox, and setting its value throws, which would sink the whole batch.
    if (el.tagName === "INPUT" && (el.type || "").toLowerCase() === "file") return { ok: false, el: ident(el), error: ident(el) + " is a file input; use file_upload" };
    if (a.trusted) { const tok = rbTok(); window.__perch_ta = { key: taKey, tok: tok, el: el, held: true }; return { pending: true, tok: tok }; }
    if (isField(el) && text !== "" && isTypeahead(el)) return startTypeahead(el);
    if (isField(el)) {
      const r = setPlain(el);
      if (r !== true) return r || null;
      if (onLand) onLand(el, false, prior);
      return { ok: true, kind: "plain", el: ident(el), len: el.value.length };
    }
    if (!isRich(el)) return null;
    const r = setRich(el), id = ident(host || el), k = clip(textOf(el), 60);
    if (!r) return { ok: false, kind: "rich", el: id, kept: k, error: id + " holds " + JSON.stringify(k) + " instead of the text" };
    if (onLand) onLand(el, true, prior);
    return { ok: true, kind: "rich", el: id, len: textOf(el).length, unseen: r > 1 || undefined };
  }
  // A typeahead holds only its pick (a companion's value or what its control
  // shows), never typed text alone.
  function held(el) {
    if (!isField(el)) return isRich(el) ? { kind: "rich", v: textOf(el).trim() } : null;
    if (!isTypeahead(el)) return { kind: "plain", v: el.value.trim() };
    const c = taParts(el).comp;
    return { kind: "typeahead", v: (c && c.value.trim()) || shownValue(el) };
  }
  function keep(el, host) {
    const h = only && held(el);
    return h && h.v ? { ok: true, kind: h.kind, skipped: "has value", el: ident(host || el), value: clip(h.v, 60) } : null;
  }
  function refuse(el) { return only ? { ok: true, skipped: "disabled", el: ident(el) } : unsentOut(el); }
  if (a.ref || a.selector) {
    const r = resolveEl(a);
    if (r.out) return r.out;
    if (unsent(r.el)) return refuse(r.el);
    const kept = keep(r.el);
    if (kept) return kept;
    const out = tryFill(r.el);
    if (!out) return { ok: false, error: ident(r.el) + " is not fillable or rejected the text" };
    if (!fieldVis(r.el)) out.hidden = true;
    if (out.ok === false) return out;
    if (text !== "") out.warning = trapWarning(r.el) || undefined;
    if (a.selector) {
      const hits = Array.from(document.querySelectorAll(a.selector)).filter(fieldVis);
      if (hits.length > 1) out.ambiguous = hits.slice(0, 3).map(ident);
    }
    return out;
  }
  // Ranked search across every editable surface, so a visible field outranks a
  // hidden one and text never lands silently in the wrong element.
  const re = new RegExp(a.label_pattern, "i");
  // An autocomplete token counts as the field's own label only when the whole
  // token matches: "name" names autocomplete=name, not given-name.
  const acWhole = new RegExp("^(?:" + a.label_pattern + ")$", "i");
  const scored = [];
  // Fields share ancestors: test each ancestor's text once.
  const near = new Map();
  const nearHit = function (p) {
    if (!near.has(p)) near.set(p, re.test(p.textContent || ""));
    return near.get(p);
  };
  const EDITABLES = "textarea, input, [contenteditable], .fr-element, .ql-editor, .ProseMirror, .tox-edit-area iframe";
  const inFrame = function (d) { try { return !!d && deepAll(EDITABLES, d).some(fillable); } catch (e) { return false; } };
  const crowd = new Map();
  const fieldsIn = function (p) {
    if (!crowd.has(p)) crowd.set(p, Array.from(p.querySelectorAll(EDITABLES)).filter(fillable).length);
    return crowd.get(p);
  };
  // A placeholder names another field when it is a short name ("Name",
  // "Company name", "Enter your email") sharing no word with the pattern, not a
  // prompt for an answer ("Type your response", "Start typing..."). A prompt
  // word naming a field noun still names that field.
  const PROMPT = /\b(your|type|typing|enter|write|add|answer|response|here|something|optional)\b/i;
  const NOUN = /\b(name|e-?mail|phone|number|address|company|city|website|url)\b/i;
  const src = a.label_pattern.toLowerCase();
  const namesOther = function (ph) {
    const words = ph.trim().split(/\s+/).filter(Boolean);
    if (!words.length || words.length > 4 || (PROMPT.test(ph) && !NOUN.test(ph)) || re.test(ph)) return false;
    return !words.some(function (w) { w = w.toLowerCase().replace(/[^a-z0-9]/g, ""); return w.length > 2 && src.indexOf(w) >= 0; });
  };
  // Surrounding text (an ancestor's, never the page body's) claims a field only
  // as its section label: never over the field's own label or a placeholder
  // naming another field, and in a container holding other fields only when it
  // is the text laid out just before the field (nearText). Fields passed over in
  // a small section are offered back as candidates.
  const passed = [];
  deepAll(EDITABLES).forEach(function (el) {
    if (!fillable(el)) return;
    const root = el.tagName === "IFRAME" ? el.contentDocument && el.contentDocument.body : el;
    if (!root) return;
    let s, tok;
    const own = labelText(el), hint = hintText(el);
    if (re.test(own)) s = 100;
    else if ((tok = acToken(el)) && acWhole.test(tok)) s = 100;
    else if (re.test(hint)) s = 40;
    else {
      let p = el, hit = false;
      for (let i = 0; i < 6 && p && !/^(BODY|HTML)$/.test(p.tagName); i++, p = p.parentElement) if (nearHit(p)) { hit = true; break; }
      if (!hit) return;
      if (p !== el && (own || namesOther(attr(el, "placeholder")) || (fieldsIn(p) > 1 && !re.test(nearText(el))))) {
        if (fieldsIn(p) <= 5) passed.push(el);
        return;
      }
      s = 10;
    }
    if (fieldVis(el)) s += vis(el) ? 20 : 10;
    if (!el.disabled && !el.readOnly) s += 10;
    scored.push({ el: el, root: root, s: s });
  });
  scored.sort(function (a, b) { return b.s - a.s; });
  if (only && !scored.length && !passed.length) return { ok: true, skipped: "absent" };
  let shown = scored.filter(function (c) { return fieldVis(c.el); });
  // With nothing shown to fill: buttons that may show the field, or the frame it may sit in.
  const reveal = shown.length ? [] : revealers(re, nearHit), framed = !shown.length && !reveal.length && frameHint(inFrame);
  const how = reveal.length ? REVEAL_HOW : "only after clicking a button";
  if (!scored.length) {
    const none = "no fillable field matched /" + a.label_pattern + "/i";
    const out = { ok: false, error: framed ? none + framed : none + "; it may appear " + how };
    if (reveal.length) out.reveal = reveal;
    if (passed.length) {
      out.error += "; candidates sit near matching text but carry other labels";
      out.candidates = passed.slice(0, 5).map(function (el) {
        const own = labelText(el) || attr(el, "placeholder") || attr(el, "name") || nearText(el);
        return role(el) + " " + JSON.stringify(clip(own, 120)) + (fieldVis(el) ? "" : " hidden");
      });
    }
    return out;
  }
  if (!shown.length) {
    const el = ident(scored[0].el), hit = el + " matched /" + a.label_pattern + "/i but ";
    if (scored.every(function (c) { return trapLike(c.el); })) return only ? { ok: true, skipped: "trap", el: el } : { ok: false, el: el, error: hit + "it looks like a bot trap; leave it empty" };
    const out = { ok: false, el: el, error: hit + "the field is hidden; " + (framed ? framed.slice(2) : "it may show " + how) + (reveal.length ? "" : ", or pass its ref or selector to fill it anyway") };
    if (reveal.length) out.reveal = reveal;
    return out;
  }
  // A shown field that looks like a trap (trapLike: untabbable with autofill
  // off, even when required, or named to be left blank) yields to a normal match scoring
  // within 10 of it; one outscoring every normal match by more, or alone, takes
  // the text with a warning. Untabbable with autofill off alone is also how
  // date pickers look, so such a field ranks as a normal one (still warned
  // about when it wins) unless a normal match it ties with is named for the
  // pattern whole: by its label, name, type or autocomplete token.
  const whole = function (el) { return acWhole.test(labelText(el).replace(/[\s*:]+$/, "").trim()); };
  const named = function (el) { return whole(el) || acWhole.test(attr(el, "name")) || (el.tagName === "INPUT" && acWhole.test(el.type || "")) || acWhole.test(acToken(el) || ""); };
  const flagged = shown.filter(function (c) { return trapLike(c.el, wanted(c.el)); });
  const normal = shown.filter(function (c) { return flagged.indexOf(c) < 0; });
  const betterLabel = function (c) {
    const tied = normal.filter(function (n) { return Math.abs(n.s - c.s) <= 10; });
    return tied.length > 0 && !tied.some(function (n) { return named(n.el); });
  };
  const trap = function (c) {
    return flagged.indexOf(c) >= 0 && !(!honeypot(c.el, wanted(c.el)) && !leaveBlank(c.el) && betterLabel(c));
  };
  const firstNormal = shown.find(function (c) { return !trap(c); });
  if (firstNormal) shown = shown.filter(function (c) { return !trap(c) || c.s - firstNormal.s > 10; });
  // A disabled winner refuses the fill; only an enabled field of equal score stands in.
  const best = shown.find(function (c) { return c.s === shown[0].s && !unsent(c.el); }) || shown[0];
  if (unsent(best.el)) return refuse(best.el);
  // Two fields each named by their own label, neither favoured: guessing would
  // put the value in the wrong one. only_empty skips them; trusted typing posts
  // real input, so it types nothing.
  const cid = function (c) { return ident(c.el); };
  const tied = shown.filter(function (c) { return c.s >= 100 && c.s === best.s && (c === best || (!c.el.contains(best.el) && !best.el.contains(c.el))); }).slice(0, 3).map(cid);
  if (tied.length > 1 && (only || a.trusted)) return only ? { ok: true, skipped: "ambiguous", candidates: tied } : { ok: false, ambiguous: true, error: "several fields matched /" + a.label_pattern + "/i equally; narrow it, or use a selector or ref", candidates: tied };
  const host = isField(best.el) ? best.el : best.root, kept = keep(host, best.el);
  if (kept) return kept;
  const out = tryFill(host, best.el);
  if (!out) return { ok: false, error: ident(best.el) + " did not accept the text" };
  if (out.ok === false) return out;
  const rivals = shown.filter(function (c) { return best.s - c.s <= 10 && c.s >= 50; });
  if (rivals.length > 1) out.ambiguous = rivals.slice(0, 3).map(cid);
  if (flagged.indexOf(best) >= 0) out.warning = trapWarning(best.el) || undefined;
  return out;
}
`;

// Fields the page rejected, for the snapshot and click {readback}. A field is
// invalid when it (or, for a custom widget, the group or combobox around it)
// carries aria-invalid=true, or when it holds a value that fails its native
// constraints; an untouched blank required field is requiredEmpty, not invalid.
// The message comes from aria-errormessage, then an error-looking describedby
// target, then error text in the field's own box (never another field's), then
// the native validationMessage, then any other describedby text that is not the
// field's own label or placeholder.
const INVALID_LIB = String.raw`
const INV_CARRIER = "[role=group], [role=radiogroup], [role=combobox]";
const INV_OTHER = "input:not([type=hidden]), select, textarea, [role=combobox], [role=textbox], [role=radiogroup], [contenteditable]";
const invErrish = function (n) { return n.matches("[role=alert], [aria-live]:not([aria-live=off])") || /error|invalid|danger|feedback/i.test(attr(n, "class")); };
const invStandin = function (x) { return attr(x, "aria-hidden") === "true" && attr(x, "tabindex") === "-1"; };
function invNative(el) {
  if (!/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || /^(checkbox|radio|file)$/i.test(el.type || "")) return false;
  return String(el.value || "") !== "" && el.willValidate !== false && !!el.validity && !el.validity.valid;
}
// The element carrying aria-invalid for el (el itself, else the group or
// combobox around it; up only when asked), or el when it fails natively.
function invCarrier(el, up) {
  if (attr(el, "aria-invalid") === "true") return el;
  const w = up && el.parentElement && el.parentElement.closest(INV_CARRIER);
  if (w && attr(w, "aria-invalid") === "true") return w;
  return invNative(el) ? el : null;
}
// The highest ancestor (below the form, at most 5 up) holding no other field.
function invBox(el) {
  let box = el;
  for (let p = el.parentElement, i = 0; p && i < 5 && !/^(FORM|BODY|HTML)$/.test(p.tagName); p = p.parentElement, i++) {
    const other = Array.prototype.some.call(p.querySelectorAll(INV_OTHER), function (x) {
      return !el.contains(x) && !x.contains(el) && !invStandin(x) && !(el.type === "radio" && x.type === "radio" && x.name === el.name);
    });
    if (other) break;
    box = p;
  }
  return box;
}
function invMsg(el) {
  const root = el.getRootNode().getElementById ? el.getRootNode() : document;
  const own = [labelText(el), attr(el, "placeholder")].map(function (s) { return clip(s, 120); });
  const txt = function (n) { const t = n && vis(n) ? clip(textOf(n), 120) : ""; return t && own.indexOf(t) < 0 ? t : ""; };
  const byIds = function (k) { return attr(el, k).split(/\s+/).filter(Boolean).map(function (id) { return root.getElementById(id); }).filter(Boolean); };
  for (const n of byIds("aria-errormessage")) { const t = txt(n); if (t) return t; }
  const desc = byIds("aria-describedby");
  for (const n of desc) { if (invErrish(n) || n.querySelector("[role=alert], [class*=error], [class*=invalid]")) { const t = txt(n); if (t) return t; } }
  for (const n of invBox(el).querySelectorAll("*")) {
    if (n.contains(el) || desc.indexOf(n) >= 0 || n.matches(INV_OTHER) || !invErrish(n)) continue;
    const t = txt(n);
    if (t) return t;
  }
  if (invNative(el) && el.validationMessage) return clip(el.validationMessage, 120);
  for (const n of desc) { const t = txt(n); if (t) return t; }
  return "";
}
// Every rejected field in doc (the page's by default), outermost carrier only:
// [{el, name, msg}].
function invalidSet(doc) {
  doc = doc || document;
  const seen = [];
  const add = function (c) { if (c && seen.indexOf(c) < 0) seen.push(c); };
  doc.querySelectorAll("[aria-invalid=true], input, textarea, select").forEach(function (c) {
    if (attr(c, "aria-invalid") === "true" && !invStandin(c) && (vis(c) || (c.parentElement && vis(c.parentElement) && getComputedStyle(c).display !== "none"))) add(c);
    else if (invNative(c) && vis(c)) add(c);
  });
  const outer = seen.filter(function (c) { return !seen.some(function (o) { return o !== c && o.contains(c); }); });
  outer.sort(function (a, b) { return a.compareDocumentPosition(b) & 2 ? 1 : -1; });
  return outer.map(function (c) {
    let name = "";
    if (/^(checkbox|radio)$/.test(role(c))) {
      const g = c.closest("[role=radiogroup], [role=group], fieldset");
      const lg = g && g.tagName === "FIELDSET" && g.querySelector("legend");
      name = g ? labelText(g) || (lg ? clip(textOf(lg), 120) : "") : "";
    }
    return { el: c, name: name || labelText(c) || ident(c), msg: invMsg(c) };
  });
}
`;

// Chrome's editing command emits a trusted input event in an inactive tab,
// including when its window has no on-screen CG entry. It needs no mouse
// event, tab selection, window geometry, or AppKit focus change. Replaces el's
// whole value with text ("" deletes it). -> {ok, focused, trusted, value}; ok
// only when the command ran, a trusted input reached el, and el holds exactly text.
const EDIT_LIB = String.raw`
function editType(el, text) {
  let trusted = false;
  const onInput = function (e) { if (e.target === el && e.isTrusted) trusted = true; };
  el.addEventListener("input", onInput, true);
  try {
    el.focus({ preventScroll: true });
    const doc = el.ownerDocument;
    if (doc.activeElement !== el) return { ok: false, focused: false, trusted: false, value: String(el.value || "") };
    if (el.select) el.select();
    const accepted = doc.execCommand(text ? "insertText" : "delete", false, text);
    const value = String(el.value || "");
    return { ok: accepted === true && trusted && value === text, focused: true, trusted: trusted, value: value };
  } finally { el.removeEventListener("input", onInput, true); }
}
// Withdraws text typed with editType the same way; a plain value write only if that fails.
function editClear(el) {
  if (el.value && !editType(el, "").ok && el.value) { setNativeValue(el, ""); fire(el, ["input"]); }
}
`;

// A refused select takes its typed filter back out and puts the input's prior
// value and its companion's back. own (a refused read, after a press): only
// select's own typing, while the box still holds exactly what select typed and
// the companion what it held right after; a value the page wrote after the
// press (its pick, in its own format) stays. A miss pressed no option, so it
// also restores what opening the control cleared.
const UNTYPE_LIB = EDIT_LIB + String.raw`
function untype(s, own) {
  const t = s.typed;
  if (own && !(t && t.value === s.typedQ)) return;
  const comp = !own || (s.comp && s.comp.value === s.compTyped);
  if (s.typedTrusted) editClear(t);
  else if (t) { setNativeValue(t, ""); fire(t, ["input"]); }
  if (s.prior != null && s.input.value !== s.prior && (!own || t === s.input)) { setNativeValue(s.input, s.prior); fire(s.input, ["input", "change"]); }
  if (s.comp && s.comp.value !== s.priorComp && comp) setNativeValue(s.comp, s.priorComp);
}
`;

// Page activity since the last poll, for click {readback} and wait {quiet}: DOM
// mutations anywhere (takeRecords too, since the observer's callback may not
// have run between polls) and completed fetch/XHR requests, as resource timing
// entries. A request still in flight shows only once it completes. rbWatch keeps
// the state on window[key] under a fresh owner token, so a caller can tell its
// own state from one another perch server's call put there; one that is never
// read again stops its observer at the first mutation after `life` ms and marks
// itself dead.
const QUIET_LIB = TOK_LIB + String.raw`
function rbNet() {
  try { return performance.getEntriesByType("resource").filter(function (e) { return e.initiatorType === "fetch" || e.initiatorType === "xmlhttprequest"; }).length; }
  catch (e) { return 0; }
}
// s.away: the page changed outside the clicked submit button (s.btn). class and
// style stay out, as hover, focus and animation flip them, and so do busy flags
// on the armed form scope (s.form) or inside it, which a posting form sets.
const RB_HOLD_ATTRS = /^(disabled|aria-disabled|aria-busy|readonly)$/;
function rbSeen(s, r) {
  s.mut += r.length;
  if (!s.btn || s.away) return;
  for (let i = 0; i < r.length; i++) {
    const m = r[i];
    if (m.type === "attributes" && (m.attributeName === "class" || m.attributeName === "style")) continue;
    if (m.type === "attributes" && RB_HOLD_ATTRS.test(m.attributeName) && s.form && s.form.contains(m.target)) continue;
    if (!s.btn.contains(m.target)) { s.away = true; return; }
  }
}
// Only counts what happened, so any number of readers can call it.
function rbAct(s) {
  if (s.obs) rbSeen(s, s.obs.takeRecords());
  return s.mut + ":" + rbNet();
}
function rbBusy(s) {
  const act = rbAct(s), busy = act !== s.act;
  s.act = act;
  return busy;
}
function rbStop(s) { if (s && s.obs) s.obs.disconnect(); }
function rbWatch(s, key, life) {
  s.mut = 0; s.at = Date.now(); s.act = "0:" + rbNet(); s.tok = rbTok();
  try {
    s.obs = new MutationObserver(function (r) {
      if (window[key] !== s || Date.now() - s.at > life) { s.dead = true; return s.obs.disconnect(); }
      rbSeen(s, r);
    });
    s.obs.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  } catch (e) { s.obs = null; s.away = true; }
  window[key] = s;
}
`;

// A form's step indicator, "n/m" (or the current step's own text when it sits
// in no list), else null. Looks in the form and up to 2 ancestors, nearest
// first: aria-current=step, then a progressbar, then "Step 2 of 3" text.
const STEP_LIB = String.raw`
function stepRoots(scope) {
  const roots = [scope];
  for (let p = scope.parentElement, i = 0; p && i < 2 && !/^(BODY|HTML)$/.test(p.tagName); p = p.parentElement, i++) roots.push(p);
  return roots;
}
function stepOf(scope) {
  if (!scope || !scope.isConnected) return null;
  const roots = stepRoots(scope);
  // The outermost root holds every inner one, so a miss there settles them all.
  const marked = roots[roots.length - 1].querySelector("[aria-current=step], [role=progressbar][aria-valuenow][aria-valuemax]") ? roots : [];
  for (const r of marked) {
    const cur = r.querySelector("[aria-current=step]");
    if (!cur) continue;
    const li = cur.closest("li, [role=listitem]");
    const list = li && li.parentElement;
    if (list) {
      const items = Array.prototype.filter.call(list.children, function (c) { return c.matches("li, [role=listitem]"); });
      return (items.indexOf(li) + 1) + "/" + items.length;
    }
    return clip(textOf(cur), 40) || null;
  }
  for (const r of marked) {
    const bar = r.querySelector("[role=progressbar][aria-valuenow][aria-valuemax]");
    if (bar) return attr(bar, "aria-valuenow") + "/" + attr(bar, "aria-valuemax");
  }
  for (const r of roots) {
    const m = /step\s+(\d+)\s+(?:of|de|\/)\s+(\d+)/i.exec(String(r.textContent || "").replace(/\s+/g, " ").trim().slice(0, 200));
    if (m) return m[1] + "/" + m[2];
  }
  return null;
}
`;

// click {readback}: the pre-click text, state and url live on window.__perch_rb until read.
// The state catches toggles that change no text: ARIA flags, disabled and the
// checked/selected/value of controls on the element and its first 50
// descendants. Classes count only when they are state names (not hover, focus
// or animation ones) and still hold on the next poll, so transient effects
// don't pass for a change.
const READBACK_LIB = QUIET_LIB + INVALID_LIB + STEP_LIB + String.raw`
function rbText(sel) { const n = document.querySelector(sel); return n ? clip(textOf(n), 300) : null; }
// noOff leaves out the disabled flags, which a form sets while it posts.
function rbSig(sel, noOff) {
  const n = document.querySelector(sel);
  if (!n) return null;
  const els = [n].concat(Array.prototype.slice.call(n.querySelectorAll("*"), 0, 50));
  return els.map(function (el) {
    const f = ["aria-pressed", "aria-checked", "aria-selected", "aria-expanded"].map(function (k) { return el.getAttribute(k); });
    if (!noOff) f.push(!!el.disabled);
    if (el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA") f.push(el.checked, el.type === "password" ? el.value.length : el.value);
    if (el.tagName === "OPTION") f.push(el.selected);
    return JSON.stringify(f);
  }).join("|");
}
function rbCls(sel) {
  const n = document.querySelector(sel);
  if (!n) return null;
  const els = [n].concat(Array.prototype.slice.call(n.querySelectorAll("*"), 0, 50));
  return els.map(function (el) {
    return String(el.getAttribute("class") || "").split(/\s+/).filter(function (c) {
      return c && !/hover|focus|anim|transition|ripple|spin/i.test(c);
    }).sort().join(" ");
  }).join("|");
}
const RB_FIELDS = "input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]), textarea, select, [contenteditable]:not([contenteditable=false])";
const rbShown = function (n) { if (!n || !n.isConnected) return false; const b = n.getBoundingClientRect(); return b.width > 0 || b.height > 0; };
// The clicked element's form: its <form>, else a modal around it, else the
// nearest ancestor (at most 8 up, below body) holding 2 or more fields.
function rbScope(el) {
  const f = (el.form && el.form.tagName === "FORM" ? el.form : null) || el.closest("form") || el.closest("[role=dialog][aria-modal=true], dialog[open]");
  if (f) return f;
  for (let p = el.parentElement, i = 0; p && i < 8 && !/^(BODY|HTML)$/.test(p.tagName); p = p.parentElement, i++) {
    if (p.querySelectorAll(RB_FIELDS).length >= 2) return p;
  }
  return null;
}
// Visible alert and live-region texts that are not a field's own error: not
// inside a field, not a field's describedby/errormessage target, and not
// repeating an invalid field's message.
function rbAlerts(inv) {
  const own = new Set(), msgs = inv.map(function (c) { return c.msg; }).filter(Boolean);
  document.querySelectorAll("[aria-describedby], [aria-errormessage]").forEach(function (f) {
    (attr(f, "aria-describedby") + " " + attr(f, "aria-errormessage")).split(/\s+/).forEach(function (id) { if (id) own.add(id); });
  });
  const out = [];
  document.querySelectorAll("[role=alert], [aria-live=assertive], [aria-live=polite]").forEach(function (n) {
    if ((n.id && own.has(n.id)) || (n.parentElement && n.parentElement.closest(RB_FIELDS)) || !vis(n)) return;
    const t = clip(textOf(n), 140);
    if (t && msgs.indexOf(t) < 0 && out.indexOf(t) < 0) out.push(t);
  });
  return out;
}
// The scope and the fieldsets and fields in it that show a busy flag: aria-busy,
// disabled, aria-disabled or readonly.
function rbHeld(scope) {
  const els = [scope].concat(Array.prototype.slice.call(scope.querySelectorAll("fieldset, [aria-busy], [aria-disabled], " + RB_FIELDS)));
  return els.filter(function (el) {
    return attr(el, "aria-busy") === "true" || attr(el, "aria-disabled") === "true" || !!el.disabled || !!el.readOnly;
  });
}
const rbBtn = function (el) { return el && el.closest("button, input[type=submit], input[type=button], [role=button]"); };
// A control that submits: type=submit, or a typeless <button> in a form. Other
// buttons ("Same as mailing address") that disable fields have that as their outcome.
function rbSubmits(b) {
  if (!b || !/^submit$/i.test(b.type || "")) return false;
  return b.tagName === "INPUT" || b.hasAttribute("type") || !!b.form;
}
function rbArm(el) {
  let s;
  const sel = A.readback;
  try { s = { sel: sel, text: rbText(sel), sig: rbSig(sel), sigOn: rbSig(sel, true), cls: rbCls(sel), url: location.href, inv: invalidSet() }; }
  catch (e) { return { ok: false, error: "bad readback selector: " + A.readback }; }
  const scope = el ? rbScope(el) : null;
  if (scope && rbShown(scope)) {
    s.form = scope;
    s.step = stepOf(scope);
    s.alerts = rbAlerts(s.inv);
    const b = rbBtn(el);
    if (rbSubmits(b)) { s.held = rbHeld(scope); s.btn = b; s.btnText = textOf(b); s.btnOff = !!b.disabled; }
  }
  rbStop(window.__perch_rb);
  s.quiet = 0;
  s.calm = Date.now();
  rbWatch(s, "__perch_rb", 10000);
  return { ok: true, tok: s.tok };
}
`;

// file_upload's drop path. U is the upload's state, kept on window.__perch_up
// between calls: the DataTransfer, the zone, the input under watch and its
// MutationObserver, how often the file name was on the page before, and how
// many fetch/XHR requests had completed (resource timing) before the file was set.
// It also holds its call's key and owner token (rbTok), since another perch
// server's file_upload on the tab replaces it; pending while an unwired input
// waits for Node's drop fallback, done once a drop ran on it.
const UPLOAD_LIB = String.raw`
const has = function (el) { return !!el.files && el.files.length === 1 && el.files[0].name === A.name; };
function nameCount(name) { return textOf(document.body).split(name).length - 1; }
function upNet() {
  try { return performance.getEntriesByType("resource").filter(function (e) { return e.initiatorType === "fetch" || e.initiatorType === "xmlhttprequest"; }).length; }
  catch (e) { return 0; }
}
function uploadSeen(name, U) {
  if (U.obs && U.obs.takeRecords().some(function (r) { return r.target !== U.input; })) U.moved = true;
  return U.moved || (U.net != null && upNet() > U.net) || deepAll("input[type=file]").some(function (el) { return el !== U.input && has(el); }) || nameCount(name) > U.names;
}
`;

// The drop itself, sent only by the phases that drop or verify a drop. A drop's
// own evidence, for composers that show only a preview: after the drop, a new
// img/video/canvas in the zone's dialog or 5 ancestors, a blob: (or image-sized
// data:) source anywhere, or a finished fetch/XHR to an upload-like URL. A
// drag-over class, other requests or a tiny placeholder don't count.
const UPLOAD_DROP_LIB = String.raw`
function upReqs() {
  try { return performance.getEntriesByType("resource").filter(function (e) { return e.initiatorType === "fetch" || e.initiatorType === "xmlhttprequest"; }); }
  catch (e) { return []; }
}
const upShown = function (name, U) { return deepAll("input[type=file]").some(function (el) { return el !== U.input && has(el); }) || nameCount(name) > U.names; };
const UP_URL = /upload|attach|\/media\b|\bfiles?\b|amazonaws|googleapis/i;
const blobby = function (s) { return /^blob:/i.test(s) || (/^data:/i.test(s) && s.length > 2048); };
function upArm(U) {
  let s = U.zone.closest("dialog, [role=dialog]");
  if (!s) { s = U.zone; for (let k = 0; k < 5 && s.parentElement && s.parentElement !== document.body; k++) s = s.parentElement; }
  U.scope = s;
  U.net = upReqs().length;
  if (typeof MutationObserver !== "function") return;
  const o = U.obs = new MutationObserver(function () {});
  o.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["src"] });
  setTimeout(function () { o.disconnect(); }, 10000);
}
function upTook(U) {
  if (U.obs) U.obs.takeRecords().forEach(function (r) {
    if (r.type === "attributes") { if (blobby(attr(r.target, "src"))) U.prev = true; return; }
    Array.prototype.forEach.call(r.addedNodes, function (n) {
      if (n.nodeType !== 1) return;
      const m = Array.prototype.slice.call(n.querySelectorAll("img,video,canvas,source"));
      if (n.matches("img,video,canvas,source")) m.push(n);
      if (m.some(function (e) { return blobby(attr(e, "src")) || (e.tagName !== "SOURCE" && U.scope.contains(e)); })) U.prev = true;
    });
  });
  if (U.prev) return "preview";
  return upReqs().slice(U.net).some(function (e) { return UP_URL.test(e.name || ""); }) ? "request" : null;
}
// Not every engine takes dataTransfer in a DragEvent init, so it is pinned on
// the event when it didn't stick.
function dropOn(U) {
  upArm(U);
  const b = U.zone.getBoundingClientRect();
  const init = { bubbles: true, cancelable: true, composed: true, clientX: b.left + b.width / 2, clientY: b.top + b.height / 2 };
  ["dragenter", "dragover", "drop"].forEach(function (t) {
    let ev;
    try { ev = new DragEvent(t, Object.assign({ dataTransfer: U.dt }, init)); } catch (e) { ev = new Event(t, init); }
    if (ev.dataTransfer !== U.dt) Object.defineProperty(ev, "dataTransfer", { value: U.dt });
    U.zone.dispatchEvent(ev);
  });
  const shown = upShown(A.name, U), took = !shown && (U.took = upTook(U));
  const r = { ok: shown || !!took, dropped: true, el: ident(U.zone), shown: shown, tok: U.tok };
  if (took) r.took = took;
  if (!r.ok) r.error = "nothing took the file dropped on " + r.el + ": no file name, preview or upload request showed and no file input holds it";
  return r;
}
`;

// A later phase must not drop, empty or read another call's upload state.
const UPLOAD_OWN_LIB = ownLib("up", "__perch_up", "A.name");

// Clicks that open a new tab. blankHref: the absolute http(s) URL a link (not a
// download) or a form's submit button aimed at _blank opens by default, else
// null. watchOpen, for one synchronous click: the first window.open call's URL
// and whether the browser returned a window, and whether the click's default
// was cancelled.
// off() takes both hooks away (window.open goes back only if still ours).
// In Chromium page JS runs in an isolated world, so page handlers call their own
// window.open and only Safari's are seen.
const BLANK_LIB = String.raw`
function blankHref(el) {
  const a = el.closest("a[href]");
  if (a) return /^_blank$/i.test(a.getAttribute("target") || "") && /^https?:/i.test(a.href) && !a.hasAttribute("download") ? a.href : null;
  const b = el.closest("button, input");
  if (!b || !b.form || !/^(submit|image)$/i.test(b.type || "")) return null;
  const target = b.hasAttribute("formtarget") ? b.getAttribute("formtarget") : b.form.getAttribute("target");
  const url = b.hasAttribute("formaction") ? b.formAction : b.form.action;
  return /^_blank$/i.test(target || "") && /^https?:/i.test(url) ? url : null;
}
function watchOpen() {
  const st = { url: null, got: false, cancelled: false };
  const own = Object.prototype.hasOwnProperty.call(window, "open"), orig = window.open;
  const wrap = function (u) {
    const w = orig.apply(window, arguments);
    if (st.url == null) {
      try { st.url = new URL(u == null || u === "" ? "about:blank" : String(u), location.href).href; } catch (e) { st.url = String(u); }
      st.got = w != null;
    }
    return w;
  };
  const onClick = function (e) { st.cancelled = e.defaultPrevented; };
  window.open = wrap;
  window.addEventListener("click", onClick);
  st.off = function () {
    window.removeEventListener("click", onClick);
    if (window.open !== wrap) return;
    if (own) window.open = orig; else delete window.open;
  };
  return st;
}
`;

const CLICK_YET = String.raw`
// Refused before anything was sent (nothing matched, or natively disabled):
// Node may wait for the element and run the call again (settle).
function clickYet(o) { if (o.ok === false && !o.candidates && !/^bad selector/.test(o.error)) o.__perch_unsent = location.href; return o; }
`;
const CLICK_BODY = CLICK_LIB + CLICK_YET + String.raw`
const clickNow = function (el, blank) {
  const rb = A.readback ? rbArm(el) : null;
  if (rb && !rb.ok) return rb;
  const w = watchOpen();
  try { el.click(); } finally { w.off(); }
  const out = { ok: true, el: ident(el) };
  if (rb) out.rbTok = rb.tok;
  if (blank && w.cancelled) out.cancelled = true;
  if (w.url != null && w.got) { out.opened = { url: w.url }; out.note = "list_tabs to find it"; }
  else if (w.url != null) { out.blocked = true; out.href = w.url; }
  return out;
};
const r = resolveClick(A);
if (r.out) return clickYet(r.out);
const el = r.el, off = inertCtl(el);
if (off) return clickYet(inertOut(off));
const href = A.probe && blankHref(el);
if (!href) return clickNow(el, false);
const held = window.__perch_blank;
if (held && !held.done && Date.now() - held.at < 10000) {
  if (!held.clash) window.__perch_blank = { clash: true, at: Date.now() };
  return { ok: false, error: "another perch call on this tab is mid-click; nothing was clicked, retry" };
}
const tok = rbTok();
window.__perch_blank = { tok: tok, at: Date.now(), run: function () { return el.isConnected ? clickNow(el, true) : null; } };
return { ok: true, blank: { href: href }, tok: tok };
`;

// Trusted input: find the element, scroll it into view, estimate its screen
// point, and arm listeners: mousemove for calibration, mousedown for `hit`.
// Estimate: screen origin + browser chrome (outer - inner, assumed left and top)
// + the element's center. A hidden tab's screenX/outerWidth are stale, so it
// asks to retry until the tab is visible. An element that is or sits under an
// embedded frame is refused: frame controls take an fN ref.
// A trusted click's recorder (window.__perch_trusted) is one per document, and a
// mouse event names no caller. Each probe replaces it under a fresh owner token,
// and the check answers that token (rec) for the caller to compare with its
// probe's: a call whose recorder another replaced is not verified. A press that
// lands off the recorder's element is only noted (miss) and the recorder keeps
// listening, and a check disarms only a recorder that saw its press: another
// call's press or check arriving first costs this call nothing. One left armed
// is disarmed by the next probe.
export const TRUSTED_TAKEN = "the press was sent, but another perch call on this tab took over its recorder; the outcome is not verified";
const TRUSTED_REC_LIB = String.raw`
const prev = window.__perch_trusted;
if (prev && prev.off) prev.off();
window.__perch_tok_n = (window.__perch_tok_n | 0) + 1;
const st = window.__perch_trusted = { tok: window.__perch_tok_n + "." + Math.random().toString(36).slice(2, 10), down: null, moves: [] };
`;
const TRUSTED_PROBE_HEAD = CLICK_LIB + String.raw`
if (document.visibilityState === "hidden") return { ok: false, retry: "hidden" };
let el, selTok;
if (A.select) {
  // select {trusted}: the control select pressed, or the option it picked (gone once its list closed).
  const s = window.__perch_select;
  if (!s) return { ok: false, error: "select state lost (did the page navigate?)" };
  selTok = s.tok;
  el = A.select === "option" ? s.optEl : s.openEl;
  if (A.select === "option" && !(el && el.isConnected && vis(el))) return { ok: false, gone: true, tok: selTok };
} else if (A.ref || A.selector || !A.forFill) {
  const r = A.ref || A.selector ? resolveEl(A) : clickableByLabel(A);
  if (r.out) return r.out;
  el = r.el;
  const off = !A.forFill && inertCtl(el);
  if (off) return inertOut(off);
} else {
  // fill by label: the field TRUSTED_LABEL_LIB held.
  el = taNow && !taLost && taNow.held ? taNow.el : null;
  if (!el || !el.isConnected) return { ok: false, error: "the page changed before the trusted entry; not filled" };
}
if (A.forFill && el.tagName !== "INPUT" && el.tagName !== "TEXTAREA") return { ok: false, error: "fill {trusted:true} types into plain inputs/textareas only; rich editors work without trusted" };
if (A.forFill && (el.disabled || el.readOnly)) return { ok: false, error: ident(el) + " is disabled or read-only" };
const FRAMED = " is or lies under an embedded frame; reach frame controls through accessibility_snapshot {frames:true} and click an fN ref with trusted:true";
const inFrame = function (e) { return !!(e && e.closest && e.closest("iframe, frame, object, embed")); };
if (inFrame(el)) return { ok: false, error: ident(el) + FRAMED };
// A same-origin frame's row: its box is in the frame's viewport, not the page's.
if (el.ownerDocument !== document) return { ok: false, error: ident(el) + " lies in an embedded frame, where trusted input can't aim; use it without trusted" };
try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch (e) {}
const r = el.getBoundingClientRect();
if (!r.width || !r.height) return { ok: false, error: ident(el) + " has no size (hidden or offscreen)" };
const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
function hitsOwn(el, hit, x, y) {
  for (let n = 0; hit.shadowRoot && hit.shadowRoot.elementFromPoint && n < 20; n++) {
    const d = hit.shadowRoot.elementFromPoint(x, y);
    if (!d || d === hit) break;
    hit = d;
  }
  const holds = function (a, b) { for (let p = b; p; p = p.parentNode || p.host) if (p === a) return true; return false; };
  if (holds(el, hit) || holds(hit, el)) return true;
  const lab = hit.closest && hit.closest("label");
  return !!lab && (lab.control === el || Array.prototype.indexOf.call(el.labels || [], lab) >= 0 || (!!lab.id && attr(el, "aria-labelledby").split(/\s+/).indexOf(lab.id) >= 0));
}
const atPt = document.elementFromPoint && document.elementFromPoint(cx, cy);
if (inFrame(atPt)) return { ok: false, error: ident(el) + FRAMED };
// el under another element (an overlay, a cookie banner, a menu left open over
// select's popup): the OS would deliver the press to that element, so nothing
// is posted. The hit is taken deep, since the document retargets one inside a
// shadow tree to its host; a host whose tree holds el, and el's own label, are el's too.
// A click's cover is refused after Accessibility's hit test, which names a frame
// (a closed shadow root's, which page JS sees only as its host) more usefully.
const cover = atPt && !hitsOwn(el, atPt, cx, cy) ? ident(el) + " is covered by " + ident(atPt) : null;
if (cover && (A.select || A.forFill)) return { ok: false, covered: true, error: cover + (A.select ? "; nothing was clicked or picked" : "; nothing was typed") };
` + TRUSTED_REC_LIB + String.raw`st.el = el;
`;
// A click that opens a new tab also records whether the page cancelled it.
const TRUSTED_PROBE_TAIL = BLANK_LIB + String.raw`if (A.forFill && !A.background) { setNativeValue(el, ""); fire(el, ["input"]); }
const href = !A.forFill && !A.select ? blankHref(el) : null;
const onMove = function (e) { if (st.moves.length < 20) st.moves.push([e.clientX, e.clientY, e.screenX, e.screenY]); };
// A mousedown on el, inside it (shadow trees too), or on a label of el's or one
// wrapping it lands on el: a click there activates it.
// pointerdown as well as mousedown: a page that cancels pointerdown (Figma's file
// cards) suppresses the press's mousedown but still acts on the click.
const onDown = function (e) {
  const p = e.composedPath(), lab = p[0].closest && p[0].closest("label");
  if (!(p.indexOf(el) >= 0 || !!lab && (lab.contains(el) || [].indexOf.call(el.labels || [], lab) >= 0))) { st.miss = true; return; }
  st.down = true;
  window.removeEventListener("pointerdown", onDown, true);
  window.removeEventListener("mousedown", onDown, true);
};
const onClick = function (e) { st.cancelled = e.defaultPrevented; };
window.addEventListener("mousemove", onMove, true);
window.addEventListener("pointerdown", onDown, true);
window.addEventListener("mousedown", onDown, true);
if (href) window.addEventListener("click", onClick);
st.off = function () { window.removeEventListener("mousemove", onMove, true); window.removeEventListener("pointerdown", onDown, true); window.removeEventListener("mousedown", onDown, true); window.removeEventListener("click", onClick); };
return {
  ok: true,
  el: ident(el),
  blank: href ? { href: href } : undefined,
  x: window.screenX + (window.outerWidth - window.innerWidth) + cx,
  y: window.screenY + (window.outerHeight - window.innerHeight) + cy,
  cx: cx,
  cy: cy,
  iw: window.innerWidth,
  ih: window.innerHeight,
  tok: selTok,
  rec: st.tok,
  cover: cover || undefined,
};`;

// fill's probe also records a typeahead (as TRUSTED_FILL_BG does) before the
// field is cleared, so the check can hand it to the pick. Its answer's tok is
// that state's owner token.
const TRUSTED_FILL_PROBE_TA = String.raw`
if (A.forFill) {
  const ta = isTypeahead(el) && taParts(el);
  if (ta) {
    selTok = rbTok();
    window.__perch_ta = { key: taKey, tok: selTok, el: el, comp: ta.comp, pop: ta.pop, prior: el.value, priorComp: ta.comp && ta.comp.value };
  } else if (taNow && !taLost) window.__perch_ta = null;
}
`;

// fill {trusted, label_pattern}: plain fill's ranking (fillOne) picks the field
// and holds it on __perch_ta, or answers its miss, refusal or tie, before
// TA_OWN_LIB reads the state. The trusted scripts after it take the held field.
const TRUSTED_LABEL_LIB = FILL_LIB + String.raw`
const lpHeld = fillOne(A);
if (!lpHeld.pending) return lpHeld;
`;

// Background trusted fill through the editing command (EDIT_LIB).
// A.held: the field a fill_fields pass resolved for a trusted entry and
// held on __perch_ta, taken once. A plain one that lands joins that batch's
// __perch_ff at A.at, so later passes recheck it as they do their own.
// A held entry's answers carry the held state's owner token, which a
// typeahead's own state keeps. By label, TRUSTED_LABEL_LIB holds the field
// first, as a fill_fields pass does.
const TRUSTED_FILL_BG = String.raw`
let el;
const holding = A.held || (!!A.label_pattern && !A.ref && !A.selector);
const h = holding ? taNow : null;
if (holding) {
  if (taLost) return taLost;
  el = h && h.held && h.el;
  if (!el || !el.isConnected) return { ok: false, error: "the page changed before the trusted entry; not filled" };
  h.held = false;
} else {
  const r = resolveEl(A);
  if (r.out) return r.out;
  el = r.el;
}
if (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA") return { ok: false, el: ident(el), error: "trusted fill takes inputs/textareas only; use plain fill" };
if (el.disabled || el.readOnly) return { ok: false, error: ident(el) + " is disabled or read-only" };
// A typeahead keeps only a picked suggestion: Node picks after the lookup.
const ta = isTypeahead(el) && taParts(el);
const tok = h ? h.tok : ta ? rbTok() : undefined;
if (ta) window.__perch_ta = { key: taKey, tok: tok, el: el, comp: ta.comp, pop: ta.pop, text: A.text, prior: el.value, priorComp: ta.comp && ta.comp.value };
const e = editType(el, A.text);
if (!e.focused) return { ok: false, error: ident(el) + " did not accept focus" };
if (e.ok && ta) {
  el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: A.text.slice(-1) }));
  return { pending: true, trusted: true, tok: tok };
}
// A number or spinbutton holding the same number landed (06 the widget shows
// as 6). A widget that commits on focusout (a date part) takes the value only
// once focus leaves it.
if (e.trusted && (el.type === "number" || attr(el, "role") === "spinbutton") && /\d/.test(e.value) && +e.value === +A.text) e.ok = true;
// A phone mask that reformats the same digits holds them (plain fill's rule).
if (e.trusted && sameNumber(e.value, A.text)) e.ok = true;
if (e.ok) { el.blur(); e.value = String(el.value || ""); }
const ff = A.held && e.ok && window.__perch_ff;
if (ff) {
  for (const k in ff.items) if (ff.items[k].el === el) delete ff.items[k];
  ff.items[A.at] = { el: el, want: el.value, text: A.text, id: ident(el), kind: "plain", f: A.f, key: { id: el.id, name: el.name, form: el.form }, shown: vis(el) };
  if (!("form" in ff)) ff.form = el.form || el.closest("form");
}
return { ok: e.ok, trusted: e.trusted, value: e.value, el: ident(el), ...(h ? { tok: tok } : {}), ...(e.ok ? {} : { error: "background editing did not produce the requested trusted input" }) };
`;

export const SHOT_BUSY = "screenshot: another perch call on this tab is mid-screenshot; nothing was scrolled or captured, retry";

export const PAGE_SCRIPTS = {
  get_text: String.raw`
const r = resolveEl(A, A.html ? "html" : "body");
if (r.out) return r.out;
const s = A.html ? r.el.outerHTML : textOf(r.el);
if (A.offset === 0 && s.length <= A.maxChars) return s;
return s.slice(A.offset, A.offset + A.maxChars) + "\n[truncated: chars " + A.offset + "-" + Math.min(A.offset + A.maxChars, s.length) + " of " + s.length + "]";
`,

  // Line format: "# {header json}", then "<ref> <role> <json name> key=<json>... flags".
  snapshot: INVALID_LIB + STEP_LIB + TA_BOX_LIB + CENSUS_LIB + EMBED_LIB + String.raw`
const refs = {};
// A diff: A.since is the rid of the asking server's last snapshot of this tab.
// While that map is still the page's latest, under the same filters, an element
// it named and this snapshot shows again keeps its ref, and only new or changed
// rows print. Anything else is a full snapshot.
const fkey = JSON.stringify([A.max, A.role, A.query]);
const prev = window.__perch_rows;
const carry = A.since && window.__perch_refsId === A.since && prev && prev.rid === A.since && prev.f === fkey && window.__perch_refs ? new Map() : null;
const prevRefs = window.__perch_refs;
if (carry) { for (const k in prevRefs) carry.set(prevRefs[k], k); }
window.__perch_refs = refs;
// el.labels searches the whole tree for label[for] on every read. The snapshot
// changes nothing, so a field with an id takes its labels from one scan per
// root when that scan settles them: one label for its id, which is its own,
// and no wrapping label.
const labelMaps = new Map();
LABELS = function (el) {
  if (!el.id || !("labels" in el) || (el.tagName === "INPUT" && /^hidden$/i.test(el.type))) return el.labels;
  const root = el.getRootNode();
  if (root.nodeType !== 9 && root.nodeType !== 11) return el.labels;
  let m = labelMaps.get(root);
  if (!m) {
    m = new Map();
    for (const l of root.querySelectorAll("label[for]")) m.set(l.htmlFor, m.has(l.htmlFor) ? null : l);
    labelMaps.set(root, m);
  }
  if (el.closest("label")) return el.labels;
  if (!m.has(el.id)) return [];
  const l = m.get(el.id);
  return l && root.getElementById(el.id) === el ? [l] : el.labels;
};
// Names this map for the server that asked: its ref calls carry it back as
// A.rid, so a ref meets only the map it came from.
const rid = window.__perch_refsId = Math.random().toString(36).slice(2, 10) || "0";
// Refs continue one counter per document, shared by every perch server, from a
// base its load time picks, so a ref from any earlier snapshot names no row here.
if (!Number.isSafeInteger(window.__perch_refN) || window.__perch_refN < 0 || window.__perch_refN > 1e9) window.__perch_refN = Math.floor((window.__perch_refN === undefined ? ((window.performance || {}).timeOrigin || 0) : Date.now() * 7) % 900);
const n0 = window.__perch_refN;
const OWN = 'a[href], button, input:not([type=hidden]), textarea, select, [tabindex]:not([tabindex="-1"]), h1, h2, h3, h4, h5, h6, [contenteditable]:not([contenteditable=false]), summary';
const SEL = OWN + ", [role]";
// Structure and live-region roles name nothing to act on: such an element gets
// a row only when OWN lists it anyway, or the caller asks for its role.
const INERT = /^(main|navigation|banner|contentinfo|complementary|region|form|search|article|section|document|feed|list|listitem|directory|presentation|none|generic|group|img|image|figure|separator|status|log|marquee|timer|note|paragraph|blockquote|caption|code|emphasis|strong|term|definition|time|mark|table|rowgroup|cell|tabpanel|toolbar|tooltip)(\s|$)/;
const roles = A.role == null ? null : [].concat(A.role);
const q = JSON.stringify;
const origin = location.origin;
// A query tests each line without its ref and keeps counting matches past max.
const re = A.query == null ? null : new RegExp(A.query, "i");
const lines = [];
// Judged as fill judges it: visible text excuses sr-only styling only on a
// field the form wants filled.
function decoy(el) { return trapLike(el, wanted(el)); }
function describe(el, r, name) {
  const tag = el.tagName;
  let line = r + " " + q(name);
  const kv = function (k, v) { line += " " + k + "=" + q(v); };
  if (r === "heading") { const m = /^H([1-6])$/.exec(tag); kv("level", m ? Number(m[1]) : Number(attr(el, "aria-level")) || 0); }
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag) && el.name) kv("name", el.name);
  if (tag === "INPUT") { const t = (el.type || "text").toLowerCase(); if (!/^(text|checkbox|radio|button|submit)$/.test(t)) kv("type", t); }
  else if (tag === "TEXTAREA") kv("type", "textarea");
  if (tag === "SELECT") {
    const o = [];
    for (const opt of el.options) { if (o.length >= 30) break; const t = clip(opt.text, 60); if (t && t !== "--") o.push(t); }
    if (o.length) kv("options", o);
    if (!nothingChosen(el)) kv("value", clip(el.options[el.selectedIndex].text, 200));
  } else if (r === "textbox" && el.value) {
    // A password never reaches the agent's context: only its length does.
    if (tag === "INPUT" && (el.type || "").toLowerCase() === "password") line += " chars=" + el.value.length;
    else kv("value", clip(el.value, 200));
  }
  else if (r === "combobox" && tag === "INPUT") { const v = el.value ? clip(el.value, 200) : shownValue(el); if (v) kv("value", v); }
  else if (customBox(el) && !nothingChosen(el)) { const v = clip(textOf(pickBox(el)), 200); if (v !== name) kv("value", v); }
  if (r === "link") {
    let h = el.href || "";
    if (h.indexOf(origin + "/") === 0) h = h.slice(origin.length);
    kv("href", h.length > 150 ? h.slice(0, 150) + "…" : h);
  }
  if (el.required || attr(el, "aria-required") === "true") line += " required";
  if (el.checked || attr(el, "aria-checked") === "true") line += " checked";
  if (attr(el, "aria-pressed") === "true") line += " pressed";
  if (attr(el, "aria-selected") === "true") line += " selected";
  if (el.disabled) line += " disabled";
  if (attr(el, "aria-expanded") === "true") line += " expanded";
  if (unpicked(el)) line += " unpicked";
  if (invCarrier(el, false)) { line += " invalid"; const m = invMsg(el); if (m) kv("error", m); }
  return line;
}
// Same-origin frames' documents are walked after the page's own, their rows
// marked with the frame's index in the header's iframes.
const embedded = embeds();
const frameDocs = new Map();
embedded.forEach(function (e, i) { if (e.same && e.f.contentDocument) frameDocs.set(e.f.contentDocument, i); });
function frameTag(el) { return el.ownerDocument === document ? "" : " frame=" + frameDocs.get(el.ownerDocument); }
let act = document.activeElement;
while (act && act.shadowRoot && act.shadowRoot.activeElement) act = act.shadowRoot.activeElement;
for (let inner; act && (inner = embedded.some(function (e) { return e.same && e.f === act; }) ? act.contentDocument : null) && inner.activeElement && inner.activeElement !== inner.body;) {
  act = inner.activeElement;
  while (act.shadowRoot && act.shadowRoot.activeElement) act = act.shadowRoot.activeElement;
}
const DLG = "[role=dialog], [aria-modal=true], dialog[open]", marks = Array.from(document.querySelectorAll("form, " + DLG));
const dlgs = marks.filter(function (el) { return el.matches(DLG) && vis(el); });
// A modal the site made blocking: the one visible modal <dialog> (top layer), or
// aria-modal box over a background under inert or aria-hidden. An unfiltered
// snapshot lists only its rows and what the site left live (a portaled
// dropdown); behind counts the rest, unchecked. A modal with no rows of its own
// scopes nothing.
function topModal(el) { try { return el.tagName === "DIALOG" && el.matches(":modal"); } catch (e) { return false; } }
function up(n) { return n.parentNode || (n.nodeType === 11 ? n.host : n.nodeType === 9 && n.defaultView ? n.defaultView.frameElement : null); }
const mods = A.role == null && A.query == null ? dlgs.filter(function (d) { return topModal(d) || attr(d, "aria-modal") === "true"; }) : [];
let scope = mods.length === 1 && (mods[0].matches(SEL) || mods[0].querySelector(SEL)) ? mods[0] : null, behind = 0;
const native = !!scope && topModal(scope), dead = new Set();
if (scope && !native) {
  const above = new Set();
  for (let n = scope; n; n = up(n)) above.add(n);
  for (const r of deepAll("[inert], [aria-hidden=true]", null)) if (!above.has(r)) dead.add(r);
  if (!dead.size) scope = null;
}
function behindOf(el) {
  let hit = native;
  for (let n = el; n; n = up(n)) { if (n === scope) return false; if (!hit && dead.has(n)) hit = true; }
  return hit;
}
// Which rows a capped snapshot keeps first: 0, the focused element and an open
// dialog's; 1, form fields, and checkboxes, radios and submit buttons of a form.
function rank(el, r) {
  if (el === act || dlgs.some(function (d) { return d.contains(el); })) return 0;
  if (/^(textbox|searchbox|combobox|spinbutton|slider)$/.test(r)) return 1;
  if (/^(checkbox|radio|switch)$/.test(r)) return (el.form !== undefined ? el.form : el.closest("form")) ? 1 : 2;
  return r === "button" && el.form && /^(submit|image)$/.test(el.type) ? 1 : 2;
}
// Rows are taken by rank, then document order, until max, and print in
// document order. Without a query, once max rows are taken and one more shows,
// the rest are counted unchecked, so omitted is at most that many rows.
let n = n0, matched = 0, omitted = 0, issued = 0;
function newRef(el) { issued++; return carry && carry.has(el) ? carry.get(el) : String(++n); }
const tiers = [[], [], []], kept = [], cut = new Set(), shown = new Set();
let seq = 0;
// A nav of links only, 12 or more shown, without the focus, is one row mapping
// each link's ref to its name. Not with role or query.
const collapse = roles == null && !re;
let navC = null;
function navOnly(nav) {
  if (act && nav.contains(act)) return false;
  let k = 0;
  for (const c of nav.querySelectorAll(SEL)) { const r = role(c); if (r === "link") k++; else if (r !== "heading" && !(INERT.test(r) && !c.matches(OWN))) return false; }
  return k >= 12;
}
function walk(root) {
  for (const el of deepAll(collapse ? SEL + ", nav" : SEL, root)) {
    if (navC && navC.el.contains(el)) { if (role(el) === "link") navC.nav.push({ el: el, r: "link", i: seq++ }); continue; }
    const r = role(el);
    if (collapse && (r === "navigation" || (el.tagName === "NAV" && r === "generic")) && !(scope && behindOf(el)) && navOnly(el)) { navC = { el: el, r: "navigation", i: seq++, nav: [] }; tiers[rank(el, r)].push(navC); continue; }
    if (roles ? roles.indexOf(r) < 0 : INERT.test(r) && !el.matches(OWN)) continue;
    if (scope && behindOf(el)) { behind++; continue; }
    tiers[rank(el, r)].push({ el: el, r: r, i: seq++ });
  }
}
walk(null);
frameDocs.forEach(function (i, d) { walk(d); });
const order = tiers[0].concat(tiers[1], tiers[2]);
for (let k = 0; k < order.length; k++) {
  const c = order[k];
  if (!re && omitted) { omitted++; cut.add(c.el.ownerDocument); continue; }
  if (c.nav) {
    // Under 12 shown links, the nav's links take their own rows here.
    const vs = c.nav.filter(function (a) { return (a.v = snapVis(a.el) && !standIn(a.el)); });
    if (vs.length < 12) { order.splice.apply(order, [k + 1, 0].concat(vs)); continue; }
    c.vs = vs;
  } else if (!c.v && (!snapVis(c.el) || standIn(c.el))) continue;
  shown.add(c.el);
  if (re) {
    c.line = describe(c.el, c.r, accName(c.el)) + frameTag(c.el);
    if (!re.test(c.line)) continue;
    matched++;
  }
  if (kept.length < A.max) kept.push(c);
  else { omitted++; cut.add(c.el.ownerDocument); }
}
kept.sort(function (a, b) { return a.i - b.i; });
for (const c of kept) {
  const ref = newRef(c.el);
  refs[ref] = c.el;
  if (c.vs) {
    // Each link keeps a ref of its own, outside count and max.
    const ls = {};
    for (const a of c.vs) { const k = carry && carry.has(a.el) ? carry.get(a.el) : String(++n); refs[k] = a.el; ls[k] = clip(accName(a.el), 40); }
    c.line = describe(c.el, c.r, attr(c.el, "aria-label") || attr(c.el, "aria-labelledby") ? accName(c.el) : "") + " links=" + q(ls) + frameTag(c.el);
  }
  lines.push(ref + " " + (c.line || describe(c.el, c.r, accName(c.el)) + frameTag(c.el)));
}
// A frame counts as walked only when the cap left all its rows listed.
const walkedFrames = new Set();
frameDocs.forEach(function (i, d) { if (!cut.has(d)) walkedFrames.add(i); });
// The shown boxes around a hidden field, nearest first, up to one holding more
// than 5 fields: their label text names the field when nothing else does, and
// they hold the button that reveals it.
function sections(el) {
  const out = [];
  for (let p = el.parentElement, d = 0; p && d < 6 && !/^(FORM|MAIN|BODY|HTML)$/.test(p.tagName) && attr(p, "role") !== "main"; p = p.parentElement, d++) {
    if (p.querySelectorAll("input:not([type=hidden]), textarea, select, [contenteditable]").length > 5) break;
    if (vis(p)) out.push(p);
  }
  return out;
}
// A shown, enabled, non-submit button in the field's nearest section that has
// one: controlling the field first, then one suggesting typing ("Enter
// manually"), then one expanding something collapsed.
function revealer(el, secs) {
  for (const p of secs) {
    let best = null, rank = 3;
    for (const b of p.querySelectorAll("button, [role=button], input[type=button]")) {
      if (!vis(b) || isDisabled(b) || attr(b, "type").toLowerCase() === "submit") continue;
      const name = accName(b);
      if (!name || REVEAL_SKIP.test(name)) continue;
      const ctl = attr(b, "aria-controls").split(/\s+/).some(function (id) { const t = id && el.ownerDocument.getElementById(id); return !!t && t.contains(el); });
      const k = ctl ? 0 : REVEAL_TYPING.test(name) ? 1 : attr(b, "aria-expanded") === "false" ? 2 : 3;
      if (k < rank) { best = b; rank = k; }
    }
    if (best) return best;
  }
  return null;
}
// Rows for required-empty form fields no row shows, after the ordinary rows:
// at most 10, under the same role and query filters. A trap never gets one,
// nor a hidden twin of a shown field (a faded decoy, a mirror). One fill takes
// for shown (a faded combobox input in its painted box) is not flagged hidden.
function hiddenRows(cands) {
  const listed = new Map(), twins = new Set();
  for (const k in refs) { listed.set(refs[k], k); twins.add(role(refs[k]) + " " + accName(refs[k])); }
  let shown = 0;
  for (const el of cands) {
    if (shown >= 10) break;
    const r = role(el);
    if ((roles && roles.indexOf(r) < 0) || decoy(el)) continue;
    const secs = sections(el);
    let name = clip((isRadio(el) && question(el)) || labelText(el) || nearText(el) || attr(el, "placeholder"), 120);
    if (!name) for (const p of secs) { const t = clip(labelWords(p), 121); if (t && t.length <= 120) { name = clip(t, 80); break; } }
    if (!name) { const w = wantName(el); name = w.label || w.name || w.placeholder || w.type || w.id || w.role; }
    if (twins.has(r + " " + name)) continue;
    const seen = fieldVis(el);
    const line = describe(el, r, name) + (seen ? "" : " hidden") + frameTag(el);
    if (re && !re.test(line)) continue;
    matched++;
    if (issued >= A.max) { omitted++; continue; }
    shown++;
    const ref = newRef(el);
    refs[ref] = el;
    const b = seen ? null : revealer(el, secs);
    let bref = b && listed.get(b), bline = null;
    if (b && !bref && issued < A.max) { bref = newRef(b); refs[bref] = b; listed.set(b, bref); bline = bref + " " + describe(b, role(b), accName(b)) + frameTag(b); }
    lines.push(ref + " " + line + (bref ? " reveal=" + q(bref) : ""));
    if (bline) lines.push(bline);
  }
}
let form = null;
let forms = marks.filter(function (el) { return el.tagName === "FORM"; });
frameDocs.forEach(function (i, d) { forms = forms.concat(Array.from(d.querySelectorAll("form"))); });
forms = forms.filter(function (f) { return vis(f) && !(scope && behindOf(f)); });
if (forms.length) {
  let big = forms[0], most = -1;
  forms.forEach(function (f) { const k = f.querySelectorAll(FIELDS).length; if (k > most) { big = f; most = k; } });
  const c = census(big), loose = c.loose, empty = c.empty;
  form = { fields: c.fields.length, requiredEmpty: empty.length };
  if (loose.length) form.unpicked = loose.length;
  const inv = invalidSet(big.ownerDocument).filter(function (c) { return big.contains(c.el); }).length;
  if (inv) form.invalid = inv;
  const step = stepOf(big);
  if (step) form.step = step;
  const unseen = empty.filter(function (el) { return !shown.has(el) && !snapVis(el); });
  if (unseen.length) hiddenRows(unseen);
}
window.__perch_refN = n;
// An empty title and a complete readyState are the defaults the header leaves out.
const head = { rid: rid, url: location.href };
if (document.title) head.title = document.title;
if (document.readyState !== "complete") head.ready = document.readyState;
head.count = issued;
// For the frame walk's page-area match; Node drops them from the header.
if (A.frames) {
  head.iw = innerWidth; head.ih = innerHeight;
  // Content boxes of the frames walked here, so the frame walk skips them.
  const fr = embedded.filter(function (e, i) { return walkedFrames.has(i); }).map(function (e) {
    const b = e.f.getBoundingClientRect();
    let x = b.left + (e.f.clientLeft || 0), y = b.top + (e.f.clientTop || 0);
    for (let p = e.p; p; p = p.p) { const q = p.f.getBoundingClientRect(); x += q.left + (p.f.clientLeft || 0); y += q.top + (p.f.clientTop || 0); }
    return [x, y, e.f.clientWidth || b.width, e.f.clientHeight || b.height];
  });
  if (fr.length) head.fr = fr;
}
if (re) head.matched = matched;
if (omitted) head.omitted = omitted;
if (behind) head.behind = behind;
if (act && act !== document.body && act !== document.documentElement) {
  let fr = null;
  for (const k in refs) if (refs[k] === act) { fr = k; break; }
  head.focus = fr || ident(act);
}
const dialogs = dlgs.slice(0, 5).map(accName);
if (dialogs.length) head.dialogs = dialogs;
if (form) head.form = form;
if (embedded.length) head.iframes = embedded.map(function (e) {
  const o = { src: e.src, w: e.w, h: e.h, same: e.same };
  if (e.p) o.in = e.in;
  return o;
});
const rows = Object.create(null);
for (const l of lines) { const i = l.indexOf(" "); rows[l.slice(0, i)] = l.slice(i + 1); }
// A diff under a modal keeps the refs and rows of what it hides, unprinted, so
// they come back unchanged once it closes.
if (carry && scope) for (const r in prevRefs) { const el = prevRefs[r]; if (!(r in refs) && el.isConnected && behindOf(el)) { refs[r] = el; if (r in prev.lines) rows[r] = prev.lines[r]; } }
window.__perch_rows = { rid: rid, f: fkey, lines: rows };
let out = lines;
if (carry) {
  out = lines.filter(function (l) { const i = l.indexOf(" "); return prev.lines[l.slice(0, i)] !== l.slice(i + 1); });
  head.unchanged = lines.length - out.length;
  const gone = Object.keys(prev.lines).filter(function (r) { return !(r in rows); });
  if (gone.length) head.gone = gone;
}
return "# " + JSON.stringify(head) + (out.length ? "\n" + out.join("\n") : "");
`,

  // fillOne's refusals made before any write (no match, disabled) carry settle's
  // flag: Node may wait for the field and run the fill again.
  fill: FILL_LIB + String.raw`
const o = fillOne(A);
if (o.ok === false && !o.candidates && !o.reveal && /^no element for selector |^no fillable field matched [^;]*; it may appear only|the form will not submit it$/.test(o.error)) o.__perch_unsent = location.href;
return o;
`,

  // The fields a fill {fields} write pass landed (frRecord, under A.tok), read
  // again in the same runtime call. -> frJudge's answer, or {lost} (no record: a
  // new document, or another tab).
  // A record still inside its watch (until) answers with wait, the ms left, and
  // stays for the read after it (A.last), which is final.
  fill_reread: FR_JUDGE_LIB + String.raw`
const m = window.__perch_fr, items = m && m[A.tok];
if (!items) return { lost: true };
const j = frJudge(items), now = performance.now();
let left = items.until ? Math.ceil(items.until - now) : 0;
// A click still not showing here, a frame after the pass that made it (a widget
// that renders a frame or a timer later), is read once more 100ms of page time on.
items.forEach(function (it) {
  if (it.pend && !(j.settled && it.i in j.settled)) left = Math.max(left, Math.ceil((it.to = it.to || now + 100) - now));
});
if (left > 0 && !A.last) { j.wait = left; return j; }
delete m[A.tok];
return j;
`,

  // The next page call's check of this server's pending records (A.toks), run
  // ahead of that call's own script in the same execute (lateTemplate). -> {l:
  // [{el, error}], f: [tokens whose record this document holds]}: a revert or
  // another option, never a reformat. With A.hold (a click or key press) and
  // anything to report, h too: the call's own script does not run. Nothing is
  // deleted: Node drops a token once it has the answer that found it.
  fill_late: FR_JUDGE_LIB + String.raw`
const m = window.__perch_fr, l = [], f = [];
A.toks.forEach(function (k) {
  const items = m && m[k];
  if (!items) return;
  f.push(k);
  const j = frJudge(items).recheck;
  Object.keys(j).forEach(function (i) {
    const x = j[i], e = x.error.indexOf(x.el + " ") === 0 ? x.error.slice(x.el.length + 1) : x.error;
    // A text write the page put back may take trusted input; a clear can't.
    // Not one in a field no one sees or a rich editor: trusted typing can't reach it either.
    const typed = items.some(function (it) { return String(it.i) === i && it.text && !it.hid && !it.rich; });
    l.push({ el: x.el, error: e + (typed && x.reverted ? A.hint : "") });
  });
});
return A.hold && l.length ? { l: l, f: f, h: 1 } : { l: l, f: f };
`,

  // {pending} = keep polling; the best tier of taMatch. A.probe: is a pick worth
  // waiting longer for? true for a hidden companion, an open or busy list, or
  // one showing anything but a no-results notice; "declared" for a field that
  // names a list it has not shown yet (a slow lookup declares it first).
  fill_ta_pick: TA_PICK_LIB + TA_OWN_LIB + String.raw`
const s = window.__perch_ta;
if (!s) return { ok: false, kind: "typeahead", error: "fill state lost (did the page navigate?)" };
if (taLost) return taLost;
if (A.probe) {
  const sc = taScopes(s);
  if (s.comp || attr(s.el, "aria-expanded") === "true" || taBusy(sc) || popLoading(s.el)) return true;
  if (sc.some(function (r) { return vis(r) && taNorm(r.textContent); })) return !noneIn(sc);
  return attr(s.el, "aria-haspopup") === "listbox" || attr(s.el, "aria-controls") || attr(s.el, "aria-owns") ? "declared" : false;
}
// A list showing a loading row may still hold the last lookup's results, which
// some widgets ignore a press on: nothing is matched until the row goes.
if (taBusy(taScopes(s))) return { pending: true, busy: true, tok: s.tok };
const opts = taOptions(s);
const m = taMatch(opts, s.text);
// Several equal hits short of exact are a tie, never settled by list order.
const opt = m.hits.length === 1 || m.exact ? m.hits[0] : null;
if (!opt) {
  if (opts.length) { s.cands = opts.slice(0, 8).map(function (o) { return clip(tcOf(o), 60); }); s.tied = m.hits.length > 1; }
  // A list unchanged for 8 polls (about 400ms, past a typical debounce that
  // shows a stale list) is settled, so the miss runs now ({settled}): a tie at
  // once, a list without a hit only once it changed from the first one seen
  // after typing, which may be the stale one. An empty list keeps waiting.
  const sig = opts.length ? opts.map(function (o) { return taNorm(tcOf(o)); }).join("\n") : null;
  if (!("sig0" in s)) s.sig0 = sig;
  if (sig !== s.sig0) s.answered = true;
  s.same = sig && sig === s.sig ? s.same + 1 : 0;
  s.sig = sig;
  return sig && s.same >= 8 && (s.tied || s.answered) ? { settled: true, tok: s.tok } : { pending: true, busy: !sig && popLoading(s.el), tok: s.tok };
}
const optT = textOf(opt).trim() ? textOf(opt) : tcOf(opt);
s.picked = clip(optT, 80);
s.pickedN = fold(taNorm(optT));
s.before = taNorm(taShown(s.el));
s.ownBefore = taOwn(s.el);
// The labels the option renders as its own leading unit, which a control may
// show alone: the text up to a child on its own line (block, or before a <br>),
// or up to a separate element that opens with a separator (", Texas"). A
// leading block child's own units count too.
s.cuts = [];
(function lead(n, d) {
  let t = "";
  // A row flex or grid container blockifies its children without putting them on lines.
  const cs = getComputedStyle(n), row = /grid/.test(cs.display) || (/flex/.test(cs.display) && !/column/.test(cs.flexDirection));
  const add = function (x) { x = fold(taNorm(x)); if (x && x !== s.pickedN && s.cuts.indexOf(x) < 0 && s.cuts.length < 3) s.cuts.push(x); };
  for (let k = n.firstChild; k; k = k.nextSibling) {
    if (k.nodeType !== 1) { t += k.textContent; continue; }
    if (k.tagName === "BR") return add(t);
    const own = !row && /^(block|flex|grid|list-item|table)/.test(getComputedStyle(k).display);
    if (own && !taNorm(k.textContent)) continue;
    if (own && taNorm(t)) return add(t);
    if (own) { add(textOf(k)); if (d < 3) lead(k, d + 1); return; }
    if (taNorm(t) && /^\s*[,;:|(\u00b7\u2013\u2014-]/.test(k.textContent)) return add(t);
    t += k.textContent;
  }
})(opt, 0);
s.compBefore = s.comp ? s.comp.value : null;
s.openBefore = attr(s.el, "aria-expanded") === "true";
press(opt);
return { picked: s.picked, tok: s.tok };
`,

  // No pick. A widget that expects one (a hidden companion, its own suggestions
  // shown, or text cleared on blur) gets its prior value back; any other
  // combobox keeps the typed text. React clears on blur only after the blurring
  // script ends, so the blur and the read of the settled value are separate
  // polls; {pending} = keep polling, and A.final keeps text that survived.
  fill_ta_miss: TA_PICK_LIB + TA_OWN_LIB + String.raw`
const s = window.__perch_ta;
if (!s) return { ok: false, kind: "typeahead", error: "the page changed while the suggestions were read; not verified" };
if (taLost) return taLost;
const el = s.el;
if (!s.missed) {
  s.missed = true;
  const c = taOptions(s).slice(0, 8).map(function (o) { return clip(tcOf(o), 60); });
  if (c.length) s.cands = c;
  if (!s.comp && !s.cands) { taBlur(el); return { pending: true, tok: s.tok }; }
}
const kept = !s.comp && !s.cands && taNorm(el.value) === taNorm(s.text);
if (kept && !A.final) return { pending: true, tok: s.tok };
let out;
if (kept) out = { ok: true, kind: "plain", el: ident(el), len: el.value.length, note: "no suggestion was picked; the typed text stays" };
else {
  setNativeValue(el, s.prior);
  fire(el, ["input", "change"]);
  if (s.comp && s.comp.value !== s.priorComp) setNativeValue(s.comp, s.priorComp);
  out = { ok: false, kind: "typeahead", el: ident(el), error: s.tied
    ? "several suggestions matched " + JSON.stringify(s.text) + " equally; give a more specific text (the text was withdrawn)"
    : "no suggestion matched " + JSON.stringify(s.text) + "; the text was withdrawn" };
}
if (s.cands) out.candidates = s.cands;
if (s.tied && !out.ok) out.ambiguous = true;
out.tok = s.tok;
return out;
`,

  // Once the pick shows (and any hidden companion holds it), blur once and
  // re-check, since these widgets clear unpicked text on blur. A.final reports.
  fill_ta_read: TA_PICK_LIB + TA_OWN_LIB + String.raw`
const s = window.__perch_ta;
if (!s) return { ok: false, kind: "typeahead", error: "the page changed after the pick was pressed; not verified" };
if (taLost) return taLost;
const el = s.el;
const shown = taShown(el);
const v = taNorm(shown);
// Text the box holds may carry the pick among more. An emptied control's value,
// or one of its chips, must be the pick, or a leading unit the option itself
// renders (s.cuts: its label without a region line), never a shorter sibling
// option or the pick plus more; a chip it held before the press never counts.
const pk = s.pickedN;
const own = el.value ? [] : taOwn(el);
const shows = el.value ? fold(v).indexOf(pk) >= 0 : own.some(function (t) {
  return (t === pk && !own.chips) || ((t === pk || s.cuts.indexOf(t) >= 0) && s.ownBefore.indexOf(t) < 0);
});
const seen = !!v && (shows || (!!el.value && v.indexOf(taNorm(s.text)) >= 0));
// The typed text still showing proves nothing unless the press moved something:
// the field, the hidden companion, or the widget's own list closing, which
// counts only once the field shows the picked option.
const compChanged = !!s.comp && s.comp.value !== s.compBefore;
const listGone = !taOptions(s).length || (s.openBefore && attr(el, "aria-expanded") === "false");
const moved = v !== s.before || compChanged || (listGone && shows);
// A companion that held this same value before (re-picking on an edit form)
// can't change, so the widget closing its list is the proof there.
const filled = !s.comp || (!!s.comp.value && (compChanged || listGone));
const good = seen && moved && filled;
if (!A.final && good && !s.blurred) {
  s.blurred = true;
  taBlur(el);
  return { pending: true, tok: s.tok };
}
if (!A.final && !good) return { pending: true, tok: s.tok };
const out = { ok: good, kind: "typeahead", el: ident(el), selected: s.picked, value: clip(shown, 120), tok: s.tok };
// What the field shows adds nothing when it is the pick itself.
if (good && out.value === s.picked) delete out.value;
if (!good) out.error = "picked " + JSON.stringify(s.picked) + " but " + (!seen ? "the field doesn't show it" : !filled ? (s.comp.value ? "the hidden field didn't change" : "the hidden field stayed empty") : "the field still shows only the typed text");
return out;
`,

  // A lookup that showed nothing for the full text gets A.query typed instead.
  // Matching still uses s.text, and a miss still puts back the first prior.
  fill_ta_retype: TYPEAHEAD_LIB + TA_OWN_LIB + String.raw`
const s = window.__perch_ta;
if (!s) return { ok: false, kind: "typeahead", error: "fill state lost (did the page navigate?)" };
if (taLost) return taLost;
["missed", "cands", "tied", "sig0", "sig", "same", "answered", "blurred"].forEach(function (k) { delete s[k]; });
taType(s.el, A.query);
return { pending: true, tok: s.tok };
`,

  // One pass over A.fields from A.from. A custom combobox needs select's
  // JXA-polled phases, so the pass stops there with {defer: index} and Node
  // resumes after it.
  fill_fields: FILL_LIB + SELECT_LIB + CHECK_LIB + CENSUS_LIB + String.raw`
// What a select, combobox or radio group already shows as chosen, or "" for
// nothing or a placeholder.
function chosen(c) {
  if (c.group) {
    const on = c.group.opts.filter(isOn)[0];
    return on ? c.group.names[c.group.opts.indexOf(on)] : "";
  }
  const nat = nativeOf(c.el);
  if (nat) return nothingChosen(nat) ? "" : optText(nat);
  const ctl = c.el;
  if (ctl.tagName === "INPUT") {
    const comp = taParts(ctl).comp;
    return shownValue(ctl) || (comp && comp.value.trim() ? ctl.value.trim() || comp.value.trim() : "") || (ctl.readOnly ? ctl.value.trim() : "");
  }
  return nothingChosen(ctl) ? "" : textOf(pickBox(ctl)).trim();
}
// This batch's landed fields by index. A pass from 0 starts it over, keyed by a
// hash of the fields alone, so every pass of a batch is the same source every
// call and stays in the page's compile cache. A later pass that finds no record
// or another batch's is on another document, which it must not write to or
// vouch for. So is one an SPA routed away from (a new path, not just a hash),
// or whose first landed field's form left and none of the landed fields can be
// found again, as a re-render would keep them. The last pass re-reads them,
// since a later field's handler may clear or change one, as a country resets
// its state.
const fp = (function (s) { let h = 5381; for (let i = 0; i < s.length; i++) h = (h * 33 + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36) + s.length; })(JSON.stringify(A.fields));
const href = location.href.split("#")[0];
let ff = window.__perch_ff;
// A document that fired pagehide is leaving (a pick started a navigation) but
// answers at the same URL until the next one commits: a later pass must not
// write into it. One listener a document marks the batch record it finds.
if (!A.from) {
  ff = window.__perch_ff = { fp: fp, items: {}, href: href };
  if (!window.__perch_ff_hide) {
    window.__perch_ff_hide = true;
    window.addEventListener("pagehide", function () { if (window.__perch_ff) window.__perch_ff.left = true; });
  }
}
else if (!ff || ff.left || ff.fp !== fp || ff.href !== href || (ff.form && !ff.form.isConnected && !Object.keys(ff.items).some(function (k) { return ff.items[k].el.isConnected || twin(ff.items[k]); }))) return { gone: true, results: [] };
// A write pass after a deferred pick, which may have moved a single-page wizard
// to its next step. Not the re-read-only last pass: a batch ending on a step's
// last pick expects exactly that. A typeahead state under another call's key
// (another perch server's fill on this tab) is not this entry's to judge by.
else if (A.from < A.fields.length) {
  const pf = A.fields[A.from - 1], prev = (pf.text != null ? window.__perch_ta : window.__perch_select) || {};
  if (pf.text != null && prev.key != null && prev.key !== JSON.stringify([pf.ref, pf.selector, pf.label_pattern, pf.text, !!pf.trusted])) return { lost: true, results: [] };
  if (stepMoved(prev)) return { gone: true, results: [] };
}
const AFTER = " after a later field changed; fill it again";
// A framework re-render replaces a node but keeps its value: a disconnected
// field is looked up again by id, then by name in its form, then by the call's
// own label_pattern (a field's own label or hint; a select, combobox or radio
// group through findCtl; a box through checkByLabel), shown ones first.
function twin(it) {
  const k = it.key || {}, ok = function (x) { return !!x && x.isConnected && x !== it.el; };
  let x = k.id && document.getElementById(k.id);
  if (ok(x)) return { el: x };
  if (k.name && k.form && k.form.isConnected) {
    x = Array.from(k.form.elements).find(function (e) { return e.name === k.name && (!("value" in k) || e.value === k.value); });
    if (ok(x)) return { el: x };
  }
  const f = it.f;
  if (!f || f.ref || f.selector || !f.label_pattern) return null;
  if (f.checked != null) { const r = checkByLabel(f); return r.el ? { el: r.el } : null; }
  if (f.option != null) {
    const c = findCtl(f, radioGroups);
    if (c.group) { const i = c.group.names.indexOf(it.pick); return { el: c.group.opts[i >= 0 ? i : 0], group: c.group }; }
    const nat = c.el && nativeOf(c.el);
    return nat ? { el: nat } : null;
  }
  const re = new RegExp(f.label_pattern, "i");
  const all = Array.from(document.querySelectorAll("textarea, input, [contenteditable]")).filter(fillable);
  const hits = all.filter(function (e) { return re.test(labelText(e)); }).concat(all.filter(function (e) { return !re.test(labelText(e)) && re.test(hintText(e)); }));
  x = hits.filter(fieldVis)[0] || hits[0];
  return ok(x) ? { el: x } : null;
}
// The form moved to another step: every shown field this batch landed, and
// the control just picked, is now hidden, and one of them sits under a hidden
// ancestor holding other fields too. That ancestor is what tells a whole step
// from a control that collapsed into a chip or a lone conditional field. A
// field that left the document with no twin is drift's to report.
function stepMoved(x) {
  const S = [{ el: x.el || x.ctl }];
  for (const k in ff.items) if (ff.items[k].shown) S.push(ff.items[k]);
  let d = false;
  for (const it of S) {
    const e = it.el, t = twin(it), el = e && e.isConnected ? e : t && t.el;
    if ((t && fieldVis(t.el)) || (el && fieldVis(el))) return false;
    for (let p = el && el.parentElement; p && !d; p = p.parentElement) d = (p.hidden || getComputedStyle(p).display === "none") && p.querySelectorAll("input:not([type=hidden]),select,textarea").length > 1;
  }
  return d;
}
function drift(it, again) {
  const el = it.el, miss = function (why, o) { return Object.assign({ ok: false, kind: it.kind, el: it.id }, o, it.by >= 0 ? { by: it.by } : null, { error: it.id + why + AFTER }); };
  if (!el.isConnected) {
    const t = !again && twin(it), n = Object.assign({}, it, t);
    if (t && !t.group && it.group) n.group = radioGroups().find(function (x) { return x.opts.indexOf(t.el) >= 0; });
    return t && (n.group || !it.group) ? drift(n, true) : miss(" was removed");
  }
  if ("checked" in it) return isOn(el) === it.checked ? null : miss(it.checked ? " was cleared" : ' changed to "checked"', { checked: !it.checked });
  let now;
  if (it.group) {
    if (isOn(el)) return null;
    now = chosen({ group: it.group });
  } else if ("sel" in it) {
    now = chosen({ el: el });
    if ((el.selectedIndex === it.sel || now === it.want) && (now || !it.want)) return null;
  } else {
    now = it.rich ? textOf(el) : el.value;
    if (now.trim() && (now === it.want || holdsText(now, it.text))) return null;
  }
  const kept = clip(now, 60);
  return miss(kept ? " changed to " + JSON.stringify(kept) : " was cleared", { kept: kept });
}
// Which later field an item first drifted after (by, for Node to name): one
// landed in this pass, a text field, select or radio group, since a checkbox
// drives no other field's value (-1: unnamed). A drift first seen at a pass's
// start happened between passes, where an earlier field's async effect is as
// likely as the deferred field: unnamed too.
const blame = function (by, before) {
  for (const k in ff.items) { const x = ff.items[k]; if (+k < before && x.by == null && drift(x)) x.by = by; }
};
if (ff && A.from) blame(-1, A.from);
const results = [];
const stop = function (i, tok) {
  const out = { results: results, defer: i };
  if (tok) out.tok = tok;
  if (ff && Object.keys(ff.items).length) out.watch = true;
  return out;
};
for (let i = A.from || 0; i < A.fields.length; i++) {
  const f = A.fields[i];
  let o, kind, got = null, pend = null;
  if (f.option != null) {
    kind = "select";
    const c = findCtl(f, radioGroups, A.only);
    const v = !c.out && A.only && chosen(c);
    if (c.out) o = c.out.absent ? { ok: true, skipped: "absent" } : c.out;
    else if (v) o = { ok: true, skipped: "has value", el: c.group ? groupId(c.group) : ident(nativeOf(c.el) || c.el), value: clip(v, 60) };
    else if (c.group) {
      const prev = c.group.opts.filter(isOn)[0] || null;
      o = pickRadio(c.group, f.option, function (el, ok, mates) { pend = { el: el, ok: ok, mates: mates }; });
      got = { el: c.group.opts.filter(isOn)[0], group: c.group, prev: prev };
      got.quiet = got.el === prev;
    } else {
      const nat = nativeOf(c.el), pt = optText(nat);
      if (!nat) return stop(i);
      o = A.only && unsent(nat) ? { ok: true, skipped: "disabled", el: ident(nat) } : pickNative(nat, f.option);
      got = { el: nat, sel: nat.selectedIndex, want: chosen({ el: nat }), pt: pt };
    }
  } else if (f.checked != null) {
    kind = "check";
    o = checkOne(f, A.only, function (el, was, prev) { got = { el: el, checked: !!f.checked, quiet: was === !!f.checked, prev: prev }; }, function (el, ok) { pend = { el: el, ok: ok }; });
  } else {
    kind = "text";
    o = fillOne(f, A.only, function (el, rich, prior) { if (f.text !== "") got = { el: el, rich: rich, want: rich ? textOf(el) : el.value, text: f.text, prior: prior }; });
    if (o.pending) return stop(i, o.tok);
  }
  if (o.__perch_ref_miss) o = { ok: false, error: "ref " + o.ref + " is stale or unknown; call accessibility_snapshot again" };
  if (!o.kind) o.kind = kind;
  if (ff && got && got.el && o.ok === true && !o.skipped) {
    const same = function (x) { return x.el === got.el || (!!x.group && !!got.group && x.group.opts[0] === got.group.opts[0]); };
    for (const k in ff.items) if (same(ff.items[k])) delete ff.items[k];
    got.id = o.el;
    got.kind = o.kind;
    got.f = f;
    got.key = { id: got.el.id, name: got.el.name, form: got.el.form };
    if (!("form" in ff)) ff.form = got.el.form || got.el.closest("form") || null;
    if (got.group) got.pick = chosen({ group: got.group });
    if (got.group || "checked" in got) got.key.value = got.el.value;
    got.shown = fieldVis(got.el);
    // Text put in a field no one sees (an autofill catcher, a mirror) is the
    // page's to manage, and it may move it on a timer: watched past the re-read.
    if (!got.shown && "text" in got) got.at = performance.now();
    ff.items[i] = got;
    if (kind !== "text" && i < A.fields.length - 1 && stepMoved(got)) return { results: results.concat(o), gone: true, at: i };
  }
  if (ff && pend && o.ok === false) (ff.pend = ff.pend || {})[i] = pend;
  if (ff) blame(ff.items[i] && (!("checked" in got) || role(got.el) === "radio") ? i : -1, i);
  results.push(o);
}
const recheck = {};
if (ff) for (const k in ff.items) { const d = drift(ff.items[k]); if (d) recheck[k] = d; }
const out = { results: results };
if (Object.keys(recheck).length) out.recheck = recheck;
// A click an earlier pass saw change nothing that has rendered since: ok now.
const pends = ff && ff.pend ? Object.keys(ff.pend) : [];
pends.forEach(function (k) {
  const p = ff.pend[k];
  if (!pendOn(p)) return;
  (out.settled = out.settled || {})[k] = p.ok;
  delete ff.pend[k];
});
// A write pass hands what landed to fill_reread; a re-read-only pass wrote
// nothing, and a box or radio already in its state was not clicked, so the
// page heard nothing it could undo there, except in a hidden text field still
// inside its watch: 600ms of page time after the last such write, 1500ms in a
// hidden tab, where the page's timers fire on a 1s tick.
const writes = A.from !== A.fields.length;
const watchTo = ff ? Object.keys(ff.items).reduce(function (t, k) { return Math.max(t, ff.items[k].at || 0); }, 0) : 0;
const until = watchTo && watchTo + (document.hidden ? 1500 : 600);
const heard = ff ? Object.keys(ff.items).filter(function (k) { return writes ? !ff.items[k].quiet : ff.items[k].at && until > performance.now(); }) : [];
const late = ff && ff.pend && writes ? Object.keys(ff.pend) : [];
if (heard.length || late.length) {
  out.fr = frRecord(late.map(function (k) { const p = ff.pend[k]; return { i: +k, el: p.el, pend: true, ok: p.ok, mates: p.mates }; }).concat(heard.map(function (k) {
    const g = ff.items[k], it = { i: +k, el: g.el, id: g.id, kind: g.kind };
    if (g.group || ("checked" in g && g.checked && role(g.el) === "radio")) {
      it.on = true;
      it.mates = g.group ? g.group.opts : radioMates(g.el);
      it.pel = g.prev;
      if (g.group) it.names = g.group.names;
    }
    else if ("checked" in g) it.on = g.checked;
    else if ("sel" in g) { it.st = optText(g.el); it.sv = g.el.value; it.pt = g.pt; it.o = g.el[g.sel]; }
    else { it.text = g.text; it.want = g.want; it.rich = g.rich; it.prior = g.prior; if (!g.shown) it.hid = true; }
    return it;
  })), until);
}
if (ff && ff.form && ff.form.isConnected) {
  const c = census(ff.form), form = out.form = { requiredEmpty: c.empty.length };
  if (c.loose.length) form.unpicked = c.loose.length;
  const left = c.left.slice(0, 10).map(wantName);
  if (left.length) form.left = left;
}
return out;
`,

  // select runs in phases polled from JXA (runtime `select`), never with page
  // timers: Chrome throttles those to ~1/s in background tabs.
  select_start: TOK_LIB + TYPEAHEAD_LIB + SCROLL_HOME_LIB + SELECT_LIB + SELECT_PICK_LIB + SELECT_OWN_LIB + HOLDS_LIB + FR_LIB + String.raw`
const c = findCtl(A);
if (c.out) return c.out;
const ctl = c.el;
const nat = nativeOf(ctl);
// A.fr: keep a pick that landed for fill_reread, since the page's own change
// handler may move it a task after this call returns.
if (nat) {
  const pt = optText(nat), o = pickNative(nat, A.text);
  if (A.fr && o.ok === true) o.fr = frRecord([{ i: 0, el: nat, id: o.el, st: optText(nat), sv: nat.value, pt: pt }]);
  return o;
}
const input = ctl.tagName === "INPUT" ? ctl : ctl.querySelector && ctl.querySelector("input");
const cb = ctlBox(ctl, input), wrap = cb.wrap, named = cb.named, box = cb.box;
// A bare input's box is its parent, which may hold only its label: its value is in the input.
const shows = wrap || ctl.tagName !== "INPUT";
const s = { key: selKey, tok: rbTok(), ctl: ctl, input: input, box: box, polls: 0, shown: shows ? shownParts(box) : [], whole: shows ? shownWhole(box) : "", multiBox: shows && multiBox(box, labelText(ctl)) };
// A text input's value and hidden companion go back after a miss: opening or
// closing a typeahead may clear the text it holds.
if (input && input.tagName === "INPUT") { s.prior = input.value; s.comp = taParts(input).comp; s.priorComp = s.comp && s.comp.value; }
// Every text the control showed before the press, placeholders included:
// select_read's formatted forms of the pick count only once the display moved.
s.was = [box].concat(Array.from(box.querySelectorAll ? box.querySelectorAll("*") : []).slice(0, 200)).map(ownText).concat(textOf(box), s.prior || "").map(norm).filter(Boolean);
// Other open menus would cover this one or grab its keys: Escape them first, but
// not a combobox inside this control's own popup (cmdk's search box), and not
// while the control or that menu sits in an open modal, whose close-on-Escape
// handler would take the dialog and its form down too; there the menu stays open.
const popups = named;
const inModal = !!modalOf(s);
document.querySelectorAll("[role=combobox][aria-expanded=true], [aria-haspopup][aria-expanded=true]").forEach(function (o) {
  if (mine(s, o) || popups.some(function (p) { return p.contains(o); }) || inModal || modalAt(o)) return;
  pressEscape(o);
  if (document.activeElement === o && o.blur) o.blur();
});
s.before = Array.from(document.querySelectorAll(OPT)).filter(vis);
s.beforeIn = Array.from(document.querySelectorAll("input")).filter(vis);
// A press on an open react-select closes it, so an open menu is used as is.
const open = [ctl, input].some(function (e) { return attr(e, "aria-expanded") === "true"; }) || ownOptions(s).length > 0;
if (!open) {
  // react-select and friends open on a left-button press with a view, on the control
  // wrapper. Pressed before focus: a React 18 control that sees its own focus event
  // only a microtask later takes a press right after focus() as unfocused.
  // An offscreen control is centered first, as a person would scroll to it:
  // focus() scrolls only when focus moves, so a control still focused from an
  // earlier select would otherwise stay offscreen on an identical call.
  // Only above or below the viewport: one wider than it, or a slide off to the
  // side, is where the page put it, and so is one an ancestor clips.
  const at = (wrap || ctl).getBoundingClientRect(), from = scrollsAt(wrap || ctl);
  let clipped = false;
  for (let p = (wrap || ctl).parentElement; p && p !== document.body && !clipped; p = p.parentElement) { const cs = getComputedStyle(p); clipped = /^(hidden|clip)$/.test(cs.overflowY || cs.overflow); }
  if ((at.top < 0 || at.bottom > window.innerHeight) && !clipped) {
    try { (wrap || ctl).scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }); } catch (e) {}
  }
  pressFocus(wrap || ctl, input || ctl);
  s.opened = true;
  if (scrollMoved(from)) s.scroll = { from: from, to: scrollsAt(wrap || ctl) };
}
s.openEl = wrap || ctl;
window.__perch_select = s;
return { pending: true, tok: s.tok };
`,

  // {pending} = keep polling. The unfiltered list is matched first; a filter is typed
  // only when that has no match (an async or virtualized list, or one that opens
  // on input), cut at the first punctuation so a strict filter can't empty it.
  select_pick: SELECT_LIB + SELECT_PICK_LIB + SELECT_OWN_LIB + String.raw`
const s = window.__perch_select;
if (!s) return { ok: false, error: "select state lost (did the page navigate?)" };
if (selLost) return selLost;
const tok = s.tok, wait = { pending: true, tok: tok };
s.polls++;
const all = ownOptions(s);
const opts = all.filter(function (o) { return !optOff(o); });
const texts = opts.map(textOf), keys = new Map();
opts.forEach(function (o, i) { keys.set(o, norm(texts[i])); });
if (!s.typed && opts.length) s.cands = texts.slice(0, 30).map(function (t) { return clip(t, 60); });
// Every preference is matched against the list as it is, in order, before any typing.
let opt = null;
wantL.some(function (w, i) { opt = bestMatch(opts, function (o) { return keys.get(o); }, w); s.pref = i; return !!opt; });
if (opt) {
  s.picked = clip(textOf(opt), 80);
  s.pickedN = keys.get(opt);
  s.optEl = opt;
  s.multi = isMulti(s, opt);
  // The list's other texts and the option's own values, for select_read's
  // check of a pick the control shows in its own format.
  s.others = all.filter(function (o) { return o !== opt; }).slice(0, 500).map(function (o) { return norm(textOf(o)); });
  s.optVals = [attr(opt, "value"), attr(opt, "data-value")].map(norm).filter(function (v) { return v && v !== s.pickedN && s.others.indexOf(v) < 0; });
  // What the press may move, for select_read's check on a typed filter.
  s.selBefore = attr(opt, "aria-selected") === "true";
  s.expAtPick = [s.ctl, s.input].some(function (e) { return e && attr(e, "aria-expanded") === "true"; });
  s.compAtPick = s.comp ? s.comp.value : null;
  s.hidAtPick = shellHid(s);
  if (chosenAlready(s, opt, s.pickedN)) s.already = true;
  else press(opt);
  return { picked: s.picked, tok: tok };
}
const box = s.input || s.filter;
// A disabled match short of exact settles only once no search box could still turn up an enabled one.
const offM = !s.typed && wantN ? matchTier(all.filter(optOff), function (o) { return norm(textOf(o)); }, wantN) : { hits: [] };
if (offM.hits.length) {
  s.disabled = clip(textOf(offM.hits.sort(function (a, b) { return textOf(a).length - textOf(b).length; })[0]), 60);
  if (offM.exact || !box) return { settled: true, tok: tok };
}
// A combobox that opens only on input events (Downshift) may have a toggle button
// naming the same list; pressed once the press on the control has had a poll to show.
if (s.opened && !all.length && !s.toggled && s.polls >= 2 && !stillOpen(s)) {
  const ids = [s.ctl, s.input].map(function (e) { return attr(e, "aria-controls"); }).filter(Boolean);
  const tog = ids.length && Array.from(document.querySelectorAll("button[aria-controls]")).find(function (b) { return b !== s.ctl && ids.indexOf(attr(b, "aria-controls")) >= 0; });
  if (tog) { press(tog); s.toggled = true; return wait; }
}
// A combobox that opens only on keys (Ashby's autocomplete) gets one ArrowDown,
// which opens a closed list without choosing, once the press has shown nothing.
const kb = s.input || s.ctl;
if (s.opened && !all.length && !s.keyed && !s.typed && s.polls >= 2 && kb.tagName === "INPUT" && attr(kb, "role") === "combobox" && !stillOpen(s)) {
  ["keydown", "keyup"].forEach(function (t) { kb.dispatchEvent(new KeyboardEvent(t, { key: "ArrowDown", code: "ArrowDown", keyCode: 40, bubbles: true, cancelable: true })); });
  s.keyed = true;
  return wait;
}
// A press that left a control with no text box saying aria-expanded="false",
// with no option shown anywhere (open shadow roots too) and nothing loading,
// opened nothing: that miss settles after 12 polls (about 0.6s) rather than
// the full bound. A control that never says whether it is open may be slow.
const roots = [s.ctl, s.input, s.box, s.pop, s.listRoot].concat(linkedLists(s));
if (s.opened && !all.length && !box && s.polls >= 12 && !s.seenAny && attr(s.ctl, "aria-expanded") === "false") {
  if (stillOpen(s) || loadingIn(roots) || deepAll(OPT).some(function (o) { return s.before.indexOf(o) < 0 && vis(o); })) s.seenAny = true;
  else return { settled: true, tok: tok };
}
// A miss settles ({settled}) once the list has held: text:"" after 3 polls; a
// no-match after 8 (about 400ms), and after a typed filter only once the list
// has changed since typing, so a debounce's stale list is not the answer. An
// empty list keeps waiting, unless the filter emptied a list that had options
// and it stays empty 8 polls with nothing loading; one empty before typing may
// be an async list.
const sig = opts.length ? Array.from(keys.values()).join("\n") : null;
s.same = sig && sig === s.sig ? s.same + 1 : 0;
s.sig = sig;
if (s.typed && sig !== s.typedSig) s.answered = true;
// A filter that emptied the list by the very next poll, saying it has
// nothing, is the page's own filter, not a debounce or lookup: that answer
// holds after 2 polls. A narrowed list keeps 8, since a local filter may
// still be followed by a lookup's results.
if (s.typed && s.sync == null) s.sync = sig !== s.typedSig;
if (sig && s.same >= (wantN ? 8 : 3) && (!wantN || s.answered || !box)) return { settled: true, tok: tok };
if (s.typed && s.typedSig && !sig) {
  s.emptied = loadingIn(roots) ? 0 : (s.emptied || 0) + 1;
  if (s.emptied >= (s.sync && noneIn(roots) ? 2 : 8)) return { settled: true, tok: tok };
} else s.emptied = 0;
if (!s.typed && wantN && box && s.polls >= 4) {
  const q = wantT.trim().split(/[^\p{L}\p{N} ]/u)[0].trim() || wantT.trim();
  // Taken before typing: a list that re-renders on input detaches its options at once.
  if (opts.length) s.listRoot = opts[0].parentElement;
  if (box.focus) box.focus();
  setNativeValue(box, q);
  fire(box, ["input"]);
  s.typed = box;
  s.typedQ = q;
  s.compTyped = s.comp ? s.comp.value : null;
  s.typedSig = sig;
}
// The runtime gives a list still loading at the bound a little longer.
return !all.length && (loadingIn(roots) || popLoading(s.input || s.ctl)) ? { pending: true, busy: true, tok: tok } : wait;
`,

  // Candidates come from the control's own list, unfiltered when it was seen; the
  // typed filter is cleared and a menu select opened is closed again.
  select_miss: TYPEAHEAD_LIB + SCROLL_HOME_LIB + TA_UI_LIB + SELECT_LIB + SELECT_PICK_LIB + UNTYPE_LIB + SELECT_OWN_LIB + String.raw`
const s = window.__perch_select;
if (!s) return { ok: false, error: "select state lost (did the page navigate?)" };
if (selLost) return selLost;
const now = ownOptions(s).filter(function (o) { return !optOff(o); }).slice(0, 30).map(function (o) { return clip(textOf(o), 60); });
const cands = s.cands || now;
untype(s);
// Escape on a closed Downshift menu clears its selection, so only an open one gets it.
const shut = s.opened && stillOpen(s);
if (shut) escapeOwn(s);
scrollHome(s);
const told = function (o) { return dlgSays(s, shut ? saysOpen(function () { return stillOpen(s); }, o) : o); };
if (s.disabled) return told({ ok: false, error: "the matching option " + JSON.stringify(s.disabled) + " is disabled", candidates: cands, tok: s.tok });
if (!cands.length) return told({ ok: false, error: "the control's option list did not open or is empty" + (A.trusted ? "" : "; retry with select {trusted:true}"), candidates: [], tok: s.tok });
const out = { ok: false, error: wantN ? "no option of this control matched" : "empty text: candidates lists this control's options", candidates: cands, tok: s.tok };
// For fill's preference list: a typed filter missed, so a later preference may still turn up.
if (s.typed && Array.isArray(A.text)) out.filtered = true;
return told(out);
`,

  // select {trusted}: whether the synthetic open showed the control's own list.
  select_open: SELECT_LIB + SELECT_PICK_LIB + SELECT_OWN_LIB + String.raw`
const s = window.__perch_select;
if (!s) return false;
return selLost || (stillOpen(s) ? { tok: s.tok } : { pending: true, tok: s.tok });
`,

  // select {trusted} in a background tab, where no trusted click can open the menu:
  // types a filter into the control's own empty text box through the editing
  // command. The box is the control itself, its inner input, an input in its box,
  // or a search box in its linked popup; never one elsewhere. {none}: no such box.
  select_type: TYPEAHEAD_LIB + TA_UI_LIB + SELECT_LIB + SELECT_PICK_LIB + EDIT_LIB + SELECT_OWN_LIB + String.raw`
const s = window.__perch_select;
if (!s) return { ok: false, error: "select state lost (did the page navigate?)" };
if (selLost) return selLost;
const lists = linkedLists(s);
const own = [s.input].concat(Array.from(s.box.querySelectorAll ? s.box.querySelectorAll("input") : []));
lists.forEach(function (m) { own.push.apply(own, Array.from(m.querySelectorAll("input"))); });
const el = own.find(function (i) {
  if (!i || i.tagName !== "INPUT" || !/^(text|search)$/.test((i.type || "text").toLowerCase()) || i.disabled || i.readOnly || i.value) return false;
  if (/^(tel|numeric|decimal|email)$/.test(attr(i, "inputmode"))) return false;
  if (lists.some(function (m) { return m.contains(i); })) return true;
  return !i.closest("[role=search]") && (s.ctl.contains(i) || s.box.contains(i));
});
if (!el) return { none: true, tok: s.tok };
// The option's text up to its first punctuation, so a strict filter can't empty the list.
const t = wantT.trim(), cut = t.split(/[,;(\/-]/)[0].trim().slice(0, 30);
const e = editType(el, cut.length >= 2 ? cut : t.slice(0, 30));
if (!e.ok) {
  editClear(el);
  return { ok: false, error: "the picker ignored background typing", trusted: [], tok: s.tok };
}
s.typed = el;
s.typedQ = el.value;
s.compTyped = s.comp ? s.comp.value : null;
s.typedSig = null;
s.typedTrusted = true;
return { ok: true, tok: s.tok };
`,

  // Until the control shows the choice: {pending} (keep polling); A.final answers ok:false.
  // A.keep leaves an open popup alone, so a pick that didn't show can still be clicked.
  select_read: SCROLL_LIB + SCROLL_HOME_LIB + SELECT_LIB + SELECT_PICK_LIB + UNTYPE_LIB + SELECT_OWN_LIB + String.raw`
const s = window.__perch_select;
if (!s) return { ok: false, error: "the page changed after the pick was pressed; not verified" };
if (selLost) return selLost;
// A page that re-renders the control on pick replaces its node: the choice shows
// on the new one, found by id, else by the call's own selector or label_pattern.
if (!s.ctl.isConnected) {
  let again = s.ctl.id ? document.getElementById(s.ctl.id) : null;
  if (!again && (A.selector || A.label_pattern)) { try { again = findCtl({ selector: A.selector, label_pattern: A.label_pattern }).el; } catch (e) {} }
  if (again && again.isConnected && !nativeOf(again)) {
    // A control that was its own box stays so: the new node may have dropped the
    // aria-controls that kept its wrapper, list and all, from being read as the pick.
    const own = s.box === s.ctl;
    s.ctl = again;
    s.input = again.tagName === "INPUT" ? again : again.querySelector && again.querySelector("input");
    s.box = own ? again : ctlBox(again, s.input).box;
  }
}
// A filter select typed into the input shows whatever the press did, so the
// list closing on the pick is the proof there: read on every read, and this
// call's own Escape waits for the answer. A control going from aria-expanded
// true to not counts though the options stay mounted (a leave transition).
const typedIn = s.typed === s.input && s.typedQ != null;
if (typedIn && !s.closed && (!stillOpen(s) || (s.expAtPick && ![s.ctl, s.input].some(function (e) { return e && attr(e, "aria-expanded") === "true"; })))) s.shut = true;
// A popup select opened and a pick left open (a multi-select) closes again.
// Never one the page closed: downshift and MUI's clearOnEscape clear the input
// on an Escape while closed. aria-expanded says so only once it went from true
// at the pick to not (options may stay mounted through a leave transition); a
// value that never said true is stale, and the own list still showing decides.
const openNow = function () {
  const said = [s.ctl, s.input].some(function (e) { return e && attr(e, "aria-expanded") === "true"; });
  return s.expAtPick ? said : stillOpen(s);
};
const escOwn = function () {
  if (!s.opened || s.closed || A.keep) return;
  s.closed = true;
  if (!s.shut && openNow()) escapeOwn(s);
};
// A refusal leaves nothing open that select opened; any answer puts back the
// scroll select made to press the control.
// Undoing select's typing may reopen a list the Escape closed, which gets
// Escape again.
const answer = function (o) {
  if (o.ok === false && !A.keep) {
    const was = openNow();
    untype(s, true);
    if (s.opened && !s.shut) {
      if (!was && openNow()) escapeOwn(s);
      saysOpen(openNow, o);
    }
  }
  scrollHome(s);
  return dlgSays(s, o);
};
if (!typedIn) escOwn();
// An input's own value first: its wrapper may hold only its label.
const iv = (s.input && s.input.value) || "";
// A single pick may show in the control's own format: the option's text, then a
// separator and detail ("Cherry (cherry)", "Blue - #00f", "Blue · primary"),
// or the option's value or data-value. Never text that another option of the
// list, longer than the pick, equals or starts ("Blue Jay" beside "Blue"), nor
// text the control already showed before the press (s.was): a control that
// ignored the press still shows it.
const asPicked = function (n) {
  if (n === s.pickedN) return true;
  if (s.multi || !s.pickedN || (s.was || []).indexOf(n) >= 0) return false;
  if ((s.optVals || []).indexOf(n) >= 0) return true;
  return n.indexOf(s.pickedN) === 0 && /^(\s*[(\[]|\s+[-|\/#\u00b7\u2022]\s*\S|:\s)/.test(n.slice(s.pickedN.length)) &&
    !(s.others || []).some(function (o) { return o.length > s.pickedN.length && n.indexOf(o) === 0; });
};
const has = function (t) { return s.multi ? norm(t).indexOf(s.pickedN) >= 0 : asPicked(norm(t)); };
// A control may show only the pick's detail: a phone country picker shows "+1"
// for "United States +1". A detail is set off by a space before "+", "(", "["
// or a digit, or by a spaced dash, bar or dot. It counts only once the display
// moved to it, when it is no other option's whole text, when a hidden companion
// (if any) moved too, and when a live region naming a selection names no other
// option.
const partOf = function (n) {
  // A flag before the detail ("🇦🇷 +54") is the pick's too.
  n = n.replace(/^[\p{Regional_Indicator}\p{Extended_Pictographic}\uFE0F\u200D\s]+/u, "");
  if (s.multi || !s.pickedN || !n || n.length > 12 || (s.was || []).indexOf(n) >= 0 || (s.others || []).indexOf(n) >= 0) return false;
  const bare = function (b) { return b.replace(/^[(\[]\s*|\s*[)\]]$/g, ""); };
  const bits = function (t) { return t.split(/\s+(?=[+(\[\d])|\s+[-|\/\u00b7\u2022]\s+/).slice(1).map(bare); };
  if (bits(s.pickedN).indexOf(bare(n)) < 0) return false;
  const moved = (s.comp && s.comp.isConnected && s.comp.value !== s.compAtPick) || (s.hidAtPick != null && shellHid(s) !== s.hidAtPick);
  if ((s.comp && s.comp.isConnected && !moved) || (s.hidAtPick != null && !moved)) return false;
  const sh = shellOf(s), logs = sh ? Array.from(sh.querySelectorAll("[role=log]")).map(textOf).map(norm).join(" ") : "";
  const named = /selected/.test(logs) && logs.indexOf(s.pickedN) >= 0;
  if (/selected/.test(logs) && !named && (s.others || []).some(function (o) { return o && s.pickedN.indexOf(o) < 0 && logs.indexOf(o) >= 0; })) return false;
  // A detail other options share (Canada's "+1", "full time") needs the pick
  // named or a companion moved.
  return moved || named || !(s.others || []).some(function (o) { return bits(o).indexOf(bare(n)) >= 0; });
};
const full = (iv && has(iv) ? iv : textOf(s.box)) || iv;
const parts = full === iv ? [] : shownParts(s.box);
// An empty input whose box holds only the control's own label shows nothing.
const shown = !iv && norm(full) === norm(labelText(s.input || s.ctl)) ? "" : clip(parts.length > 1 && !/[,;\n]/.test(full) ? parts.join(", ") : full, 120);
// A single value must equal the pick; one that grew from the prior value may be a
// multi-select without chips, so its newest element or comma part counts.
const now = norm(full);
const grew = !s.multi && s.whole && now !== s.whole && now.indexOf(s.whole) === 0;
// The text select typed into the input as a filter shows whatever the press
// did, so it counts only once something else moved: the list closed, the
// hidden companion changed, or the option became selected (as fill's
// typeahead requires).
const typedOnly = s.typed === s.input && s.typedQ != null && full === iv && norm(iv) === norm(s.typedQ) &&
  !(s.shut || (s.comp && s.comp.value !== s.compAtPick) || (s.optEl && !s.selBefore && attr(s.optEl, "aria-selected") === "true"));
const seen = !typedOnly && (has(full) || partOf(now) ||(!s.multi && parts.some(function (t) { return asPicked(norm(t)); })) || (grew && (commaParts(now.slice(s.whole.length)).indexOf(s.pickedN) >= 0 || parts.some(function (t) { return norm(t) === s.pickedN && s.shown.indexOf(t) < 0; }))));
if (!seen && !A.final) return { pending: true, tok: s.tok };
// The held Escape goes out on the returning read, final or verified; a value
// it changed was not the page's answer, so the pick is read again.
if (typedIn) {
  const was = s.input.value;
  escOwn();
  if (seen && s.input.value !== was) {
    s.dropped = true;
    if (!A.final) return { pending: true, tok: s.tok };
  }
}
if (s.dropped && !(seen && s.input.value === iv)) {
  return answer({ ok: false, error: 'pressed "' + clip(s.picked, 60) + '" but the control dropped it when its popup was closed (it shows ' + (s.input.value ? JSON.stringify(clip(s.input.value, 60)) : "nothing") + "); not verified", pressed: s.picked, el: ident(s.ctl), value: clip(s.input.value, 120), tok: s.tok });
}
// A widget that fills the input and keeps its list open on pick (MUI's
// disableCloseOnSelect, free solo) shows the same, so the error says how to check.
const out = seen
  ? { ok: true, selected: s.picked, el: ident(s.ctl), value: shown, tok: s.tok }
  : { ok: false, error: 'pressed "' + clip(s.picked, 60) + '" but the control shows ' + (typedOnly ? "only the text select typed" : shown ? '"' + shown + '"' : "nothing") + "; not verified" +
    (typedOnly ? ": " + (A.trusted ? "" : "retry with select {trusted:true}, or ") + "check the field (a list that stays open on pick shows this too)" : ""), pressed: s.picked, el: ident(s.ctl), value: shown, tok: s.tok };
if (out.ok && shown === s.picked) delete out.value;
if (s.pref) out.pref = s.pref;
if (s.already) out.note = "already chosen; not pressed again, since a press would toggle it off";
return answer(out);
`,

  // A.probe: a click that opens a new tab stops before clicking, keeping a
  // closure over its element that CLICK_BLANK_GO, the second pass, runs; the
  // runtime brackets that with reads of the window's tabs. The closure sits
  // under an owner token, and a probe that finds another call's closure still
  // waiting (under 10s old) clicks nothing and marks the slot a clash, which that
  // call's second pass refuses too. Only a readback click carries READBACK_LIB
  // (click_readback), whose QUIET_LIB holds TOK_LIB.
  click: TOK_LIB + BLANK_LIB + CLICK_BODY,
  click_readback: READBACK_LIB + BLANK_LIB + CLICK_BODY,

  readback_arm: READBACK_LIB + String.raw`
return rbArm(A.probed && window.__perch_trusted ? window.__perch_trusted.el : null);
`,

  // {pending} (keep polling) until the text or url moved, or the page stayed quiet
  // for 10 polls; A.final settles for what's there. Every answer from a record
  // carries its token, which the runtime checks is its own. A finished record
  // stays, marked done, until the next arm replaces it.
  // No state means a new document: wait for it to show the element, or give up at final.
  readback_read: READBACK_LIB + String.raw`
const s = window.__perch_rb;
if (s && s.done) return s.out || { done: true, tok: s.tok };
// A record armed for another element is another call's: measuring this call's
// element against its baseline would hand that call a false outcome.
if (s && s.sel !== A.readback) return { pending: true, tok: s.tok };
const text = rbText(s ? s.sel : A.readback);
if (!s) {
  if (!A.final && (text == null || document.readyState === "loading")) return null;
  const out = { readback: text, changed: true, navigated: true, url: location.href }, page = {};
  const hd = ["h1", "h2"].map(function (t) { return Array.prototype.find.call(document.querySelectorAll(t), vis); }).filter(Boolean)[0];
  const heading = clip(textOf(hd), 120), alert = clip(rbAlerts([]).join(" | "), 140);
  if (heading) page.heading = heading;
  if (alert) page.alert = alert;
  if (heading || alert) out.page = page;
  return out;
}
const moved = location.href !== s.url;
// A class change must still be there on the next poll.
const cls = rbCls(s.sel);
const clsMoved = cls !== s.cls && cls === s.clsSeen;
s.clsSeen = cls !== s.cls ? cls : null;
// Invalid fields added or reworded since arming end the wait, and so do cleared
// ones; a field matches its earlier self by element or, when re-rendered, by name.
const inv = invalidSet();
const same = function (p, c) { return p.el === c.el || p.name === c.name; };
const invNew = inv.filter(function (c) { return !s.inv.some(function (p) { return same(p, c) && p.msg === c.msg; }); });
const invGone = s.inv.some(function (p) { return !inv.some(function (c) { return same(p, c); }); });
// A busy flag the form scope didn't show at arm time: it is posting, so disabled
// flags that differ are not an outcome.
const held = !!s.held && s.form.isConnected && rbHeld(s.form).some(function (el) { return s.held.indexOf(el) < 0; });
const sigMoved = held ? rbSig(s.sel, true) !== s.sigOn : rbSig(s.sel) !== s.sig;
// The form's own outcome: gone, a new step, or a new alert or live-region text.
let form = null;
if (s.form) {
  form = {};
  if (!rbShown(s.form)) form.gone = true;
  else {
    const step = stepOf(s.form);
    if (s.step != null && step != null && step !== s.step) form.step = step;
    const fresh = rbAlerts(inv).filter(function (t) { return s.alerts.indexOf(t) < 0; });
    if (fresh.length) form.alert = clip(fresh.join(" | "), 140);
  }
  if (!Object.keys(form).length) form = null;
}
const changed = moved || text !== s.text || sigMoved || clsMoved || invNew.length > 0 || invGone || !!form;
// A submit button that only relabels or disables itself ("Submitting..."), or a
// form that newly shows a busy flag after one, is mid-flight, not an outcome: keep polling
// for one until the page settles. That holds whatever the readback is on, while
// nothing outside the button and those flags changed.
const busy = rbBusy(s);
const node = s.btn && s.btn.isConnected ? document.querySelector(s.sel) : null;
const onBtn = !!node && (node === s.btn || s.btn.contains(node));
const inFlight = !!s.btn && s.btn.isConnected && (onBtn || !s.away) && (textOf(s.btn) !== s.btnText || !!s.btn.disabled !== s.btnOff || held) && !moved && !clsMoved && !invNew.length && !invGone && !form;
// Ten polls in a row with no page activity (about 670ms live) settle it early.
// A hidden tab runs its timers about once a second, so there the quiet stretch
// must also last 1.2s of page time, long enough for one throttled tick to fire.
if (busy) { s.quiet = 0; s.calm = Date.now(); }
else s.quiet++;
const settled = s.quiet >= 10 && (document.visibilityState !== "hidden" || Date.now() - s.calm >= 1200);
if ((!changed || inFlight) && !A.final && !settled) return { pending: true, tok: s.tok };
rbStop(s);
const out = { readback: text, changed: changed, tok: s.tok };
if (moved) out.url = location.href;
// The cap's read on a page still active: the outcome may still be coming.
if (A.final && !settled) out.settled = false;
if (invNew.length) {
  out.invalid = inv.slice(0, 5).map(function (c) { return clip(c.name + (c.msg ? ": " + c.msg : ""), 140); });
  if (inv.length > 5) out.invalidCount = inv.length;
}
if (form) out.form = form;
// Another perch call's poll may be the one that read this record (it armed over
// it, then polled). A change it saw holds against this record's own arm, so its
// owner can still have it; a settle or a final read may have come early for it.
window.__perch_rb = { done: true, tok: s.tok, out: changed && !inFlight ? out : null };
return out;
`,

  // Synthetic key events trigger no browser defaults, so the ones pages rely on are emulated.
  press: TABBABLE_LIB + String.raw`
const r = resolveEl(A);
if (r.out) return r.out;
if (r.el) r.el.focus();
const el = document.activeElement || document.body;
function send(type, t) {
  // Older handlers read the legacy keyCode/which. Chrome and Safari take them from the init, which
  // reaches the page's world; a property defined here would not, so it is only a fallback.
  const e = new KeyboardEvent(type, { key: A.key, code: A.code, keyCode: A.keyCode, which: A.keyCode, ctrlKey: A.ctrlKey, shiftKey: A.shiftKey, altKey: A.altKey, metaKey: A.metaKey, bubbles: true, cancelable: true, composed: true });
  if (e.keyCode !== A.keyCode) {
    Object.defineProperty(e, "keyCode", { get: function () { return A.keyCode; } });
    Object.defineProperty(e, "which", { get: function () { return A.keyCode; } });
  }
  return !t.dispatchEvent(e);
}
let prevented = send("keydown", el);
if (!prevented && (A.key.length === 1 || A.key === "Enter") && !A.ctrlKey && !A.metaKey) prevented = send("keypress", el);
if (!prevented && !A.ctrlKey && !A.metaKey && !A.altKey) {
  const ro = role(el);
  if (A.key === "Enter" && (ro === "button" || ro === "link")) el.click();
  else if (A.key === " " && /^(button|checkbox|radio)$/.test(ro)) el.click();
  else if (A.key === "Enter" && el.tagName === "INPUT" && el.form) {
    // Implicit submission clicks the form's default button when it has one.
    const b = el.form.querySelector("button:not([type]), [type=submit]");
    if (b) b.click(); else el.form.requestSubmit();
  } else if (A.key === "Tab") {
    const all = tabbables();
    const i = all.indexOf(el), n = all.length;
    if (n) all[A.shiftKey ? (i <= 0 ? n - 1 : i - 1) : (i + 1) % n].focus();
  }
}
const f = document.activeElement;
send("keyup", f || el);
// The body's ident is its whole text, so it is named "body". prevented and focus
// only when they say something: a prevented default, focus the press moved.
const name = function (n) { return !n || n === document.body ? "body" : ident(n); };
const out = { ok: true, el: name(el) };
if (prevented) out.prevented = true;
if ((f || document.body) !== el) out.focus = name(f);
return out;
`,

  // JS-driven hover menus listen for these; CSS :hover needs a real pointer.
  hover: CLICK_LIB + CLICK_YET + String.raw`
const r = resolveClick(A);
if (r.out) return clickYet(r.out);
const b = r.el.getBoundingClientRect();
const at = { clientX: b.left + b.width / 2, clientY: b.top + b.height / 2, pointerType: "mouse", composed: true };
const P = typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
[["pointerover", P, true], ["pointerenter", P, false], ["mouseover", MouseEvent, true], ["mouseenter", MouseEvent, false], ["pointermove", P, true], ["mousemove", MouseEvent, true]].forEach(function (s) {
  r.el.dispatchEvent(new s[1](s[0], Object.assign({ bubbles: s[2], cancelable: s[2] }, at)));
});
return { ok: true, el: ident(r.el) };
`,

  file_upload: TOK_LIB + UPLOAD_LIB + UPLOAD_OWN_LIB + String.raw`
// Another call's upload still waiting for its drop is left alone; after 10s it
// counts as abandoned.
if (upLost && upNow.pending && Date.now() - upNow.at < 10000) return { ok: false, error: "file_upload: another perch call on this tab is mid-upload; nothing was set, retry" };
const isFile = function (el) { return el.tagName === "INPUT" && (el.type || "").toLowerCase() === "file"; };
const ext = "." + A.name.split(".").pop().toLowerCase(), mime = A.mime.toLowerCase();
function fits(el) {
  const acc = attr(el, "accept").toLowerCase().split(",").map(function (s) { return s.trim(); }).filter(Boolean);
  return !acc.length || acc.some(function (a) { return a === ext || a === mime || (/\/\*$/.test(a) && mime.indexOf(a.slice(0, -1)) === 0); });
}
const words = function (el) { return [labelText(el), attr(el, "aria-label"), attr(el, "name"), el.id].join(" ").replace(/[_-]/g, " "); };
// Accept fit first, then a resume/CV name; an autofill/parser input is someone else's field.
function score(el) {
  const w = words(el);
  return (fits(el) ? 4 : 0) + (/resume|résumé|\bcv\b|curriculum/i.test(w) ? 2 : 0) - (/auto ?fill|pars(e|er|ing)|import/i.test(w) ? 3 : 0);
}
const best = function (files) { return files.map(function (el, i) { return { el: el, s: score(el), i: i }; }).sort(function (a, b) { return b.s - a.s || a.i - b.i; })[0].el; };
// A zone's own file input: one inside it, else the only one within 3 ancestors.
function inputFor(z) {
  const inner = deepAll("input[type=file]", z);
  if (inner.length) return { input: best(inner), many: inner.length > 1 };
  for (let p = z.parentElement, k = 0; p && k < 3 && p !== document.body; p = p.parentElement, k++) {
    const f = p.querySelectorAll("input[type=file]");
    if (f.length === 1) return { input: f[0] };
    if (f.length > 1) break;
  }
  return {};
}
if (upNow && upNow.obs) upNow.obs.disconnect();
window.__perch_up = null;
let input = null, zone = null, many = false;
if (A.ref) {
  const r = resolveEl(A);
  if (r.out) return r.out;
  if (isFile(r.el)) input = r.el; else zone = r.el;
} else if (A.label_pattern) {
  const re = new RegExp(A.label_pattern, "i"), pat = "/" + A.label_pattern + "/i";
  const files = deepAll("input[type=file]").filter(function (el) { return re.test(words(el)); });
  if (files.length) { many = files.length > 1; input = best(files); }
  else {
    const hits = [];
    const add = function (el) { if (el && hits.indexOf(el) < 0 && !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName) && vis(el)) hits.push(el); };
    const tw = document.createTreeWalker(document.body, 4);
    while (tw.nextNode()) if (re.test(tw.currentNode.nodeValue)) add(tw.currentNode.parentElement);
    deepAll("[aria-label]").forEach(function (el) { if (re.test(attr(el, "aria-label"))) add(el); });
    if (!hits.length) return { ok: false, error: "no file input or drop zone matched " + pat };
    if (hits.length > 1) return { ok: false, ambiguous: true, error: "several elements matched " + pat + "; narrow it, or use a selector or ref", candidates: hits.slice(0, 8).map(ident) };
    zone = hits[0];
  }
} else {
  const sel = A.selector || "input[type=file]";
  let all;
  try { all = deepAll(sel); } catch (e) { return { ok: false, error: "bad selector: " + sel }; }
  if (!all.length) return { ok: false, error: "no element for selector " + sel + (A.selector ? "" : "; for a drop zone pass its selector, ref or label_pattern") };
  const files = all.filter(isFile);
  if (files.length) { many = files.length > 1; input = best(files); } else zone = all[0];
}
if (zone) { const f = inputFor(zone); input = f.input || null; many = many || !!f.many; }
const bin = atob(A.b64);
const arr = new Uint8Array(bin.length);
for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
const file = new File([arr], A.name, { type: A.mime });
const dt = new DataTransfer();
dt.items.add(file);
const out = { ok: true, name: file.name, size: file.size, type: file.type };
const U = { dt: dt, zone: zone, input: null, obs: null, moved: false, names: 0, key: upKey, tok: rbTok(), at: Date.now() };
// No input: Node sends the drop (file_upload_drop), which arms its own evidence first.
if (!input) { U.names = nameCount(A.name); U.pending = true; window.__perch_up = U; return Object.assign(out, { drop: true, tok: U.tok }); }
const who = ident(input) + (input.id ? " #" + input.id : "");
// A hidden input that no form submits may have no handler reading it; a change
// handler we can see, or any page change or completed fetch/XHR after change,
// counts as handled, else Node falls back to a drop.
const watch = !vis(input) && !(input.form && input.name) && typeof MutationObserver === "function";
// Change handlers readable from this world: an onchange property, or the props
// React (__reactProps$, __reactEventHandlers$ before 17) and Vue 3 (_vei) keep
// on the element. An isolated world sees none of them.
function heard(el) {
  if (typeof el.onchange === "function") return true;
  return Object.keys(el).some(function (k) {
    const v = el[k];
    return !!v && (/^__react(Props|EventHandlers)\$/.test(k) || k === "_vei") && typeof v.onChange === "function";
  });
}
if (watch) {
  U.names = nameCount(A.name);
  U.net = upNet();
  U.input = input;
  U.obs = new MutationObserver(function () {});
  U.obs.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
}
// CSS-hidden inputs reject .files assignment; unhide with !important, then restore.
const orig = { display: input.style.display, visibility: input.style.visibility, hidden: input.hidden };
input.hidden = false;
input.style.setProperty("display", "block", "important");
input.style.setProperty("visibility", "visible", "important");
input.files = dt.files;
const set = has(input);
let changed = false;
input.addEventListener("change", function () { changed = true; }, { once: true });
fire(input, ["change", "input", "blur"]);
setTimeout(function () { input.hidden = orig.hidden; input.style.display = orig.display; input.style.visibility = orig.visibility; }, 150);
if (many) { out.ambiguous = true; out.el = who; }
if (input.isConnected && has(input)) {
  if (watch) {
    if (!U.zone) for (let p = input.parentElement, k = 0; p && k < 3 && p !== document.body; p = p.parentElement, k++) if (vis(p)) { U.zone = p; break; }
    if (U.zone && !heard(input) && !uploadSeen(A.name, U)) { U.pending = true; window.__perch_up = U; return Object.assign(out, { unwired: true, tok: U.tok, who: who }); }
    U.obs.disconnect();
  }
  return out;
}
if (U.obs) U.obs.disconnect();
if (!set || !changed) return Object.assign(out, { ok: false, error: "the input did not take the file: " + who });
// Sites often swap or empty the input once their change handler has the file.
if (!input.isConnected) out.detached = true; else out.cleared = true;
out.shown = deepAll("input[type=file]").some(has) || textOf(document.body).indexOf(A.name) >= 0;
return out;
`,

  // Polled from Node after a cleared/detached upload read shown:false: many sites
  // render the file name on a later tick. null keeps polling. A.up reads the
  // drop state file_upload left instead, answering {tok} while not seen; a
  // missing state on a document that made tokens was cleared by another call.
  file_upload_shown: UPLOAD_LIB + UPLOAD_OWN_LIB + String.raw`
if (A.up) {
  if (upLost) return upLost;
  const U = upNow;
  if (!U) return window.__perch_tok_n ? { lost: true } : null;
  if (!uploadSeen(A.name, U)) return { tok: U.tok };
  U.pending = false;
  return { seen: true, tok: U.tok };
}
return deepAll("input[type=file]").some(has) || textOf(document.body).indexOf(A.name) >= 0 || null;
`,

  // file_upload_shown for a drop: answers {seen, shown, took} once the name, a
  // file input or the drop's own evidence shows, else {tok}.
  file_upload_drop_shown: UPLOAD_LIB + UPLOAD_DROP_LIB + UPLOAD_OWN_LIB + String.raw`
if (upLost) return upLost;
const U = upNow;
if (!U) return window.__perch_tok_n ? { lost: true } : null;
const shown = upShown(A.name, U);
U.took = U.took || (!shown && U.scope ? upTook(U) : null);
if (!shown && !U.took) return { tok: U.tok };
if (U.obs) { U.obs.disconnect(); U.obs = null; }
return { seen: true, tok: U.tok, shown: shown, took: U.took || undefined };
`,

  // The drop, for a zone with no input or a hidden input nothing reacted to
  // (emptied first). The drop leaves its state in place, marked done, since the verifying poll
  // still reads it; a second drop on a done state can only be another call's
  // with the same key.
  file_upload_drop: UPLOAD_LIB + UPLOAD_DROP_LIB + UPLOAD_OWN_LIB + String.raw`
if (upLost) return upLost;
const U = upNow;
if (!U) return window.__perch_tok_n ? { lost: true } : { ok: false, error: "the drop zone left the page" };
if (U.done) return { lost: true, tok: U.tok };
U.pending = false;
U.done = true;
if (!U.zone || !U.zone.isConnected) return { ok: false, error: "the drop zone left the page", tok: U.tok };
if (U.obs) { U.obs.disconnect(); U.obs = null; }
if (U.input && U.input.isConnected) U.input.files = new DataTransfer().files;
U.input = null;
return dropOn(U);
`,

  // file_upload {raise:true}: what of the file the page shows, taken before the
  // chooser opens and polled after. The sources of the page's img/video/source
  // elements are kept on window.__perch_census; upload_census_seen answers once
  // one shows a source not there before (a composer's preview, whatever its URL),
  // a file input holds the file, or its name is on the page more often.
  upload_census: UPLOAD_LIB + String.raw`
const srcs = deepAll("img,video,source").map(function (el) { return el.currentSrc || el.src || ""; }).filter(Boolean);
window.__perch_census = { srcs: srcs };
return { media: srcs.length, held: deepAll("input[type=file]").filter(has).length, names: nameCount(A.name) };
`,
  upload_census_seen: UPLOAD_LIB + String.raw`
const C = window.__perch_census, b = A.before;
const old = C ? C.srcs : [];
const fresh = deepAll("img,video,source").some(function (el) { const s = el.currentSrc || el.src || ""; return !!s && old.indexOf(s) < 0; });
const held = deepAll("input[type=file]").filter(has).length, names = nameCount(A.name);
if (fresh || held > b.held || names > b.names) return { media: fresh, shown: names > b.names || held > b.held };
return null;
`,

  // Chrome runs this in an isolated world, whose console the page never calls. A
  // <script> patches the main world's console and relays entries as perch:console
  // events (DOM events cross worlds). If CSP blocks it, the local console is patched.
  console_start: String.raw`
const s = window.__perch_console;
if (s && s.installed) { s.starts++; return { ok: true, already: true, count: s.entries.length, id: s.id, gen: s.gen }; }
// Several servers can capture at once: starts counts them, and every drain
// bumps gen so a reader can tell someone else drained in between.
const st = { entries: [], dropped: 0, installed: true, bridge: false, unhook: null, starts: 1, gen: 0, id: Math.random().toString(36).slice(2, 10) || "0" };
window.__perch_console = st;
function safe(v) {
  let out;
  try {
    if (typeof v === "string") out = v;
    else if (v instanceof Error) out = v.stack || v.message || String(v);
    else out = JSON.stringify(v, function (k, x) { return typeof x === "function" ? "[Function " + (x.name || "") + "]" : x === undefined ? "[undefined]" : x; });
  } catch (e) { out = String(v); }
  out = String(out);
  // Capped at record time so a page logging huge payloads can't bloat the buffer.
  return out.length > 1000 ? out.slice(0, 1000) + "...[+" + (out.length - 1000) + " chars]" : out;
}
// Runs in whichever world ends up patched; the returned function undoes it all.
function hooks(safe, emit) {
  const orig = {};
  ["log", "info", "warn", "error", "debug"].forEach(function (level) {
    orig[level] = console[level];
    console[level] = function () {
      try {
        const parts = [];
        for (let i = 0; i < arguments.length; i++) parts.push(safe(arguments[i]));
        emit(level + ": " + parts.join(" "));
      } catch (e) {}
      return orig[level].apply(this, arguments);
    };
  });
  orig.assert = console.assert;
  console.assert = function (cond) {
    try {
      if (!cond) {
        const parts = [];
        for (let i = 1; i < arguments.length; i++) parts.push(safe(arguments[i]));
        emit("error: Assertion failed" + (parts.length ? ": " + parts.join(" ") : ""));
      }
    } catch (e) {}
    return orig.assert.apply(this, arguments);
  };
  const onError = function (ev) {
    try {
      // A failed <img>/<script> load fires on the element (a Node); script errors fire on window.
      if (ev.target && ev.target.nodeType) return;
      const er = ev.error;
      let text = String(ev.message || "").replace(/^Uncaught /, "");
      if (er && typeof er === "object" && er.name) text = er.name + ": " + (typeof er.message === "string" ? er.message : text);
      let loc = "";
      if (ev.filename) loc = " (" + [ev.filename].concat(ev.lineno ? [ev.lineno].concat(ev.colno ? [ev.colno] : []) : []).join(":") + ")";
      emit("error: " + safe("Uncaught " + text + loc));
    } catch (e) {}
  };
  const onRejection = function (ev) {
    try { emit("error: Unhandled rejection: " + safe(ev.reason)); } catch (e) {}
  };
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return function () {
    for (const k in orig) console[k] = orig[k];
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}
function mainWorld(safe, hooks) {
  if (window.__perchConsoleBridge) return;
  window.__perchConsoleBridge = true;
  const unhook = hooks(safe, function (entry) { document.dispatchEvent(new CustomEvent("perch:console", { detail: entry })); });
  const ping = function () { document.dispatchEvent(new CustomEvent("perch:console-pong")); };
  const stop = function () {
    unhook();
    delete window.__perchConsoleBridge;
    document.removeEventListener("perch:console-ping", ping);
    document.removeEventListener("perch:console-stop", stop);
  };
  document.addEventListener("perch:console-ping", ping);
  document.addEventListener("perch:console-stop", stop);
}
function push(entry) {
  if (st.entries.length >= 500) { st.entries.shift(); st.dropped++; }
  st.entries.push(entry);
}
st.relay = function (e) { if (typeof e.detail === "string") push(e.detail); };
document.addEventListener("perch:console", st.relay);
const script = document.createElement("script");
script.textContent = "(" + mainWorld + ")(" + safe + ", " + hooks + ");";
(document.head || document.documentElement).appendChild(script);
script.remove();
const pong = function () { st.bridge = true; };
document.addEventListener("perch:console-pong", pong);
document.dispatchEvent(new CustomEvent("perch:console-ping"));
document.removeEventListener("perch:console-pong", pong);
if (!st.bridge) st.unhook = hooks(safe, push);
return { ok: true, started: true, bridge: st.bridge, id: st.id, gen: st.gen };
`,

  console_read: String.raw`
const s = window.__perch_console;
if (!s || !s.installed) return { ok: false, error: "console_capture not started on this page (or it navigated since)" };
const out = { ok: true, entries: s.entries.splice(0), id: s.id, prevGen: s.gen, gen: ++s.gen };
if (s.dropped) { out.dropped = s.dropped; s.dropped = 0; }
return out;
`,

  console_stop: String.raw`
const s = window.__perch_console;
if (!s || !s.installed) return { ok: false, error: "console_capture not started" };
const out = { ok: true, entries: s.entries.splice(0), id: s.id, prevGen: s.gen, gen: ++s.gen };
if (--s.starts > 0) { out.stillCapturing = true; return out; }
if (s.bridge) document.dispatchEvent(new CustomEvent("perch:console-stop"));
if (s.unhook) s.unhook();
document.removeEventListener("perch:console", s.relay);
s.installed = false;
return out;
`,

  trusted_probe: TRUSTED_PROBE_HEAD + TRUSTED_PROBE_TAIL,
  // fill's probe; the _label forms resolve by label through TRUSTED_LABEL_LIB.
  trusted_fill_probe: TOK_LIB + TYPEAHEAD_LIB + TA_OWN_LIB + TRUSTED_PROBE_HEAD + TRUSTED_FILL_PROBE_TA + TRUSTED_PROBE_TAIL,
  trusted_fill_probe_label: TRUSTED_LABEL_LIB + TA_OWN_LIB + TRUSTED_PROBE_HEAD + TRUSTED_FILL_PROBE_TA + TRUSTED_PROBE_TAIL,

  // A click by point has no element to probe, so it takes the viewport rects of
  // the page's embedded frames, plus the page's own estimate of its screen origin
  // for when Accessibility can't place the page. It also arms trusted_check's
  // recorder: the first trusted mousedown and what it landed on.
  trusted_frames: TRUSTED_REC_LIB + String.raw`
const out = { rec: st.tok, iw: innerWidth, ih: innerHeight, ox: screenX + outerWidth - innerWidth, oy: screenY + outerHeight - innerHeight, rects: [] };
deepAll("iframe, frame, object, embed").forEach(function (f) {
  const r = f.getBoundingClientRect();
  if (r.width && r.height) out.rects.push([r.left, r.top, r.right, r.bottom]);
});
const onDown = function (e) {
  if (!e.isTrusted) return;
  const at = e.composedPath ? e.composedPath()[0] : e.target;
  st.down = true;
  st.at = at && at.nodeType === 1 ? ident(at) : null;
  window.removeEventListener("pointerdown", onDown, true);
  window.removeEventListener("mousedown", onDown, true);
};
window.addEventListener("pointerdown", onDown, true);
window.addEventListener("mousedown", onDown, true);
st.off = function () { window.removeEventListener("pointerdown", onDown, true); window.removeEventListener("mousedown", onDown, true); };
return out;`,

  // Drains recorded mouse moves as [clientX, clientY, screenX, screenY]; null if none.
  // A.reset only clears them.
  trusted_cal: String.raw`
const st = window.__perch_trusted || {};
const moves = st.moves || [];
st.moves = [];
return A.reset || !moves.length ? null : { moves: moves };
`,

  trusted_fill_background: TOK_LIB + TYPEAHEAD_LIB + HOLDS_LIB + EDIT_LIB + TA_OWN_LIB + TRUSTED_FILL_BG,
  trusted_fill_background_label: TRUSTED_LABEL_LIB + EDIT_LIB + TA_OWN_LIB + TRUSTED_FILL_BG,

  // hit: the mousedown landed on the element (a click by point: on the page, at
  // `el`); null: no mousedown reached the page; missing: no recorder, a new document.
  // A.wait: null, recorder left armed, while no mousedown has arrived yet.
  // rec: the recorder's owner token, for the caller to hold against its probe's.
  trusted_check: TA_OWN_LIB + String.raw`
const st = window.__perch_trusted || {};
if (A.wait && st.down === null && !st.miss) return null;
if (st.off && st.down) st.off();
const out = { hit: st.down === null && st.miss ? false : st.down, rec: st.tok };
if (st.at) out.el = st.at;
if (st.cancelled) out.cancelled = true;
if (A.forFill && st.el) {
  const got = String(st.el.value || ""), text = A.text;
  const norm = function (s) { return s.replace(/\r\n/g, "\n").replace(/\s+/g, " "); };
  // A phone mask reformats or drops a country code (plain fill's rule).
  const d = got.replace(/\D/g, ""), t = text.replace(/\D/g, "");
  const masked = d.length >= 7 && t.length >= 7 && (t.slice(-d.length) === d || d.slice(-t.length) === t);
  out.len = got.length;
  const num = (st.el.type === "number" || attr(st.el, "role") === "spinbutton") && /\d/.test(got) && +got === +text;
  out.ok = got === text || norm(got) === norm(text) || masked || num;
  if (!out.ok) out.error = "trusted typing left a different value (" + got.length + " chars: " + JSON.stringify(clip(got, 40)) + ")";
  // A typeahead keeps only a picked suggestion: Node picks next.
  // Another call's typeahead state is left alone; the runtime compares tokens.
  const ta = taNow;
  if (out.ok && ta && !taLost && ta.el === st.el) {
    if (out.hit !== true) { out.ok = false; out.error = "the click did not reach " + ident(st.el) + ", so no suggestion can be picked"; }
    else { ta.text = text; return { hit: true, pending: true, trusted: true, tok: ta.tok, rec: st.tok }; }
  }
  if (out.ok && st.el === st.el.ownerDocument.activeElement) st.el.blur();
}
return out;
`,

  // Focuses the ref/selector element (else keeps document.activeElement) and
  // records the first keydown and keyup the window sees.
  trusted_key_arm: TABBABLE_LIB + String.raw`
const framed = function (e) { return e && /^(IFRAME|FRAME|OBJECT|EMBED)$/.test(e.tagName) ? { ok: false, error: ident(e) + " is an embedded frame; frames take only click {trusted:true}" } : null; };
let el = document.activeElement;
if (A.ref || A.selector) {
  const r = resolveEl(A);
  if (r.out) return r.out;
  el = r.el;
  if (framed(el)) return framed(el);
  el.focus({ preventScroll: true });
  if (el.getRootNode().activeElement !== el) return { ok: false, error: ident(el) + " did not accept focus" };
}
if (framed(el)) return framed(el);
// A real Tab past either end leaves the page for the browser's toolbar, where the
// next trusted key would act on the browser instead (Enter reloads the tab).
if (A.key === "Tab" && el) {
  const all = tabbables(), i = all.indexOf(el);
  if (i >= 0 && i === (A.shift ? 0 : all.length - 1)) return { ok: false, error: ident(el) + " is the page's " + (A.shift ? "first" : "last") + " focusable element; a real Tab would move focus into the browser's toolbar" };
}
// As a trusted click's recorder: one per document, replaced by each arm under a
// fresh owner token (rec), which the check answers. The wanted key replaces
// another recorded first, so another call's key doesn't stand in for this one's.
const prev = window.__perch_key;
if (prev) prev.off();
window.__perch_tok_n = (window.__perch_tok_n | 0) + 1;
const st = window.__perch_key = { want: A.key, tok: window.__perch_tok_n + "." + Math.random().toString(36).slice(2, 10), down: null, up: null };
const rec = function (e) {
  const k = e.type === "keydown" ? "down" : "up", o = st[k];
  if (!o || (e.isTrusted && e.key === st.want && !(o.trusted === true && o.key === st.want))) st[k] = { key: e.key, trusted: e.isTrusted };
};
window.addEventListener("keydown", rec, true);
window.addEventListener("keyup", rec, true);
st.off = function () { window.removeEventListener("keydown", rec, true); window.removeEventListener("keyup", rec, true); };
return { ok: true, el: el ? ident(el) : null, rec: st.tok };
`,

  // hit: a trusted keydown with the expected key; false: untrusted or another key;
  // null: no keydown reached the page. null (keep polling) until the keyup, unless A.final.
  // rec: the recorder's owner token. Only a recorder that saw its key is disarmed:
  // one still waiting may be another call's, and the next arm disarms it.
  trusted_key_check: String.raw`
const st = window.__perch_key;
if (!A.final && !(st && st.down && st.up)) return null;
const d = st && st.down, hit = d ? d.trusted === true && d.key === st.want : null;
if (hit) st.off();
const a = document.activeElement;
return { hit: hit, focus: a ? ident(a) : null, rec: st ? st.tok : undefined };
`,

  // What a frame click needs from the page: its URL and viewport.
  viewport: "return { url: location.href, iw: innerWidth, ih: innerHeight };",

  // screenshot {ref|selector}: the element's client rect in view, scrolled the
  // least way in (a no-op when it is fully visible). One larger than the
  // viewport is refused before anything scrolls.
  // Every scroll position that can move (each ancestor's, across shadow roots,
  // and the window's) is kept on window.__perch_shot for shot_restore, once the
  // element is known to have a box, under a token made here and returned, so a
  // record another call left (another perch server's, cut off before its
  // restore) is never read as this one's. A record under 10s old is another
  // call's crop in progress: refused before anything resolves or scrolls. An
  // older one is put back, then replaced. Every exit that captures nothing puts
  // the scroll back here: one still clipped by a scrolling ancestor, a hidden
  // document after a scroll (a covered or minimized window paints nothing), a
  // throw. A visible one counts two animation frames for shot_painted, and a
  // timer marks the record late if they have not come by then.
  shot_clip: SCROLL_LIB + String.raw`
const held = window.__perch_shot;
if (held && Date.now() - held.at < 10000) return { ok: false, error: ${JSON.stringify(SHOT_BUSY)} };
const r = resolveEl(A);
if (r.out) return r.out;
const el = r.el;
if (el.ownerDocument !== document) return { ok: false, error: ident(el) + " lies in an embedded frame; screenshot without ref or selector" };
const b = el.getBoundingClientRect();
if (!b.width || !b.height) return { ok: false, error: ident(el) + " has no size (hidden or offscreen)" };
const iw = innerWidth, ih = innerHeight;
if (b.width > iw || b.height > ih) return { ok: false, error: "screenshot: the element is larger than the viewport (" + Math.round(b.width) + "x" + Math.round(b.height) + " CSS px in " + iw + "x" + ih + "); nothing was captured; screenshot without ref or selector" };
if (held) scrollBack(held);
window.__perch_shot_n = (window.__perch_shot_n || 0) + 1;
const st = window.__perch_shot = scrollsAt(el), els = st.els;
st.at = Date.now();
st.token = window.__perch_shot_n + "." + Math.random().toString(36).slice(2, 10);
const undo = function () { scrollBack(st); if (window.__perch_shot === st) window.__perch_shot = null; };
try {
  try { el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" }); } catch (e) {}
  const c = el.getBoundingClientRect();
  const moved = window.scrollX !== st.x || window.scrollY !== st.y || els.some(function (e) { return e[0].scrollLeft !== e[1] || e[0].scrollTop !== e[2]; });
  // An ancestor that clips its overflow and still hides part of the element: the
  // viewport would show that ancestor's other content where the element sits.
  const cut = els.some(function (e) {
    const n = e[0];
    if (n === document.documentElement || n === document.body) return false;
    const cs = getComputedStyle(n);
    if (!/auto|scroll|hidden|clip/.test(cs.overflow + " " + cs.overflowX + " " + cs.overflowY)) return false;
    const a = n.getBoundingClientRect(), x0 = a.left + (n.clientLeft || 0), y0 = a.top + (n.clientTop || 0);
    return c.left < x0 - 1 || c.top < y0 - 1 || c.right > x0 + n.clientWidth + 1 || c.bottom > y0 + n.clientHeight + 1;
  });
  if (cut) { undo(); return { ok: false, error: "screenshot: the element is clipped by a scrolling container; nothing was captured" }; }
  if (moved) {
    if (document.visibilityState === "hidden") { undo(); return { ok: false, unpainted: true }; }
    st.painted = false;
    requestAnimationFrame(function () { requestAnimationFrame(function () { st.painted = true; }); });
    setTimeout(function () { if (!st.painted) st.late = true; }, 100);
  }
  return { ok: true, x: c.left, y: c.top, w: c.width, h: c.height, iw: iw, ih: ih, moved: moved, token: st.token };
} catch (e) { undo(); throw e; }
`,
  // The current record's paint state and token; the runtime compares the token.
  shot_painted: String.raw`
const s = window.__perch_shot;
return s ? { painted: s.painted === true, late: s.late === true, token: s.token } : { painted: false, gone: true };
`,
  // Puts back what shot_clip kept and says whose record it was.
  shot_restore: SCROLL_LIB + String.raw`
const s = window.__perch_shot;
window.__perch_shot = null;
if (!s) return { ok: false };
scrollBack(s);
return { ok: true, token: s.token };
`,

  // wait {quiet}: the arm drops any earlier wait's state and starts this one's;
  // each poll after it answers the activity count and the state's token and
  // writes nothing, so any number of waits can read one state. With no live
  // state (a new document, or an observer past its life) it arms again and
  // answers fresh. Neither carries a per-call value, so both stay in the
  // page's compile cache.
  wait_quiet_arm: QUIET_LIB + String.raw`
rbStop(window.__perch_quiet);
const s = {};
rbWatch(s, "__perch_quiet", A.life);
return { fresh: true, act: s.act, tok: s.tok };
`,
  wait_quiet: QUIET_LIB + String.raw`
const s = window.__perch_quiet;
if (s && !s.dead) return { act: rbAct(s), tok: s.tok };
rbStop(s);
const n = {};
rbWatch(n, "__perch_quiet", A.life);
return { fresh: true, act: n.act, tok: n.tok };
`,

  wait_check: String.raw`
const order = { loading: 0, interactive: 1, complete: 2 };
if (A.readyState && order[document.readyState] < order[A.readyState]) return false;
if (!A.selector) return true;
// Found as click and fill resolve a selector: the document, then open shadow
// roots. Each root is queried whole rather than matching every element, as
// this runs on every poll.
function deepOne(root) {
  if (root.querySelector(A.selector)) return true;
  for (const h of root.querySelectorAll("*")) if (h.shadowRoot && deepOne(h.shadowRoot)) return true;
  return false;
}
try { return deepOne(document); } catch (e) { return { bad: true }; }
`,
};

// Page scripts cross the Apple Event bridge on every call and every poll. They
// hold no backtick, block comment or line continuation, so no string spans a
// line and whole comment lines and indentation can go. Newlines stay, so ASI
// and trailing comments read as written.
function lean(s) {
  return s.split("\n").filter((l) => !/^\s*\/\//.test(l)).map((l) => l.trimStart()).filter(Boolean).join("\n");
}
const LEAN_PRELUDE = lean(PAGE_PRELUDE);
const LEAN_SCRIPTS = new Map(Object.entries(PAGE_SCRIPTS).map(([k, v]) => [k, lean(v)]));
// The prelude's top-level declarations (each starts a line at column 0), so a
// script ships only those its text names, directly or through another shipped
// one. Matching any word that equals a name over-includes (a string, a property)
// but never drops a helper the script can reach. Order is kept, and the result
// is fixed per script, so its source stays byte-identical across calls.
const PRELUDE_DECLS = PAGE_PRELUDE.split(/\n(?=(?:function|const|let) )/).slice(1).map((src) => {
  const name = /^(?:function|const|let) ([\w$]+)/.exec(src)[1];
  return { name, re: new RegExp("(^|[^\\w$])" + name.replace(/\$/g, "\\$") + "(?![\\w$])"), src: lean(src) };
});
function preludeFor(script) {
  const need = new Set(), todo = [script];
  while (todo.length) {
    const s = todo.pop();
    for (const d of PRELUDE_DECLS) if (!need.has(d) && d.re.test(s)) { need.add(d); todo.push(d.src); }
  }
  return PRELUDE_DECLS.filter((d) => need.has(d)).map((d) => d.src).join("\n");
}
// Worked out on a script's first use rather than at import, where all of them
// took most of the page layer's load time; the result is the same either way.
const LEAN_PRELUDES = new Map();
function leanPrelude(name) {
  let p = LEAN_PRELUDES.get(name);
  if (p === undefined && LEAN_SCRIPTS.has(name)) LEAN_PRELUDES.set(name, p = preludeFor(LEAN_SCRIPTS.get(name)));
  return p;
}

// US states, Canadian provinces and common countries, each group's names equal
// ("|" between groups, ":" between names), for comparing one comma part.
const PLACES = "al:alabama|ak:alaska|az:arizona|ar:arkansas|ca:california|co:colorado|ct:connecticut|de:delaware|fl:florida|ga:georgia|hi:hawaii|" +
  "id:idaho|il:illinois|in:indiana|ia:iowa|ks:kansas|ky:kentucky|la:louisiana|me:maine|md:maryland|ma:massachusetts|mi:michigan|mn:minnesota|" +
  "ms:mississippi|mo:missouri|mt:montana|ne:nebraska|nv:nevada|nh:new hampshire|nj:new jersey|nm:new mexico|ny:new york|nc:north carolina|" +
  "nd:north dakota|oh:ohio|ok:oklahoma|or:oregon|pa:pennsylvania|ri:rhode island|sc:south carolina|sd:south dakota|tn:tennessee|tx:texas|" +
  "ut:utah|vt:vermont|va:virginia|wa:washington|wv:west virginia|wi:wisconsin|wy:wyoming|dc:district of columbia|pr:puerto rico|" +
  "ab:alberta|bc:british columbia|mb:manitoba|nb:new brunswick|nl:newfoundland and labrador|ns:nova scotia|nt:northwest territories|" +
  "nu:nunavut|on:ontario|pe:prince edward island|qc:quebec|sk:saskatchewan|yt:yukon|" +
  "us:usa:united states:united states of america:estados unidos:ee uu:eeuu|uk:united kingdom:great britain:gb:britain|uae:united arab emirates|" +
  "netherlands:holland|south korea:korea:republic of korea|czechia:czech republic|russia:russian federation|turkey:turkiye";
const PLACE_GROUPS = new Map(PLACES.split("|").flatMap((g) => g.split(":").map((n) => [n, g.split(":")])));
const placeName = (p) => p.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().replace(/\./g, "").replace(/\s+/g, " ").trim().replace(/^the /, "");
// The page's PLACES for A: every name of each group that names a comma part of
// a text or option A carries, mapped to "#" and its group's first name. An option part
// matches a typed part as a place only through the typed part's own group, so
// the rest of the table never needs to ship.
function placesIn(A) {
  const out = {};
  const add = (v) => {
    if (Array.isArray(v)) return v.forEach(add);
    if (typeof v !== "string" || v.length > 300) return;
    for (const p of v.split(",")) { const g = PLACE_GROUPS.get(placeName(p)); if (g) for (const n of g) out[n] = "#" + g[0]; }
  };
  const walk = (v, d) => {
    if (!v || typeof v !== "object" || d > 3) return;
    for (const [k, x] of Object.entries(v)) (k === "text" || k === "option" ? add : (y) => walk(y, d + 1))(x);
  };
  walk(A, 0);
  return Object.keys(out).length ? out : null;
}
const PLACE_SCRIPTS = new Set([...LEAN_SCRIPTS].filter(([, v]) => v.includes("placesOf(")).map(([k]) => k));

export function pageScript(name, A) {
  const c = callNotes.getStore();
  if (c) A = withRid(A, c.refs);
  const pl = !name || PLACE_SCRIPTS.has(name) ? placesIn(A) : null;
  return (name ? leanPrelude(name) : LEAN_PRELUDE) + "\nconst A = " + JSON.stringify(A) + ";\n" + (pl ? "const PLACES = " + JSON.stringify(pl) + ";\n" : "") + (name ? LEAN_SCRIPTS.get(name) : "");
}

// What this server's last snapshot of a tab listed, keyed by the target as
// tabLockKey keys it: the page-made id of the map it built (rid) and the refs
// it showed. A ref goes to the page with its rid, so a page whose map has
// another id (a new document, another server's snapshot) misses. The page's
// counter keeps refs apart within one document, not across documents or tabs,
// so a ref this server showed before (issuedRefs, the latest ISSUED_MAX) is
// shown under a fresh number: a ref names one row of one snapshot.
const refMaps = new Map(), issuedRefs = new Set();
const REF_MAPS_MAX = 500, ISSUED_MAX = 50000;
const tabKey = (target) => (target && target.tabId != null ? "tab:" + target.tabId : "default");
// The snapshot header's first key, which the agent never sees.
const RID_HEAD = /^# \{"rid":"([0-9a-z]{1,8})",/;
export function takeRefsId(page) {
  const m = typeof page === "string" ? RID_HEAD.exec(page) : null;
  return m ? { rid: m[1], page: "# {" + page.slice(m[0].length) } : { rid: null, page };
}
const REVEAL = / reveal="(\d+)"/;
// A nav row's link refs: the keys of its links={ref: name} map. A key follows
// { or , unescaped; a quote inside a name is escaped.
const LINKS = / links=(\{.*?\})(?= frame=\d+$|$)/, LINK_KEY = /([{,])"(\d+)":/g;
const linkRefs = (l) => { const m = LINKS.exec(l); return m ? [...m[1].matchAll(LINK_KEY)].map((x) => x[2]) : []; };
// A diff (`prev`, the map it was taken against, and a page that answered with
// `unchanged`) keeps prev's refs under the numbers this server showed for them: page
// refs prev named map back to those, and the rows it didn't print stay valid.
function issueRefs(keys, rid, page, prev) {
  const nl = page.indexOf("\n");
  const lines = nl < 0 ? [] : page.slice(nl + 1).split("\n");
  let shown = lines.map((l) => l.slice(0, l.indexOf(" ")));
  const linked = lines.flatMap(linkRefs);
  const h = prev ? JSON.parse(page.slice(2, nl < 0 ? page.length : nl)) : null;
  const back = new Map();
  if (h && h.unchanged != null) for (const a of prev.refs) back.set(prev.toPage ? prev.toPage.get(a) || a : a, a);
  else prev = null;
  let toPage = null;
  if (back.size || shown.some((r) => issuedRefs.has(r)) || linked.some((r) => issuedRefs.has(r))) {
    const taken = new Set(shown.concat(linked, [...back.values()])), as = new Map(back);
    let next = 1;
    for (const r of shown.concat(linked)) {
      if (as.has(r) || !issuedRefs.has(r)) continue;
      while (taken.has(String(next)) || issuedRefs.has(String(next))) next++;
      as.set(r, String(next++));
    }
    const out = (r) => as.get(r) || r;
    for (let i = 0; i < lines.length; i++) {
      const r = shown[i];
      lines[i] = out(r) + lines[i].slice(r.length).replace(REVEAL, (m, b) => ` reveal="${out(b)}"`)
        .replace(LINKS, (m, o) => " links=" + o.replace(LINK_KEY, (x, p, k) => `${p}"${out(k)}":`));
      shown[i] = out(r);
    }
    for (let i = 0; i < linked.length; i++) linked[i] = out(linked[i]);
    const head = h || JSON.parse(page.slice(2, nl));
    if (as.has(head.focus)) head.focus = as.get(head.focus);
    if (head.gone) head.gone = head.gone.map(out);
    page = ["# " + JSON.stringify(head)].concat(lines).join("\n");
    toPage = new Map([...as].filter(([p, a]) => p !== a).map(([p, a]) => [a, p]));
    if (!toPage.size) toPage = null;
  }
  shown = shown.concat(linked);
  for (const r of shown) { issuedRefs.delete(r); issuedRefs.add(r); }
  for (const r of issuedRefs) { if (issuedRefs.size <= ISSUED_MAX) break; issuedRefs.delete(r); }
  const gone = new Set(prev && h.gone || []);
  const kept = prev ? [...prev.refs].filter((a) => !gone.has(a)) : [];
  const st = { rid, refs: new Set(kept.concat(shown)), toPage };
  for (const k of keys) {
    refMaps.delete(k);
    refMaps.set(k, st);
  }
  while (refMaps.size > REF_MAPS_MAX) refMaps.delete(refMaps.keys().next().value);
  return page;
}
// A snapshot page's reply as the agent sees it, its refs remembered for target.
export function keepSnapshot(target, raw, prev) {
  const { rid, page } = takeRefsId(raw);
  if (!rid) return page;
  const c = callNotes.getStore();
  return issueRefs([tabKey(target)].concat(c && c.moved ? [tabKey({ tabId: c.moved })] : []), rid, page, prev);
}
class RefMiss extends Error {
  constructor(ref) { super(`ref ${ref} is stale or unknown`); this.ref = String(ref); }
}
// A ref the tab's last snapshot showed, as the page knows it, with that map's
// rid. Any other ref could only miss, so the call ends here, before page JS.
function pageRef(ref, st) {
  const r = String(ref);
  if (!st || !st.refs.has(r)) throw new RefMiss(r);
  return { ref: st.toPage ? st.toPage.get(r) || r : r, rid: st.rid };
}
// Every object in A that carries a ref gets its rid beside it, so the source
// varies only with the ref. A ref nested in A (one of fill's fields) that the
// snapshot did not show goes without a rid, so only its own field misses.
function withRid(v, st, nested = false) {
  if (Array.isArray(v)) return v.map((x) => withRid(x, st, true));
  if (!v || typeof v !== "object") return v;
  let o = v;
  for (const k in v) {
    const x = v[k];
    if (!x || typeof x !== "object") continue;
    const y = withRid(x, st, true);
    if (y !== x) { if (o === v) o = { ...v }; o[k] = y; }
  }
  if (v.ref == null || v.ref === "") return o;
  if (nested && !(st && st.refs.has(String(v.ref)))) return o;
  return { ...o, ...pageRef(v.ref, st) };
}

// Matching is always case-insensitive, so a leading (?i), which JS regexes
// refuse as an invalid group, is dropped instead of failing the call. A
// label_pattern's end anchor also lets a required mark or colon through
// ("^Degree$" names "Degree *"); a rewrite that would not compile is skipped.
const INLINE_I = /^\(\?i\)/;
const END_ANCHOR = /(\\*)\$(?=$|[|)])/g;
function normPattern(p, label) {
  p = p.replace(INLINE_I, "");
  if (!label || /\[[^\]]*\$/.test(p)) return p;
  const wide = p.replace(END_ANCHOR, (m, esc) => (esc.length % 2 ? m : esc + "[\\s*:]*$"));
  try { new RegExp(wide, "i"); return wide; } catch { return p; }
}
const normKey = (o, k) => {
  if (!o || typeof o[k] !== "string") return o;
  const p = normPattern(o[k], k === "label_pattern");
  return p === o[k] ? o : { ...o, [k]: p };
};
export function normPatterns(args) {
  const out = normKey(normKey(args, "label_pattern"), "query");
  return Array.isArray(out.fields) ? { ...out, fields: out.fields.map((f) => normKey(f, "label_pattern")) } : out;
}

export function validateLabelPattern(tool, p, param = "label_pattern") {
  try { new RegExp(p, "i"); } catch (e) { throw new Error(`${tool}: invalid ${param}: ${e.message}`); }
}

const runPage = (tool, name, A, target, opts = {}) => evalJs(pageScript(name, A), target, { tool, ...opts });

// ---- page tools ----

async function getText(args = {}) {
  const { selector, ref, html = false, target } = args;
  const maxChars = Math.max(1, Number(args.maxChars) || 20000);
  const offset = Math.max(0, Number(args.offset) || 0);
  return runPage("get_text", "get_text", { selector, ref, html, maxChars, offset }, target);
}

// Frame rows per tab handle, from that tab's last accessibility_snapshot
// {frames:true}. They live here: page JS can't see into cross-origin frames,
// and the runtime's REPLs respawn after a dialog abort or a timeout.
const frameRefs = new Map();
const FRAME_REFS_MAX = 50;
const FRAME_REF = /^f\d+$/;
function frameHost(url) {
  try { const u = new URL(url); return u.host || (u.protocol + u.pathname).slice(0, 60); } catch { return String(url).slice(0, 60); }
}

// Sign-in and challenge frames are the user's, and so is any frame without an
// http(s) URL (about:blank, srcdoc, script-written, no AXURL): challenges often
// run in those. The path matters only for google.com, which serves reCAPTCHA
// under /recaptcha beside ordinary embeds.
const HANDOFF_HOST = /^(accounts\.google\.com|(www\.)?recaptcha\.net|([^.]+\.)*hcaptcha\.com|challenges\.cloudflare\.com|appleid\.apple\.com|idmsa\.apple\.com|([^.]+\.)*arkoselabs\.com|login\.microsoftonline\.com|login\.live\.com|([^.]+\.)*captcha-delivery\.com|([^.]+\.)*awswaf\.com|([^.]+\.)*geetest\.com|([^.]+\.)*friendlycaptcha\.com)$/;
function handoffFrame(url) {
  let u;
  try { u = new URL(url); } catch { return true; }
  if (!/^https?:$/.test(u.protocol) || !u.hostname) return true;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  return HANDOFF_HOST.test(host) || (/^(www\.)?google\.com$/.test(host) && /^\/recaptcha(\/|$)/.test(u.pathname));
}
const handoffError = (w) => `${w.role} ${JSON.stringify(w.name)} is sign-in, challenge or password UI; hand it to the user`;

// Frame refs reach nothing but click {trusted:true}: no typing, reading or
// uploading into embedded frames.
function guardFrameRefs(name, args) {
  const refs = [args.ref].concat(Array.isArray(args.fields) ? args.fields.map((f) => f && f.ref) : []);
  if (!refs.some((r) => r != null && FRAME_REF.test(String(r)))) return;
  if (name !== "click" || args.trusted !== true) throw new Error(`${name}: frame refs need click {trusted:true}`);
}

// Why the frame walk didn't run, coded: the runtime's own reasons pass through,
// and a raw bridge or AppleScript failure never reaches the caller as is.
function codeFrameError(msg) {
  if (/^no page area: |^Accessibility permission required/.test(msg)) return msg;
  const coded = codeOsaError(msg);
  if (/^[a-z][a-z_]*: /.test(coded) || translatePermissionError(msg)) return coded;
  const num = / \((-\d+)\)$/.exec(msg);
  return "frames_unreadable: Accessibility could not read the page's frames; the page rows are unaffected, retry for frame rows" + (num ? ` (AppleScript ${num[1]})` : "");
}

async function accessibilitySnapshot(args = {}) {
  const { role = null, query = null, target, frames = false, diff = false } = args;
  const max = args.max == null ? 500 : Math.max(0, Number(args.max) || 0);
  if (query != null) validateLabelPattern("accessibility_snapshot", query, "query");
  if (diff && frames === true) throw new Error("bad_args: accessibility_snapshot takes diff or frames, not both");
  if (target && target.tabId != null) frameRefs.delete(String(target.tabId));
  // Only a diff's A carries a rid, so a plain snapshot keeps its byte-identical source.
  const prev = diff ? refMaps.get(tabKey(target)) : null;
  const keep = (raw) => keepSnapshot(target, raw, prev);
  if (frames !== true) return keep(await runPage("accessibility_snapshot", "snapshot", prev ? { max, role, query, since: prev.rid } : { max, role, query }, target));
  const r = await rt("snapshotFrames", { target, js: buildEvalWrapper(pageScript("snapshot", { max, role, query, frames: true })) });
  if (r.tabId) frameRefs.delete(r.tabId);
  const page = keep(parsePage(r.page));
  if (typeof page !== "string" || !page.startsWith("# ")) return page;
  const nl = page.indexOf("\n");
  const head = JSON.parse(page.slice(2, nl < 0 ? page.length : nl));
  delete head.iw;
  delete head.ih;
  delete head.fr;
  const lines = [];
  if (r.error) head.frames = { error: codeFrameError(r.error) };
  else {
    const roles = role == null ? null : [].concat(role);
    const re = query == null ? null : new RegExp(query, "i");
    const rows = {};
    let truncated = !!r.truncated;
    for (const row of r.frames || []) {
      if (roles && !roles.includes(row.role)) continue;
      const up = row.up || [];
      const flags = [row.url].concat(up).some(handoffFrame) ? row.flags.concat("handoff") : row.flags;
      const line = `${row.role} ${JSON.stringify(row.name)} frame=${JSON.stringify(frameHost(row.url))}${flags.map((f) => " " + f).join("")}`;
      if (re && !re.test(line)) continue;
      if (lines.length >= max) { truncated = true; break; }
      const ref = "f" + (lines.length + 1);
      rows[ref] = { url: row.url, up, role: row.role, name: row.name, ord: row.ord, handoff: flags.includes("handoff") || flags.includes("secure") };
      lines.push(ref + " " + line);
    }
    head.frames = truncated ? { count: lines.length, truncated: true } : { count: lines.length };
    if (r.tabId) {
      frameRefs.set(r.tabId, { url: head.url, rows });
      if (frameRefs.size > FRAME_REFS_MAX) frameRefs.delete(frameRefs.keys().next().value);
    }
  }
  return ["# " + JSON.stringify(head) + (nl < 0 ? "" : page.slice(nl))].concat(lines).join("\n");
}

// The runtime resolves the target, so it gets this ref's row from every tab
// that has one and keeps the row stored under the tab it resolved.
async function frameClick({ ref, raise, target }) {
  const rows = {};
  for (const [h, e] of frameRefs) if (e.rows[ref]) rows[h] = { url: e.url, row: e.rows[ref] };
  if (!Object.keys(rows).length) return { __perch_ref_miss: true, ref };
  // Refused before the runtime raises anything; the runtime checks again for
  // a ref that also names an ordinary row in another tab.
  const all = Object.values(rows);
  if (all.every((e) => e.row.handoff)) return { ok: false, ref, frame: frameHost(all[0].row.url), error: handoffError(all[0].row) };
  const r = await rt("frameClick", { target, raise, ref, rows, probe: pageFn("viewport", {}) });
  if (!r || !rows[r.tabId]) return r;
  const { tabId, ...rest } = r;
  return { ok: rest.ok, ref, frame: frameHost(rows[tabId].row.url), ...rest };
}

async function consoleCapture(args = {}) {
  const { mode = "read", target } = args;
  if (!["start", "read", "stop"].includes(mode)) throw new Error(`console_capture: unknown mode '${mode}' (expected start | read | stop)`);
  const r = await runPage("console_capture", "console_" + mode, {}, target);
  if (!r || typeof r !== "object" || typeof r.id !== "string") return r;
  const { id, gen, prevGen, ...out } = r;
  if (mode === "start") consoleGens.set(id, gen);
  else {
    if (prevGen !== (consoleGens.get(id) || 0)) { out.partial = true; out.note = "another perch call read entries since your last read; some may be missing"; }
    consoleGens.delete(id);
    if (!(mode === "stop" && !out.stillCapturing)) consoleGens.set(id, gen);
  }
  while (consoleGens.size > CONSOLE_GENS_MAX) consoleGens.delete(consoleGens.keys().next().value);
  return out;
}
// The capture state's gen this server last saw, keyed by that state's page-made
// id (one per document and capture): a read whose prevGen differs follows
// another server's drain. With no entry, 0 assumes nothing was drained before.
const consoleGens = new Map(), CONSOLE_GENS_MAX = 500;

async function notify(args = {}) {
  const { message, title = "perch", subtitle, sound = "Glass", tabId } = args;
  if (typeof message !== "string" || !message) throw new Error("bad_args: notify needs a `message` (a non-empty string)");
  const given = tabId != null ? await handOff(tabId) : null;
  const opts = { withTitle: title };
  if (subtitle) opts.subtitle = subtitle;
  if (sound) opts.soundName = sound;
  await deps.post(message, opts);
  return given ? { ok: true, ...given } : { ok: true };
}

// notify {tabId}: the tab is the user's from now on. Its claim goes, so no sweep closes
// it; a loft window perch made for it leaves perch's lists, so neither the idle close
// nor perch exiting touches it, and moves onto the user's display behind the app in
// front (live, Canary: a bounds change raised nothing), its loft then let go.
async function handOff(tabId, waits = true) {
  if (typeof tabId !== "string" || !tabId) throw new Error("bad_args: notify tabId is a handle from list_tabs or new_tab");
  if (isRoomTab(tabId)) throw new Error("bad_args: a room tab reaches the user through rooms view; notify without tabId and name the command");
  tabClaimSet(tabId, null);
  const key = loft.tabWin.get(tabId);
  if (!key) return { handed: tabId };
  const [app, id] = key.split("\0");
  // A handoff loft up (its holder, e.g. a batch of jobs, brings the windows over
  // when it takes it down): the window waits there. Else, or if it won't go there,
  // it goes to the user's display now.
  const hold = waits ? loftHolder("handoff") : null;
  let r = { moved: false };
  if (hold) { try { r = await rt("loftHandOff", { app, id, hold: hold.displayId }); } catch {} }
  if (!r.held) { try { r = await rt("loftHandOff", { app, id }); } catch {} }
  const ids = loft.wins.get(app);
  if (ids) { ids.delete(id); if (!ids.size) loft.wins.delete(app); }
  for (const [tab, k] of loft.tabWin) if (k === key) loft.tabWin.delete(tab);
  loftIdle.used.delete(key);
  loft.winInfo.delete(key);
  loft.parked.delete(key);
  deskGone.push({ app, id });
  await deskFlush();
  const lid = loft.winLoft.get(key);
  if (lid) { loft.winLoft.delete(key); await loftRelease(lid); }
  loftIdleArm(0);
  return r.held ? { handed: tabId, held: "handoff" } : { handed: tabId, moved: !!r.moved };
}

const MIME_BY_EXT = {
  pdf:  "application/pdf",
  doc:  "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt:  "text/plain",
  rtf:  "application/rtf",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  pages: "application/x-iwork-pages-sffpages",
  png:  "image/png",
  mp4:  "video/mp4",
  jpg:  "image/jpeg",
  jpeg: "image/jpeg",
};

// `cap(abs, size)` sees the size from a stat before anything is read, and may throw.
async function readUserFile(p, encoding, cap) {
  if (typeof p !== "string" || !p) throw new Error(`bad_args: a file path is a non-empty string; got ${JSON.stringify(p)}`);
  const abs = p.startsWith("~")
    ? resolvePath(homedir(), p.slice(p.startsWith("~/") ? 2 : 1))
    : resolvePath(p);
  try {
    if (cap) cap(abs, (await stat(abs)).size);
    return { abs, data: await readFile(abs, encoding) };
  }
  catch (e) { throw e.cap ? e : new Error(`cannot read ${abs}: ${e.message}`); }
}

// Splits text into <= max UTF-16 unit chunks without cutting a surrogate pair.
export function chunkUtf16(text, max = 20) {
  const out = [];
  let cur = "";
  for (const ch of text) {
    if (cur.length + ch.length > max) { out.push(cur); cur = ""; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

const pageFn = (name, A) => buildEvalWrapper(pageScript(name, A));
// A new-tab click's second pass: runs what the first pass kept, once, and
// answers with the kept owner token for the runtime to check against its probe's.
// A run slot becomes `done`, so the call that owned it hears, as `taken`, that
// another call's second pass ran its element.
export const CLICK_BLANK_GO = buildEvalWrapper(`const k = window.__perch_blank;
if (k && k.run) window.__perch_blank = { done: k.tok, at: Date.now() };
else if (k && k.clash) window.__perch_blank = null;
if (k && k.clash) return { ok: false, error: "another perch call on this tab is mid-click; nothing was clicked, retry" };
const r = k && k.run && k.run();
if (r) { r.tok = k.tok; return r; }
return { ok: false, error: "the page changed before the click; nothing was clicked", taken: (k && k.done) || undefined };`);

// How long click {readback} waits for the element's text or the url to change.
const READBACK_SETTLE = 2000;
const readbackSteps = (readback) => readback ? {
  read: pageFn("readback_read", { readback }),
  readFinal: pageFn("readback_read", { readback, final: true }),
  settle: READBACK_SETTLE,
} : {};

async function trustedClick({ ref, selector, label_pattern, x, y, raise, target, readback }) {
  if (!ref && !selector && !label_pattern && (x == null || y == null)) throw new Error("click {trusted:true} requires `ref`, `selector`, `label_pattern`, or both `x` and `y`");
  const probing = !!(ref || selector || label_pattern);
  return rt("trustedClick", {
    target, raise, x, y,
    probe: probing ? pageFn("trusted_probe", { ref, selector, label_pattern }) : null,
    frames: probing ? null : pageFn("trusted_frames", {}),
    cal: probing ? pageFn("trusted_cal", {}) : null,
    calReset: probing ? pageFn("trusted_cal", { reset: true }) : null,
    check: pageFn("trusted_check", {}),
    wait: pageFn("trusted_check", { wait: true }),
    arm: readback ? pageFn("readback_arm", { readback, probed: probing }) : null,
    ...readbackSteps(readback),
  }, readback ? { lane: "slow" } : {});
}

// A cross-origin iframe's controls are outside the page's JS world. Open its
// own URL in a background room tab when the caller clicks the iframe element.
async function roomFrameClick(target, selector, readback) {
  const t = await roomTarget(target, "click");
  let frame;
  try {
    frame = await roomRead(t, `JSON.stringify((()=>{const e=document.querySelector(${JSON.stringify(selector)});return e&&e.tagName==='IFRAME'?{src:e.src,origin:location.origin}:null})())`);
  } catch { return { ok: false, error: "click: could not verify whether the selector names an embedded frame; nothing was clicked" }; }
  if (!frame) return null;
  if (handoffFrame(frame.src)) return { ok: false, error: `iframe ${frame.src} is sign-in or challenge UI; hand it to the user` };
  const url = new URL(frame.src);
  if (url.origin === frame.origin) return null;
  if (readback) return { ok: false, error: "click: opening a frame tab takes no readback; call click without readback" };
  const { targetId } = await t.conn.send("Target.createTarget", { url: frame.src, background: true });
  const tabId = `room:${t.name}:${targetId}`;
  await roomLeaseChange(tabId, () => { roomClaimSet(tabId, roomClaimNew(t.name, tabId, null)); return roomLeaseNew(tabId); });
  return { ok: true, opened: { tabId, url: frame.src } };
}

// Background fields use the browser's trusted editing command; the explicit
// foreground route keeps the hardware-style keystrokes. Both verify the value.
async function trustedFill({ ref, selector, label_pattern, text, trusted, raise, target }) {
  const key = { ref, selector, label_pattern, text, trusted };
  const by = label_pattern && !ref && !selector ? "_label" : "";
  if (!raise) return runPage("fill", "trusted_fill_background" + by, key, target);
  return rt("trustedFill", {
    target, raise,
    probe: pageFn("trusted_fill_probe" + by, { ...key, forFill: true, background: !raise }),
    cal: pageFn("trusted_cal", {}),
    calReset: pageFn("trusted_cal", { reset: true }),
    check: pageFn("trusted_check", { ...key, forFill: true }),
    chunks: chunkUtf16(text),
  });
}

// How long file_upload looks for the file name after the site took the file.
const UPLOAD_SHOWN_WAIT = 1000;
// The file crosses the bridge base64 in one script. A one-shot osascript takes
// that script as an argument, so without the daemons the kernel's ~1MB argument
// limit caps it (700KB grows to ~930KB).
const UPLOAD_MAX = 25 << 20, UPLOAD_MAX_ONESHOT = 700 << 10;
function uploadCap(abs, size) {
  const d = DAEMONS.fast;
  const daemon = !!d && !d.disabled;
  const max = daemon ? UPLOAD_MAX : UPLOAD_MAX_ONESHOT;
  if (size <= max) return;
  const mb = (n) => (n / (1 << 20)).toFixed(1) + "MB";
  const msg = daemon
    ? `file_upload: ${abs} is ${mb(size)}, over the 25MB cap`
    : `file_upload: ${abs} is ${Math.ceil(size / 1024)}KB, over the 700KB cap without the osascript daemon (PERCH_DAEMON=0 or it failed to start)`;
  throw Object.assign(new Error(msg), { cap: true });
}
export const UPLOAD_TAKEN = "file_upload: another perch call on this tab replaced this upload's state";
// key: the args both page phases compare with the state's. With up, the answer
// counts only when it is the state this call's tok names; up "drop" also reads
// the drop's own evidence.
async function uploadShown(target, key, up, tok) {
  try {
    const js = up === "drop" ? pageFn("file_upload_drop_shown", key) : pageFn("file_upload_shown", { ...key, up });
    const r = await rt("wait", { target, js, timeout: UPLOAD_SHOWN_WAIT, interval: 50, tok: up ? tok : undefined }, { lane: "slow" });
    const v = r.value;
    return up ? { own: !!v.seen && v.tok === tok, lost: !v.seen || v.tok !== tok, shown: v.shown, took: v.took } : { own: true };
  } catch { return { own: false }; }
}
async function fileUpload(args = {}) {
  const { selector, ref, label_pattern, path, target, raise = false } = args;
  if (!path) throw new Error("file_upload requires `path`");
  if (label_pattern != null) {
    if (ref || selector) throw new Error("file_upload: pass `label_pattern` alone, without `ref` or `selector`");
    validateLabelPattern("file_upload", label_pattern);
  }
  const { abs, data } = await readUserFile(path, undefined, uploadCap);
  const name = abs.split("/").pop();
  if (raise && !ref && !selector && !label_pattern) return chooserUpload({ target, abs, name, open: true });
  if (raise) return chooserUpload({ selector, ref, label_pattern, target, abs, name });
  const mime = MIME_BY_EXT[name.split(".").pop().toLowerCase()] || "application/octet-stream";
  const key = { ref, selector, label_pattern, name };
  let r = await runPage("file_upload", "file_upload", { selector, ref, label_pattern, b64: data.toString("base64"), name, mime }, target);
  const tok = r && r.tok;
  if (r) delete r.tok;
  // A zone with no input gets a drop; so does a hidden input nothing reacted to
  // within the wait, on its zone.
  const who = r && r.who;
  const taken = (tail) => ({ ...r, ok: false, error: `${UPLOAD_TAKEN}; ${who ? `the file was set on ${who} but ` : ""}${tail}; not verified` });
  if (r && r.unwired) {
    delete r.unwired;
    delete r.who;
    const seen = await uploadShown(target, key, true, tok);
    if (seen.own) return r;
    if (seen.lost) return taken("no drop was made");
  }
  if (r && (r.drop || who)) {
    delete r.drop;
    const drop = await runPage("file_upload", "file_upload_drop", key, target);
    if (drop && drop.__perch_error != null) return drop;
    if (drop && drop.lost) return taken("no drop was made");
    if (drop && drop.tok !== undefined && drop.tok !== tok) return taken("the drop ran on the other call's state");
    if (drop) delete drop.tok;
    r = { ...r, ...drop };
  }
  if (!r || r.shown !== false || r.took || !(r.ok === true || r.dropped)) return r;
  // Best effort: an input already holds the file, so a failed poll leaves shown:false.
  // A drop nothing took stays {ok:false}; one only a preview or request confirmed says so in took.
  const seen = await uploadShown(target, key, r.dropped ? "drop" : false, tok);
  if (seen.own) {
    r.shown = seen.shown !== false;
    if (r.dropped) { r.ok = true; delete r.error; if (!r.shown && seen.took) r.took = seen.took; }
  }
  return r;
}

// How long file_upload {raise:true} watches the page for the chosen file.
const CHOOSER_SHOWN_WAIT = 5000;
// A site with no file input of its own opens the native chooser from a click:
// refuse if one is open already (the user's), click the control raised, type the
// path into the chooser, then believe the page only when it shows the file.
// open: the chooser is already open (a click opened it); nothing is clicked.
async function chooserUpload({ selector, ref, label_pattern, target, abs, name, open = false }) {
  const was = (await rt("chooser", { target, probe: true })).open;
  if (open && !was) return { ok: false, error: "file_upload: raise:true needs the control that opens the chooser (`ref`, `selector` or `label_pattern`); with none it fills a chooser already open, and none is" };
  if (!open && was) return { ok: false, chooser: "open", error: 'file_upload: a file chooser is already open in this browser, so nothing was clicked; file_upload {path, raise:true} with no control chooses the file in it, press {key:"Escape", dialog:true} cancels it' };
  const before = await runPage("file_upload", "upload_census", { name }, target);
  if (!before || before.__perch_error != null || before.media == null) return before;
  let el;
  if (!open) {
    const clicked = await trustedClick({ ref, selector, label_pattern, raise: true, target });
    if (!clicked || clicked.ok !== true) return { ...clicked, ok: false, error: (clicked && clicked.error) || "file_upload: the click on the control didn't land; no chooser was used" };
    el = clicked.el;
  }
  const picked = await rt("chooser", { target, path: abs, open }, { lane: "slow" });
  if (!picked.ok) return { ok: false, el, ...picked, error: "file_upload: " + picked.error };
  let seen = null;
  try {
    const r = await rt("wait", { target, js: pageFn("upload_census_seen", { name, before }), timeout: CHOOSER_SHOWN_WAIT, interval: 100 }, { lane: "slow" });
    seen = r && r.value;
  } catch {}
  if (!seen) return { ok: false, el, chooser: true, shown: false, error: "file_upload: " + name + " was chosen in the chooser but the page showed no new preview or file name; not verified" };
  return { ok: true, el, chooser: true, shown: true };
}

// A room click that should start a download. Chromium in the room writes into
// its /downloads mount, which is ~/.rooms/downloads/<name> on the Mac; for this
// one click the room allows downloads (saved under their guid), then deny comes
// back even if the click throws. The guid file is renamed to the site's
// suggested name, with " (n)" before the extension when that name is taken.
const ROOM_DOWNLOAD_START_MS = 3000, ROOM_DOWNLOAD_MS = 25000;
async function roomDownloadClick(args) {
  if (!isRoomTab(args.target?.tabId)) throw new Error("bad_args: click: `download` is for room tabs (room:<name>:<id>)");
  if (args.hover) throw new Error("click: hover starts no download");
  const t = await roomTarget(args.target, "click");
  const dir = join(rooms.home, "downloads", t.name);
  let begun = null, done = null;
  t.conn.download = (method, P) => {
    if (method === "Browser.downloadWillBegin") begun = P;
    else if (begun && P.guid === begun.guid && (P.state === "completed" || P.state === "canceled")) done = P;
  };
  const until = async (seen, ms) => {
    for (const end = Date.now() + ms; !seen() && Date.now() < end;) await new Promise((r) => setTimeout(r, 100));
    return seen();
  };
  await t.conn.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: "/downloads", eventsEnabled: true });
  try {
    const { download, ...rest } = args;
    const clicked = await click(rest);
    if (!clicked || clicked.ok === false) return clicked;
    if (!await until(() => begun, ROOM_DOWNLOAD_START_MS)) return { ...clicked, ok: false, error: `click: no download started within ${ROOM_DOWNLOAD_START_MS / 1000}s; nothing was saved` };
    if (!await until(() => done, ROOM_DOWNLOAD_MS)) return { ...clicked, ok: false, error: `timeout: ${begun.suggestedFilename} had not finished downloading after ${ROOM_DOWNLOAD_MS / 1000}s; it may still land in ${dir} as ${begun.guid}` };
    if (done.state !== "completed") return { ...clicked, ok: false, error: `click: the download of ${begun.suggestedFilename} was canceled` };
    const taken = new Set(readdirSync(dir));
    const base = basename(begun.suggestedFilename || "download").replace(/^\.+/, "") || "download";
    const dot = base.lastIndexOf(".");
    const [stem, ext] = dot > 0 ? [base.slice(0, dot), base.slice(dot)] : [base, ""];
    let name = base;
    for (let n = 1; taken.has(name); n++) name = `${stem} (${n})${ext}`;
    const file = join(dir, name);
    renameSync(join(dir, begun.guid), file);
    return { ...clicked, download: { file, bytes: statSync(file).size } };
  } finally {
    t.conn.download = null;
    await t.conn.send("Browser.setDownloadBehavior", { behavior: "deny" }).catch(() => {});
  }
}

// A click or fill the page refused before sending anything (the element not
// there yet, or natively disabled) runs again until it lands or settleClock.ms
// passes, then answers with `waited`. A navigation (a new href) ends the wait.
export const settleClock = { ms: Number(process.env.PERCH_SETTLE_MS ?? 1500), now: () => Date.now(), sleep: (ms) => sleep(ms) };
const unsentOf = (r) => (r && typeof r === "object" && typeof r.__perch_unsent === "string" ? r.__perch_unsent : null);
async function settle(run) {
  const t0 = settleClock.now(), budget = callBudget(), ms = budget ? Math.min(settleClock.ms, budget) : settleClock.ms;
  const first = await run();
  let r = first, step = 100;
  for (let href = unsentOf(r); href && settleClock.now() - t0 + step <= ms && !callNotes.getStore()?.signal?.aborted;) {
    await settleClock.sleep(step);
    step = Math.min(step * 2, 400);
    r = await run();
    const h = unsentOf(r);
    if (h !== href) break;
  }
  if (r !== first) {
    if (r && typeof r === "object") {
      for (const k of ["late", "warning"]) if (first[k] !== undefined && r[k] === undefined) r[k] = first[k];
      r.waited = settleClock.now() - t0;
    }
  }
  return r;
}

async function click(args = {}) {
  if (args.download) return roomDownloadClick(args);
  // A room has no cursor or window of the user's to disturb, so its clicks are
  // real input unless the caller passes trusted:false; pages that ignore el.click() still open.
  const roomDefault = isRoomTab(args.target?.tabId) && !args.hover;
  const { ref = null, selector = null, label_pattern = null, x = null, y = null, trusted = roomDefault, raise = false, hover = false, target, readback = null } = args;
  if (readback != null && (typeof readback !== "string" || !readback.trim())) throw new Error("click: `readback` must be a CSS selector");
  if (hover && (trusted || readback || x != null || y != null)) throw new Error("click: hover is untrusted and element-only");
  if (label_pattern != null) {
    if (ref || selector || x != null || y != null) throw new Error("click: pass `label_pattern` alone, without `ref`, `selector` or `x`/`y`");
    validateLabelPattern("click", label_pattern);
  }
  if (trusted && ref != null && FRAME_REF.test(String(ref))) {
    if (readback) throw new Error("click: frame refs take no readback");
    return frameClick({ ref, raise, target });
  }
  if (selector && isRoomTab(target?.tabId) && !hover) {
    const frame = await roomFrameClick(target, selector, readback);
    if (frame) return frame;
  }
  if (trusted) return trustedClick({ ref, selector, label_pattern, x, y, raise, target, readback });
  if (!ref && !selector && !label_pattern) throw new Error("click requires `ref`, `selector`, or `label_pattern` (x/y is screen coords, trusted:true only)");
  const A = { ref, selector, label_pattern };
  if (hover) return settle(() => runPage("click", "hover", A, target));
  const go = CLICK_BLANK_GO;
  if (!readback) return settle(async () => parsePage(await rt("clickPage", { target, click: pageFn("click", { ...A, probe: true }), go }, { raw: true })));
  return settle(() => rt("click", { target, click: pageFn("click_readback", { ...A, probe: true, readback }), go, ...readbackSteps(readback) }, { lane: "slow" }));
}

const KEY_CODES = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46, Space: 32, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34 };
for (let i = 1; i <= 12; i++) KEY_CODES["F" + i] = 111 + i;
// Virtual keycodes and the characters AppKit attaches (NS function-key range for
// arrows, Home/End, PageUp/PageDown, forward Delete and F-keys).
const VKEYS = {
  Enter: [36, "\r"], Escape: [53, "\u001b"], Tab: [48, "\t"], Backspace: [51, "\u007f"], Delete: [117, "\uF728"], Space: [49, " "],
  ArrowUp: [126, "\uF700"], ArrowDown: [125, "\uF701"], ArrowLeft: [123, "\uF702"], ArrowRight: [124, "\uF703"],
  Home: [115, "\uF729"], End: [119, "\uF72B"], PageUp: [116, "\uF72C"], PageDown: [121, "\uF72D"],
};
[122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111].forEach((vk, i) => { VKEYS["F" + (i + 1)] = [vk, String.fromCharCode(0xF704 + i)]; });
const MODIFIERS = { cmd: "metaKey", meta: "metaKey", ctrl: "ctrlKey", alt: "altKey", option: "altKey", shift: "shiftKey" };

// "cmd+shift+k" -> KeyboardEvent init fields. A trailing "+" is the key itself ("cmd++").
export function parseKey(chord) {
  const parts = String(chord ?? "").split(/\+(?=.)/);
  const name = parts.pop();
  const bad = () => new Error(`press: unknown key ${chord}`);
  const out = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
  for (const m of parts) {
    const k = MODIFIERS[m.toLowerCase()];
    if (!k) throw bad();
    out[k] = true;
  }
  const named = Object.keys(KEY_CODES).find((k) => k.toLowerCase() === name.toLowerCase());
  if (named) return { key: named === "Space" ? " " : named, code: named, keyCode: KEY_CODES[named], ...out };
  if (name.length !== 1) throw bad();
  const up = name.toUpperCase();
  const key = out.shiftKey ? up : name;
  if (/[A-Z]/.test(up)) return { key, code: "Key" + up, keyCode: up.charCodeAt(0), ...out };
  if (/[0-9]/.test(name)) return { key, code: "Digit" + name, keyCode: name.charCodeAt(0), ...out };
  return { key, code: "", keyCode: 0, ...out };
}

// ANSI virtual keycodes by key position: a character's index is its keycode.
// "\0" marks positions that hold no letter or digit.
const ANSI_KEYS = "asdfhgzxcv\0bqweryt123465\0" + "97\0" + "80\0ou\0ip\0lj\0k\0\0\0\0nm";
// A shifted digit's character depends on the layout, so only letters take shift.
function ansiKey(k) {
  if (!/^(Key[A-Z]|Digit[0-9])$/.test(k.code) || (k.shiftKey && k.code.startsWith("Digit"))) return null;
  const ch = k.code.slice(-1).toLowerCase();
  return [ANSI_KEYS.indexOf(ch), k.key];
}

// Command/Control/Option chords are refused: posted for real they can fire
// browser menu shortcuts. Untrusted press covers chords at the page level.
async function trustedPress({ key, ref, selector, target }) {
  const k = parseKey(key);
  const v = VKEYS[k.code] || ansiKey(k);
  // A room's keys are CDP events for the page, never posted to an app's menus.
  const room = isRoomTab(target && target.tabId);
  if (!room && (!v || k.metaKey || k.ctrlKey || k.altKey)) throw new Error("press: trusted takes a named key (Enter, Escape, Tab, Backspace, Delete, Space, arrows, Home, End, PageUp, PageDown, F1-F12), a letter or a digit, optionally with shift (letters only)");
  return rt("trustedPress", {
    target, key, vk: v ? v[0] : 0, uni: v ? v[1] : k.key, flags: k.shiftKey ? 0x20000 : 0,
    probe: pageFn("viewport", {}),
    arm: pageFn("trusted_key_arm", { ref, selector, key: k.key, shift: k.shiftKey }),
    check: pageFn("trusted_key_check", {}),
    final: pageFn("trusted_key_check", { final: true }),
  });
}

// Enter accepts, Escape dismisses; a string is typed into a prompt before Enter.
async function answerDialog(args) {
  const { key, dialog, target } = args;
  if (key !== "Enter" && key !== "Escape") throw new Error('press {dialog}: key must be "Enter" (accept) or "Escape" (dismiss)');
  if (dialog !== true && !(typeof dialog === "string" && dialog)) throw new Error("press {dialog}: pass true, or the prompt's answer as a non-empty string");
  if (args.ref != null || args.selector != null || args.trusted) throw new Error("press {dialog} answers the browser's dialog; it takes no ref, selector or trusted");
  if (typeof dialog === "string" && key === "Escape") throw new Error("press {dialog}: a prompt's text goes with Enter; Escape dismisses it without text");
  if (!target || typeof target.tabId !== "string" || !target.tabId) throw new Error("press {dialog} requires `target.tabId` (from list_tabs), so it can never answer a dialog on a tab it was not aimed at");
  return rt("answerDialog", { key, text: typeof dialog === "string" ? dialog : undefined, target });
}

async function press(args = {}) {
  if (args.dialog != null) return answerDialog(args);
  const { key, ref = null, selector = null, trusted = false, target } = args;
  if (trusted) return trustedPress({ key, ref, selector, target });
  return runPage("press", "press", { ref, selector, ...parseKey(key) }, target);
}

const VALUE_KEYS = ["text", "checked", "option"];
const OPTION_PREFS = 10, FIELDS_FILE_MAX = 256 << 10;

function validateFields(fields) {
  if (!Array.isArray(fields) || !fields.length) throw new Error("fill: fields: empty; pass [{ref|selector|label_pattern, text|checked|option}]");
  fields.forEach((f, i) => {
    const at = `fill: fields[${i}]`;
    if (!f || (!f.ref && !f.selector && !f.label_pattern)) throw new Error(`${at} requires \`ref\`, \`selector\`, or \`label_pattern\``);
    if (VALUE_KEYS.filter((k) => f[k] != null).length !== 1) throw new Error(`${at} takes exactly one of \`text\`, \`checked\`, \`option\``);
    if (f.checked != null && typeof f.checked !== "boolean") throw new Error(`${at}: \`checked\` must be a boolean`);
    if (f.raise) throw new Error(`${at}: raise is not taken inside fields; fill that field alone with raise:true`);
    if (f.trusted != null && typeof f.trusted !== "boolean") throw new Error(`${at}: \`trusted\` must be a boolean`);
    if (f.trusted && f.text == null) throw new Error(`${at}: trusted takes \`text\`, not checked/option`);
    if (f.trusted && f.text === "") throw new Error(`${at}: clearing (text:"") does not take trusted`);
    if (Array.isArray(f.option)) {
      if (!f.option.length) throw new Error(`${at}: \`option\` list is empty`);
      if (f.option.some((o) => typeof o !== "string")) throw new Error(`${at}: \`option\` list takes only strings`);
      if (f.option.length > OPTION_PREFS) throw new Error(`${at}: \`option\` lists at most ${OPTION_PREFS} preferences`);
    }
    if (f.label_pattern) validateLabelPattern(at, f.label_pattern);
  });
}

// Native fields go in page passes; each custom combobox in between goes
// through `select`, so the whole form is one tool call and stays in order.
async function fillFields(fields, target, only, again = true) {
  validateFields(fields);
  const A = fields.map(({ ref, selector, label_pattern, text, checked, option, trusted }) =>
    ({ ref, selector, label_pattern, text: text == null ? text : String(text), checked, option: option == null ? option : Array.isArray(option) ? option.map(String) : String(option), ...(trusted ? { trusted } : {}) }));
  const results = [];
  const counts = () => {
    const skipped = results.filter((x) => x.skipped).length, unverified = results.filter((x) => x.unverified).length;
    return { ...(skipped ? { skipped } : {}), ...(unverified ? { unverified } : {}) };
  };
  // A failure after some fields landed ends the batch with them; before any
  // landed, it throws (or returns the page's error) as a single call would.
  let halted = null;
  const halt = (msg) => {
    const error = codeOsaError(String(msg));
    results.push({ ok: false, error });
    halted = { ok: false, results, error, ...counts() };
  };
  const step = async (fn) => {
    try { return await fn(); } catch (e) {
      if (!results.length) throw e;
      halt(e && e.message);
    }
  };
  // A late re-read only speaks for fields the pass before it still found landed.
  // A drift the page pinned on a later field (by) names it, as the re-read
  // names the field that may have rebuilt a list.
  const named = ({ by, ...x }) => {
    const b = results[by];
    return b && b.el ? { ...x, error: x.error.replace(/; fill it again$/, `, and fields[${by}] (${b.el}) may have changed it; fill it again`) } : x;
  };
  const recheck = (r, late) => {
    for (const [i, x] of Object.entries(r.settled || {})) if (results[i] && results[i].ok === false) results[i] = x;
    for (const [i, x] of Object.entries(r.recheck || {})) if (results[i] && (!late || results[i].ok === true)) results[i] = named(x);
    for (const [i, n] of Object.entries(r.notes || {})) if (results[i] && results[i].ok === true) results[i] = addNote(results[i], n);
  };
  let watch = false, warning = null, form, fr = null;
  // The document the earlier fields landed in is gone, so nothing proves they
  // survived; the ones that landed are flagged rather than failed.
  const changedAfter = (i) => {
    for (let k = 0; k < i; k++) if (results[k] && results[k].ok === true && !results[k].skipped) results[k].unverified = true;
    warning = `the page changed after fields[${i}]; earlier fields may have been cleared, check them`;
  };
  let from = 0;
  while (from < A.length) {
    const r = await step(() => runPage("fill", "fill_fields", { fields: A, from, only: only || undefined }, target, { reread: REREAD_JS() }));
    if (halted) return halted;
    if (!r || !Array.isArray(r.results)) {
      if (!results.length) return scriptFault("fill", r);
      halt(r && r.__perch_error != null ? scriptFault("fill", r).error : "fill: the page pass returned no results");
      return halted;
    }
    // Another server's typeahead fill replaced the state of the one just picked.
    if (r.lost) {
      const at = from - 1;
      results[at] = taTaken();
      for (let k = 0; k < at; k++) if (results[k] && results[k].ok === true && !results[k].skipped) results[k].unverified = true;
      warning = `another perch call on this tab filled a typeahead after fields[${at}]; earlier fields may have changed, check them`;
      for (let i = at + 1; i < A.length; i++) results.push({ ok: false, error: `another perch call on this tab took over after fields[${at}]; not filled` });
      return { ok: false, results, ...counts(), warning };
    }
    if (r.gone) {
      const at = r.at != null ? r.at : from - 1;
      results.push(...r.results);
      changedAfter(at);
      for (let i = at + 1; i < A.length; i++) results.push({ ok: false, error: `the page changed after fields[${at}]; not filled` });
      return { ok: false, results, ...counts(), warning };
    }
    results.push(...r.results);
    recheck(r);
    watch = !!r.watch;
    form = r.form;
    if (r.defer == null) { fr = r.fr ? r : null; break; }
    const f = A[r.defer];
    // A trusted entry types into the field this pass resolved and held, never
    // one trusted_fill_background finds by its own looser label match.
    const s = await step(async () => {
      if (!f.trusted) return f.text != null ? pickTypeahead(taArgs(f), target, r.tok) : selectPrefs(f, target);
      const key = taArgs(f, true);
      const t = await runPage("fill", "trusted_fill_background", { held: true, at: r.defer, f, ...key }, target);
      if (t && (t.lost || (t.tok !== undefined && t.tok !== r.tok))) return taTaken(t.el ? { el: t.el } : {});
      return taMine(t, r.tok) ? { ...await pickSuggestion(target, r.tok, key), trusted: true } : noTok(t);
    });
    if (halted) return halted;
    results.push(f.trusted ? { kind: "plain", ...pageFault(s, "plain", "fill") }
      : s && s.__perch_ref_miss ? { ok: false, kind: "select", error: staleRef(s.ref) }
      : { kind: "select", ...pageFault(s, "select") });
    from = r.defer + 1;
  }
  // A page may undo a write a task after the pass that made it; one light page
  // call reads the landed fields again, and once more after the watch it
  // answers for text in a field no one sees. One that could not run (no bounded
  // page call, a dropped reply, a failure) leaves the record for the next
  // call's check; one that finds no record (a new document) leaves the pass's
  // answer.
  const settle = async (p) => {
    let x = rereadOf(p.rr);
    if (x && x.wait > 0) {
      recheck(x, true);
      x = await rereadLast(target, p.fr, x.wait);
    }
    if (!x || x.unbounded || x.dropped) lateKeep(p.fr);
    else recheck(x, true);
  };
  if (fr) await settle(fr);
  else if (from === A.length && watch) {
    // The combobox ended the batch, so no page pass has re-read the fields
    // before it. A navigated page has nothing to re-read; a re-read that failed
    // leaves the fields before the combobox unproven, and says so.
    let x, why = null;
    try { x = await runPage("fill", "fill_fields", { fields: A, from: A.length }, target, { reread: REREAD_JS() }); } catch (e) { why = (/^([a-z_]+):/.exec(codeOsaError(String(e && e.message))) || [0, "error"])[1]; }
    if (!why && (!x || typeof x !== "object" || x.__perch_error != null)) why = "page error";
    if (why) {
      for (let i = 0; i < A.length - 1; i++) if (results[i].ok === true && !results[i].skipped) results[i].unverified = true;
      warning = `the final re-read did not run (${why}); earlier fields are unverified`;
    } else if (x.gone) changedAfter(A.length - 1);
    else {
      recheck(x);
      form = x.form;
      if (x.fr) await settle(x);
    }
  }
  // A date part emptied between passes with no field to blame (Workday
  // re-renders a date row) gets one more write after the batch; one emptied
  // again keeps its error.
  const cleared = again && !warning ? results.map((x, i) => i).filter((i) => results[i].ok === false && results[i].kept === "" && !results[i].reverted && fields[i].text != null &&
    /^spinbutton /.test(results[i].el) && /was cleared after a later field changed; fill it again$/.test(results[i].error)) : [];
  if (cleared.length) {
    const r = await fillFields(cleared.map((i) => fields[i]), target, only, false).catch(() => null);
    if (r && Array.isArray(r.results)) cleared.forEach((i, k) => { if (r.results[k] && r.results[k].ok === true) results[i] = { ...r.results[k], refilled: true }; });
    if (r && r.form) form = r.form;
  }
  return { ok: results.every((x) => x.ok === true), results, ...counts(), ...(warning ? { warning } : {}), ...(form ? { form } : {}) };
}

// A custom combobox given a preference list: the open list is matched against
// every preference at once. Only a type-to-filter box that typed a preference
// and found nothing (a plain miss) moves on to the next one, with a fresh call.
async function selectPrefs(f, target) {
  const prefs = f.option;
  if (!Array.isArray(prefs)) return select({ ...f, text: prefs, target });
  let first = null;
  for (let i = 0; i < prefs.length; i++) {
    const r = await select({ ...f, target }, prefs.slice(i));
    if (!r || typeof r !== "object" || r.__perch_ref_miss) return r;
    const { filtered, pref = 0, ...out } = r;
    if (out.ok !== false) return i + pref ? { ...out, pref: i + pref } : out;
    if (!first) first = out;
    if (!filtered || out.error !== "no option of this control matched") return first === out ? { ...out, tried: prefs } : out;
  }
  return { ...first, tried: prefs };
}

async function readFieldsFile(p) {
  const at = "fill: fields_path:";
  if (typeof p !== "string" || !p) throw new Error(`${at} must be a file path`);
  let data;
  try {
    ({ data } = await readUserFile(p, "utf8", (abs, size) => {
      if (size > FIELDS_FILE_MAX) throw Object.assign(new Error(`${at} file too large (${Math.ceil(size / 1024)}KB, over ${FIELDS_FILE_MAX >> 10}KB)`), { cap: true });
    }));
  } catch (e) { throw e.cap ? e : new Error(`${at} ${e.message}`); }
  let fields;
  try { fields = JSON.parse(data); } catch (e) { throw new Error(`${at} bad JSON: ${e.message}`); }
  if (!Array.isArray(fields)) throw new Error(`${at} the top level must be an array of fields`);
  return fields;
}

// "plain" is a fill result's default kind, so it is left out of what the caller
// sees; rich and typeahead keep theirs.
// No kind means plain text. "text" is the kind of entry a fields batch tried
// (one sent `text`) when nothing landed, which the caller already knows.
function unplain(r) {
  const drop = (x) => { if (x && (x.kind === "plain" || x.kind === "text")) delete x.kind; return x; };
  if (r && Array.isArray(r.results)) r.results.forEach(drop);
  return drop(r);
}

async function fill(args = {}) {
  const { selector, label_pattern, ref, text, text_path, target, trusted = false, raise = false, fields_path, only_empty } = args;
  let { fields } = args;
  if (fields != null && fields_path != null) throw new Error("fill: pass `fields` OR `fields_path`, not both");
  if (only_empty && fields == null && fields_path == null) throw new Error("fill: only_empty takes `fields` or `fields_path`");
  if (fields != null || fields_path != null) {
    if (text != null || text_path != null || ref || selector || label_pattern) throw new Error("fill: pass `fields` OR a single field, not both");
    if (trusted || raise) throw new Error("fill: `fields` takes trusted per entry, and no raise");
    if (fields_path != null) fields = normPatterns({ fields: await readFieldsFile(fields_path) }).fields;
    const r = await fillFields(fields, target, !!only_empty);
    if (r && Array.isArray(r.results)) r.results = r.results.map(({ unseen, ...x }, i) => fields[i] && fields[i].text != null && !fields[i].trusted ? hintTrusted(x) : x);
    return r;
  }
  const { checked, option } = args;
  if (checked != null || option != null) {
    if (text != null || text_path != null) throw new Error("fill: checked/option takes no `text` or `text_path`");
    if (trusted || raise) throw new Error("fill: checked/option does not take trusted/raise");
    if (checked != null && option != null) throw new Error("fill: pass one of `checked` or `option`");
    if (checked != null && typeof checked !== "boolean") throw new Error("fill: `checked` must be a boolean");
    if (!ref && !selector && !label_pattern) throw new Error("fill requires `ref`, `selector`, or `label_pattern`");
    const r = await fillFields([{ ref, selector, label_pattern, checked, option }], target);
    return r && Array.isArray(r.results) ? r.results[0] : r;
  }
  if (text == null && !text_path) throw new Error("fill requires `text` or `text_path` (checked/option: use fields)");
  if (text != null && text_path) throw new Error("fill: pass `text` OR `text_path`, not both");
  if (!ref && !selector && !label_pattern) throw new Error("fill requires `ref`, `selector`, or `label_pattern`");
  if (label_pattern) validateLabelPattern("fill", label_pattern);
  const clear = text === "";
  if (clear && (trusted || raise)) throw new Error("fill: clearing (text:\"\") does not take trusted/raise");
  let body = text;
  if (text_path) ({ data: body } = await readUserFile(text_path, "utf8"));
  if (!clear && (!body || !String(body).trim())) throw new Error("fill: empty body");
  const key = taArgs({ ref, selector, label_pattern, text: body }, trusted);
  const r = trusted
    ? await trustedFill({ ...key, raise, target })
    : await settle(() => runPage("fill", "fill", { ...key, fr: true }, target));
  if (!trusted && r && r.fr) return hintTrusted(r.unseen ? await richSeen(r, target, body) : keepLate(r));
  if (!r || !r.pending) return trusted ? noTok(r) : hintTrusted(r);
  const out = { ...await (r.trusted ? pickSuggestion(target, r.tok, key) : pickTypeahead(key, target, r.tok).then(hintTrusted)), ...(r.trusted ? { trusted: true } : {}), ...(r.hit !== undefined ? { hit: r.hit } : {}), ...(r.delivery ? { delivery: r.delivery } : {}) };
  return r.ambiguous ? { ...out, ambiguous: r.ambiguous } : out;
}

// A plain or rich fill, or a native pick, that landed: its record stays on the
// page for the next call on the target to check (lateKeep), and it answers now.
function keepLate(r) {
  const { fr, ...out } = r;
  lateKeep(fr);
  return out;
}
// A rich editor that ran the editing commands but still shows what it held
// renders from its model a task later: its record is read once more now. Where
// no bounded read exists, or it dropped, the next call checks the record.
async function richSeen(r, target, text) {
  const { fr, unseen, ...out } = r;
  const x = await rereadLast(target, fr, 0);
  if (x && x.lost) return { ...out, ok: false, error: `${out.el}: the page changed before the text could be read back` };
  if (!x || x.unbounded || x.dropped) {
    lateKeep(fr);
    return { ...out, ok: false, error: `${out.el} took the text but had not shown it yet; read it back with get_text before sending` };
  }
  const miss = x.recheck && x.recheck[0];
  if (!miss) return { ...out, len: text.length };
  const { len, ...rest } = out;
  return { ...rest, ...miss };
}
const addNote = (o, n) => ({ ...o, note: o.note ? `${o.note}; ${n}` : n });
// fill_reread's answer, {dropped} when its reply never came (the page may be
// leaving), {unbounded} where none could be sent, or null when it failed.
const rereadOf = (x) => x && typeof x === "object" && x.__perch_error == null ? x : null;
// The re-read script, its token left for the runtime to fill in (FR_TOK).
let rereadJs = null;
const REREAD_JS = () => rereadJs || (rereadJs = buildEvalWrapper(pageScript("fill_reread", { tok: "@perch_fr_tok@" })));
// A watched record's last read (fill_reread with A.last), after Node waited out
// the watch the first re-read answered: the batch's own answer, not a late one.
const WATCH_MAX_MS = 2000;
async function rereadLast(target, tok, wait) {
  await new Promise((r) => setTimeout(r, Math.min(wait, WATCH_MAX_MS)));
  const js = buildEvalWrapper(pageScript("fill_reread", { tok, last: true }));
  try { return rereadOf(parsePage(await rt("reread", { target, js }, { raw: true }))); } catch { return null; }
}

// A perch page script that threw, by error name only: its message and stack
// are page internals the agent can't act on. eval_js's own errors never come here.
// PerchStaleRef is viewOf's; a page can forge the name, which only earns it a
// re-snapshot hint. A result carrying perch's `delivery` or `point` means the
// input went out before the fault, so the agent checks rather than retries.
const SENT_NOUN = { click: "click", press: "keys", fill: "text" };
function scriptFault(tool, r, args) {
  if (!r || typeof r !== "object" || r.__perch_error == null) return r;
  const n = r.__perch_error_name;
  const name = typeof n === "string" && /^[A-Za-z_$][\w$]{0,39}$/.test(n) ? n : "Error";
  if (name === "PerchStaleRef") {
    return args && args.ref != null ? { __perch_ref_miss: true, ref: String(args.ref) }
      : { ok: false, error: `${tool}: a ref's frame document is gone; call accessibility_snapshot again` };
  }
  const why = `${tool}: the page script failed on this page (${name}); `;
  if (r.delivery == null && r.point == null) return { ok: false, error: why + "nothing verified" };
  const p = r.point;
  return {
    ok: false,
    ...(p && Number.isFinite(p.x) && Number.isFinite(p.y) ? { point: { x: p.x, y: p.y } } : {}),
    ...(r.delivery === "hid" || r.delivery === "skylight" ? { delivery: r.delivery } : {}),
    ...(typeof r.el === "string" ? { el: r.el } : {}),
    error: why + `the ${SENT_NOUN[tool] || "input"} was sent, outcome unverified`,
  };
}

// A picker phase that threw: a page change only when the phase saw its
// document go, else the neutral script fault.
function pageFault(r, kind, tool = kind === "typeahead" ? "fill" : kind) {
  if (!r || typeof r !== "object" || r.__perch_error == null) return r;
  if (r.gone) return { ok: false, kind, error: "the page changed while picking; not verified" };
  return { ok: false, kind, error: scriptFault(tool, r).error };
}

// The page has typed into a typeahead; its suggestions arrive asynchronously,
// so they are polled JXA-side through select's phases rather than page timers.
// tok: the owner token fill's typing stored; key: taArgs, the args it stored
// under, which every phase passes alike.
const pickSuggestion = async (target, tok, key) => pageFault(await rt("select", {
  target, tool: "fill", wait: 3000, tok,
  pick: pageFn("fill_ta_pick", key), miss: pageFn("fill_ta_miss", key), missFinal: pageFn("fill_ta_miss", { ...key, final: true }), settle: 300,
  read: pageFn("fill_ta_read", key), readFinal: pageFn("fill_ta_read", { ...key, final: true }),
  short: 1000, step: 750, probe: pageFn("fill_ta_pick", { ...key, probe: true }),
}, { lane: "slow" }), "typeahead");
export const TA_TAKEN = "another perch call on this tab took over this fill's suggestions; not verified";
const taTaken = (extra) => ({ ok: false, kind: "typeahead", ...extra, error: TA_TAKEN });
// The args a fill's typeahead state is keyed by, as the page's taKey reads them.
const taArgs = ({ ref, selector, label_pattern, text }, trusted) => ({ ref, selector, label_pattern, text, ...(trusted ? { trusted: true } : {}) });
// A pending answer from a later step of the same fill: another call's state or
// token means another call took over.
const taMine = (r, tok) => !!r && r.pending && !r.lost && r.tok === tok;
const noTok = (r) => { if (r && typeof r === "object" && "tok" in r) { const { tok, ...o } = r; return o; } return r; };

// A shorter lookup query for text a lookup found nothing for: its first comma
// part, accents folded, cut to two words when long. null when it would type
// the same text again (case aside) or too little to look up.
export function taQuery(text) {
  const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
  let q = norm(String(text || "").split(",")[0]).normalize("NFD").replace(/\p{M}+/gu, "");
  const words = q.split(" ");
  if (q.length > 20 || words.length > 3) q = words.slice(0, 2).join(" ");
  return q.length < 2 || q === norm(text) ? null : q;
}

// Only an empty or unopened list retries: suggestions that answered the full
// text without a hit, or a tie, are the site's answer.
async function pickTypeahead(key, target, tok) {
  const r = await pickSuggestion(target, tok, key);
  const query = r && r.ok === false && !r.candidates && !r.ambiguous && /^no suggestion matched/.test(r.error) ? taQuery(key.text) : null;
  if (!query) return r;
  const t = await runPage("fill", "fill_ta_retype", { ...key, query }, target);
  const next = taMine(t, tok) ? await pickSuggestion(target, tok, key) : t && (t.lost || t.pending) ? taTaken() : pageFault(t, "typeahead");
  return { ...next, query };
}

// Misses a page makes by ignoring synthetic input: no suggestion list ever
// appeared, or the field put its value back. Trusted typing may land either.
const TRUSTED_HINT = "; retry with fill {trusted:true}";
function hintTrusted(r) {
  if (!r || r.ok !== false || r.trusted || r.hidden || r.kind === "rich" || typeof r.error !== "string") return r;
  const noList = r.kind === "typeahead" && !r.candidates && !r.ambiguous && /^no suggestion matched/.test(r.error);
  return noList || r.error.endsWith("the page reverted the write") ? { ...r, error: r.error + TRUSTED_HINT } : r;
}

// prefs: fill's ordered option list, which the tool itself never takes.
async function select(args = {}, prefs = null) {
  const { ref = null, selector = null, label_pattern = null, trusted = false, target } = args;
  const text = prefs || args.text;
  if (text == null) throw new Error("select requires `text` (the option to choose)");
  if (!ref && !selector && !label_pattern) throw new Error("select requires `ref`, `selector`, or `label_pattern`");
  if (label_pattern) validateLabelPattern("select", label_pattern);
  const A = { ref, selector, label_pattern, text: prefs || String(text), ...(trusted ? { trusted: true } : {}) };
  const step = (name, extra = {}) => pageFn(name, { ...A, ...extra });
  // A native pick that landed comes back with fr: read it again a task later, as
  // fill does. fill's own combobox passes (prefs) never reach a native select.
  const r = pageFault(await rt("select", {
    target,
    start: step("select_start", prefs ? {} : { fr: true }), pick: step("select_pick"), miss: step("select_miss"),
    read: step("select_read"), readFinal: step("select_read", { final: true }),
    ...(trusted ? { trusted: {
      open: step("select_open"), type: step("select_type"), keep: step("select_read", { keep: true }), check: pageFn("trusted_check", {}),
      control: pageFn("trusted_probe", { select: "control" }), option: pageFn("trusted_probe", { select: "option" }),
    } } : {}),
  }, { lane: "slow" }), "select");
  return r && r.fr ? keepLate(r) : r;
}

// Shared guidance lives here once instead of in every tool description.
export const INSTRUCTIONS = `perch drives macOS browsers and rooms (list_tabs {app:"room"}) with one API.
Targeting: pass \`target: {tabId}\` with a tabId from list_tabs or new_tab. With no target, tools use the active tab of the topmost browser window.
Elements: prefer \`ref\` (from accessibility_snapshot) over CSS \`selector\` over \`label_pattern\` (case-insensitive regex over label/aria-label/placeholder/name). Refs die on the next snapshot or navigation.
{ok:false, error} is a normal outcome (no match, value didn't land): read it, don't retry blindly.
Verify with the call's own result (ok, readback, form.left), not a screenshot; after fill {fields}, resend only the ok:false ones.
Where: the user's logins, localhost, a set size or unseen painting: new_tab {url, loft:"1280x800"} (perch makes it; a raise is given back); a login of its own, a phone or a locked Mac: a room. For the user: no loft. Blocked: take the next path. None left: tell the user and propose a session to find one.
Errors start with a code: tab_not_visible (needs the tab its window shows: retry later, a room, new_tab {loft:true}, or activate_tab), stale_tab (re-run list_tabs), window_offscreen, no_browser, timeout, tab_not_scriptable (a browser-internal page; navigate first, with raise:true unless its window is in front), dialog_open (a JS dialog or leave-page prompt: press {dialog}), tab_held (another agent's tab), bad_url (only http(s), file or about:blank), bad_args (fix the call), needs_focus (focus needs the user's grant; nothing ran).`;

// windowId and tabIndex still target (list_tabs rows without a tabId carry them) but stay unlisted.
const TARGET = { type: "object", properties: { tabId: { type: "string" }, app: { type: "string" } } };
const REF = { type: "string" };
const SEL = { type: "string" };
const LABEL = { type: "string" };
const tool = (name, description, properties = {}, required) =>
  ({ name, description, inputSchema: { type: "object", properties, ...(required ? { required } : {}) } });

const TOOLS = [
  tool("list_tabs", "Open tabs as {tabs:[{app,tabId,url,title,active?}], total}. `active`: its window's shown tab; `total` counts matches before `limit`. Filter, don't dump.", {
    app: { type: "string" },
    urlContains: { type: "string" },
    titleContains: { type: "string" },
    limit: { type: "number", description: "Default 20." },
  }),
  tool("new_tab", "Open an unselected tab in a running browser (default: in use); needs_focus without a grant: {app,tabId}.", {
    url: { type: "string", description: "http(s)/file; default about:blank." },
    app: { type: "string" },
    loft: { description: "Own window on an unseen loft: true, a loft id, or WxH" },
    from: { type: "string" },
    label: { type: "string", description: "Room: yours alone as room:<name>:<label>" },
  }),
  tool("activate_tab", "Front the target tab and its window; needs_focus without a grant.", { target: TARGET }),
  tool("close_tab", "Close this handle's tab; never a window's last, never moves focus.", { tabId: { type: "string" } }, ["tabId"]),
  tool("navigate", "Load a URL in the target tab and wait for the load. When the page can't start the load (not http(s), no page JS), it needs `raise:true` (needs_focus without a grant).", { url: { type: "string" }, raise: { type: "boolean" }, target: TARGET }, ["url"]),
  tool("eval_js", "Run JS in the tab as a function body or expression; `return` a value. `script_path` runs first.", {
    script: { type: "string" },
    script_path: { type: "string", description: "Local .js file." },
    awaitPromise: { type: "boolean", description: "Await async code." },
    timeout: { type: "number", description: "ms to await, 1000-300000, default 30000." },
    ref: { type: "string", description: "Binds `el` to this ref." },
    world: { type: "string", enum: ["main"], description: "The page's own JS world (its globals); no ref." },
    target: TARGET,
  }),
  tool("wait", "Wait for `selector` (and `readyState`), a truthy `expression` (returned as `value`), or `quiet`.", {
    selector: SEL,
    readyState: { type: "string", enum: ["loading", "interactive", "complete"], description: "Default complete." },
    expression: { type: "string" },
    quiet: { type: "number", description: "ms with no DOM change or fetch/XHR finishing: {ok,waited,quietFor}." },
    job: { type: "string", description: "eval_js's pending job." },
    user: { type: "string", description: "What the user must do (sign in, 2FA); notifies them, waits till done." },
    timeout: { type: "number", description: "ms, default 10000." },
    target: TARGET,
  }),
  tool("screenshot", "Capture the target window unraised; only its shown tab renders. Image plus {window:{x,y,w,h}, image:{w,h}}; screenX = window.x + imageX * window.w / image.w. ref/selector (needs Accessibility): scroll it into view, crop to it (meta.clip).", {
    ref: REF,
    selector: SEL,
    raise: { type: "boolean" },
    maxWidth: { type: "number", description: "Longest side, default 1568; 0: full" },
    format: { type: "string", enum: ["png", "jpeg"] },
    target: TARGET,
  }),
  tool("get_text", "innerText (`html`: outerHTML) of an element, default body, paged by `offset`/`maxChars`.", {
    selector: SEL,
    ref: REF,
    html: { type: "boolean" },
    maxChars: { type: "number", description: "Default 20000." },
    offset: { type: "number" },
    target: TARGET,
  }),
  tool("accessibility_snapshot", "A `# {url,title?,ready?,count,focus,dialogs,form}` header, then per visible control: `ref role \"name\" key=json… flags`. `omitted`: rows cut; narrow by role/query, not missing.", {
    max: { type: "number", description: "Default 500, fields first; 0 = header only." },
    role: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }], description: "Only these roles (button…)." },
    query: { type: "string", description: "Lines matching this regex." },
    frames: { type: "boolean", description: "Cross-origin iframe controls as `fN` rows (click {trusted:true})." },
    diff: { type: "boolean", description: "Changes since your last snapshot only (`unchanged`, `gone` refs)." },
    target: TARGET,
  }),
  tool("console_capture", "`start` records console.*, uncaught errors, rejections, `read` drains \"level: text\" lines, `stop` restores; navigation clears it.", {
    mode: { type: "string", enum: ["start", "read", "stop"], description: "Default read." },
    target: TARGET,
  }),
  tool("notify", "macOS notification (shown as Script Editor).", {
    message: { type: "string" },
    tabId: { type: "string", description: "Hand them this tab" },
    title: { type: "string" },
    subtitle: { type: "string" },
    sound: { type: "string", description: "Default Glass." },
  }, ["message"]),
  tool("file_upload", "Set a local file on an <input type=file>; its bytes never enter context. Several matches: picks by accept, then a resume/CV name (ambiguous:true, el). A drop zone, or its hidden input nothing reads, gets a drop (dropped:true). detached/cleared: the site took the file. `raise:true`: the native chooser, foreground (chooser:true), or with no control the open one.", {
    path: { type: "string" },
    ref: REF,
    selector: SEL,
    label_pattern: { type: "string", description: "Regex over a file input's label or a drop zone's text." },
    raise: { type: "boolean" },
    target: TARGET,
  }, ["path"]),
  tool("click", "Click by ref/selector/label_pattern (el.click(); ties refuse); `hover`: hover events instead. `trusted`: real click without focus (needs Accessibility), `raise:true` in the foreground; check `hit`. Screen `x`/`y`: trusted only.", {
    ref: REF,
    selector: SEL,
    label_pattern: LABEL,
    x: { type: "number" },
    y: { type: "number" },
    trusted: { type: "boolean" },
    raise: { type: "boolean" },
    readback: { type: "string", description: "CSS; its text once changed (2s cap; ~0.7s quiet, 1.2s hidden tab): {readback,changed,url?} +form/page." },
    hover: { type: "boolean" },
    download: { type: "boolean" },
    target: TARGET,
  }),
  tool("press", "Key or chord (Enter, Escape, Tab, ArrowDown, cmd+k) to ref/selector or the focused element; emulates Enter/Space/Tab defaults. `trusted`: real key events in the shown tab; check `hit`. `dialog`, with target.tabId: Enter/Escape answers its JS or leave-page dialog; a string fills it.", {
    key: { type: "string" },
    ref: REF,
    selector: SEL,
    trusted: { type: "boolean" },
    dialog: { type: ["boolean", "string"] },
    target: TARGET,
  }, ["key"]),
  tool("fill", "Fill inputs, textareas, rich editors, typeaheads (picks a suggestion); verifies: {ok,kind,el,len}; empty `text` clears. `trusted`: trusted input, no key focus; `raise:true`: foreground keys.", {
    fields: { type: "array", description: "[{ref|selector|label_pattern, text|checked|option, trusted?}]; option may be a list, in order" },
    fields_path: { type: "string", description: "JSON file of fields." },
    only_empty: { type: "boolean", description: "skip absent/set fields" },
    text: { type: "string" },
    text_path: { type: "string", description: "Local file." },
    ref: REF,
    selector: SEL,
    label_pattern: LABEL,
    trusted: { type: "boolean" },
    raise: { type: "boolean" },
    target: TARGET,
  }),
  tool("select", "Pick an option of a native <select> or custom combobox (react-select, Downshift, cmdk) from its own list only; reads back what's shown. Exact text or value, then whole word, then word prefix. A miss returns the control's options as `candidates`; `text:\"\"` just lists them. `trusted`: a control that won't open gets a real click (shown tab) or trusted typing in its own box (other tabs); check `trusted`.", {
    text: { type: "string" },
    ref: REF,
    selector: SEL,
    label_pattern: LABEL,
    trusted: { type: "boolean" },
    target: TARGET,
  }, ["text"]),
];
// Only tools that can never act: wait runs a caller `expression`, screenshot can scroll or raise.
for (const t of TOOLS) if (["list_tabs", "get_text", "accessibility_snapshot"].includes(t.name)) t.annotations = { readOnlyHint: true };

function awaitTimeout({ timeout, awaitPromise }) {
  if (timeout == null) return JXA_DEFAULT_TIMEOUT;
  if (!awaitPromise) throw new Error("bad_args: eval_js `timeout` bounds awaitPromise; pass awaitPromise:true or drop it");
  // Under a second is most likely seconds given by mistake: it would time out at
  // once, and a re-run repeats the code's side effects.
  if (typeof timeout !== "number" || !(timeout >= AWAIT_MIN_MS)) throw new Error(`bad_args: eval_js timeout is in milliseconds (${AWAIT_MIN_MS} to ${AWAIT_MAX_MS}); got ${typeof timeout === "number" ? String(timeout) : JSON.stringify(timeout)}`);
  if (timeout > AWAIT_MAX_MS) throw new Error(`bad_args: eval_js awaits at most ${AWAIT_MAX_MS}ms (5 min); got ${timeout}. Start a longer job without awaiting it, then check on it with wait {expression}`);
  return timeout;
}

export const HANDLERS = {
  list_tabs:     (a) => listTabs(a),
  new_tab:       (a) => newTab(a.url, a.app, a.from, a.label, a.loft),
  activate_tab:  (a) => activateTab(a.target),
  close_tab:     (a) => closeTab(a),
  navigate:      (a) => navigate(a.url, a.target, a.raise),
  eval_js:       async (a) => {
    if (a.world === "main" && a.ref != null && a.ref !== "") throw new Error("eval_js: ref binds an element in perch's own world, so it can't go with world:\"main\"; find the element in the script instead");
    const timeout = awaitTimeout(a);
    return evalJs(await composeEvalScript(a.ref == null || a.ref === "" ? a : { ...a, ...pageRef(a.ref, callNotes.getStore()?.refs) }), a.target, { awaitPromise: a.awaitPromise, world: a.world, timeout, shape: true });
  },
  wait:          (a) => wait(a),
  screenshot:    (a) => screenshot(a),
  get_text:      (a) => getText(a),
  accessibility_snapshot: (a) => accessibilitySnapshot(a),
  console_capture:        (a) => consoleCapture(a),
  notify:        (a) => notify(a),
  file_upload:   (a) => fileUpload(a),
  click:         (a) => click(a),
  press:         (a) => press(a),
  fill:          (a) => fill(a).then(unplain),
  select:        (a) => select(a),
};

// liveDoc and frameOf from the page library, for eval_js's ref check: a ref's
// document is the page's, or a same-origin frame's that its frame still shows.
const EVAL_LIVE_DOC = "function __perch_frame(d, root, depth) { for (const x of root.getElementsByTagName('iframe')) { let c = null; try { c = x.contentDocument; } catch (e) {} if (!c) continue; if (c === d) return x; const f = depth < 3 && __perch_frame(d, c, depth + 1); if (f) return f; } return null; }\n" +
  "function __perch_live(d, depth) { if (d === document) return true; const v = d && d.defaultView; if (!v || depth > 3) return false; let f = null; try { f = v.frameElement; } catch (e) {} if (f == null) f = __perch_frame(d, document, 1); if (!f || !f.isConnected) return false; try { if (f.contentDocument !== d) return false; } catch (e) { return false; } return __perch_live(f.ownerDocument, depth + 1); }\n";

// File first, then `script`, in one function body: one call can inject a library and read it back.
// With a ref, the body runs as a function of `el`, resolved in the same page
// call; the ref's and its map id's JSON literals are the only parts that vary
// between calls.
// A script that parses as one expression returns its value. Only the parse is
// checked (new Function compiles, never runs, the caller's code).
const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
function asExpression(body, async) {
  const t = body.replace(/[\s;]+$/, "");
  if (!t) return body;
  const e = "return (\n" + t + "\n);";
  try { (async ? AsyncFn : Function)(e); return e; } catch { return body; }
}
export async function composeEvalScript({ script, script_path, ref, rid, awaitPromise } = {}) {
  let file = "";
  if (script_path) ({ data: file } = await readUserFile(script_path, "utf8"));
  if (!file && !script) throw new Error("eval_js requires `script` or `script_path`");
  if (script != null && typeof script !== "string") throw new Error(`bad_args: eval_js \`script\` is a string; got ${JSON.stringify(script)}`);
  let body = file && script ? file + "\n;\n" + script : file || script;
  if (!file) body = asExpression(body, awaitPromise);
  if (ref == null || ref === "") return body;
  if (!rid) throw new RefMiss(ref);
  const k = JSON.stringify(String(ref));
  return `var __perch_el = window.__perch_refsId === ${JSON.stringify(String(rid))} ? (window.__perch_refs || {})[${k}] : null;\n` + EVAL_LIVE_DOC +
    `if (!__perch_el || !__perch_el.isConnected || !__perch_live(__perch_el.ownerDocument, 1)) return { __perch_ref_miss: true, ref: ${k} };\n` +
    `return (${awaitPromise ? "async " : ""}function (el) {\n${body}\n}).call(this, __perch_el);`;
}

// V8 opens a stack with "Name: message", already sent beside it, so the head keeps
// only what follows (the page joins stack lines with " | ").
function trimStackHead(e) {
  const h = e.__perch_error_stack_head;
  if (typeof h !== "string") return e;
  const lead = String(e.__perch_error ? `${e.__perch_error_name}: ${e.__perch_error}` : e.__perch_error_name).replace(/\n/g, " | ");
  if (h === lead) return { ...e, __perch_error_stack_head: null };
  return h.startsWith(lead + " | ") ? { ...e, __perch_error_stack_head: h.slice(lead.length + 3).trim() } : e;
}

// A stale ref's error, then, when this server's snapshot of the tab showed the
// ref, a label_pattern that finds it again by the name it had (refNamed).
function staleRef(ref) { return `ref ${ref} is stale or unknown; call accessibility_snapshot again`; }
function staleHint(was) {
  const m = typeof was === "string" && /^(\S+) (".*")$/.exec(was);
  let name = "";
  try { name = m ? String(JSON.parse(m[2])) : ""; } catch { name = ""; }
  const cut = /\u2026$/.test(name), core = name.replace(/\u2026$/, "").trim();
  if (!core) return "";
  const pat = "^" + core.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + (cut ? "" : "$");
  return `, or retry by its name with label_pattern:${JSON.stringify(pat)} (it was ${m[1]} ${m[2]})`;
}

// The role and name each snapshot row showed, by tab and ref, kept in Node from
// the text the agent was given: a stale ref's error names it with no page call.
const refNames = new Map(), REF_NAMES_MAX = 4000;
const SNAP_ROW = /^(\S+) (\S+) ("(?:[^"\\]|\\.)*")(.*)$/gm;
function refNamed(name, args, result) {
  const tab = (args && args.target && args.target.tabId) || "";
  if (name === "accessibility_snapshot" && typeof result === "string") {
    for (const m of result.matchAll(SNAP_ROW)) {
      // label_pattern never reaches into a frame, so a frame's row gets no hint.
      if (/ frame=/.test(m[4])) continue;
      const k = tab + "|" + m[1];
      refNames.delete(k);
      refNames.set(k, m[2] + " " + m[3]);
    }
    for (const k of refNames.keys()) { if (refNames.size <= REF_NAMES_MAX) break; refNames.delete(k); }
    return result;
  }
  if (!result || typeof result !== "object") return result;
  if (result.__perch_ref_miss) { const was = refNames.get(tab + "|" + result.ref); return was ? { ...result, was } : result; }
  if (!Array.isArray(result.results)) return result;
  const STALE = /^ref (\S+) is stale or unknown; call accessibility_snapshot again$/;
  return { ...result, results: result.results.map((x) => {
    const m = x && typeof x.error === "string" && STALE.exec(x.error), was = m && refNames.get(tab + "|" + m[1]);
    return was ? { ...x, error: x.error + staleHint(was) } : x;
  }) };
}

export function formatResult(result) {
  if (result && result.__image) {
    const content = [{ type: "image", data: result.data, mimeType: result.mimeType }];
    if (result.meta) content.push({ type: "text", text: JSON.stringify(result.meta) });
    return { content };
  }
  if (result && typeof result === "object" && result.__perch_ref_miss) {
    return { content: [{ type: "text", text: `error: ${staleRef(result.ref)} (refs die on re-snapshot and navigation)${staleHint(result.was)}` }], isError: true };
  }
  if (result && typeof result === "object" && result.__perch_error !== undefined) {
    return { content: [{ type: "text", text: JSON.stringify(trimStackHead(result)) }], isError: true };
  }
  return { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }] };
}

function issuedHandles(name, result) {
  if (!result || typeof result !== "object") return [];
  if (name === "list_tabs") return (result.tabs || []).map((t) => t.tabId);
  if (name === "click") return result.opened && result.opened.tabId ? [result.opened.tabId] : [];
  return name === "new_tab" || name === "navigate" ? [result.tabId] : [];
}

// A Safari tab found off its handle's index answers under its new handle, so the
// next call is a one-event hit again. eval_js's value is the page's own, so the
// note goes beside it.
// `moved: true` beside the refreshed tabId says it all; no warning repeats it.
function withMoved(name, result, tabId) {
  const plain = result && typeof result === "object" && !Array.isArray(result) && !result.__image && !result.__perch_ref_miss && result.__perch_error === undefined;
  if (plain && name !== "eval_js") {
    // A result's own tabId (navigate's, after the URL changed) is already the current one.
    return formatResult({ ...result, tabId: result.tabId ?? tabId, moved: true });
  }
  const out = formatResult(result);
  out.content.push({ type: "text", text: JSON.stringify({ tabId, moved: true }) });
  return out;
}

// Multi-step tools keep state on window globals between page calls (a typeahead
// pick, fill {fields}' record, select, click readback, upload, the armed target
// of click {trusted} and select {trusted}, press {trusted}'s key watch, wait
// {quiet}'s activity watch, screenshot {ref|selector}'s saved scroll positions), so two such calls on one tab run one at a time. Keyed by the target as given: untargeted calls
// share "default", and a targeted and an untargeted call on the same tab are
// not serialized (resolving the default tab first would cost Apple Events).
export const tabLocks = new Map();
export function withTabLock(key, fn) {
  const prev = tabLocks.get(key) || Promise.resolve();
  const run = prev.then(fn);
  const tail = run.catch(() => {});
  tabLocks.set(key, tail);
  tail.then(() => { if (tabLocks.get(key) === tail) tabLocks.delete(key); });
  return run;
}
const LOCKED_TOOLS = new Set(["fill", "select", "file_upload"]);
const ROOM_LEASE_TOOLS = new Set(["navigate", "activate_tab", "close_tab", "eval_js", "wait", "console_capture", "click", "press", "fill", "select", "file_upload", "accessibility_snapshot", "screenshot", "get_text"]);
const tabLockKey = (name, args) =>
  LOCKED_TOOLS.has(name) || (name === "click" && (args.readback || args.trusted)) ||
  (name === "press" && args.trusted) || (name === "wait" && args.quiet != null) ||
  (name === "screenshot" && (args.ref || args.selector))
    ? tabKey(args.target)
    : null;

// A locked screen and a sleeping display hide every window from the window
// server, so screenshots and trusted input fail for a reason the caller can't see.
// The cause is read only after such a failure, by the runtime (IOKit and
// CoreGraphics, no process spawned).
const SCREEN_ERR = /window_offscreen|tab_not_visible|never became visible|gave no image|shows no page area/;
async function screenWhy() {
  const s = await rt("screenState", {}).catch(() => null);
  if (!s) return null;
  return s.locked && s.asleep ? "the screen is locked and the display is asleep" : s.locked ? "the screen is locked" : s.asleep ? "the display is asleep" : null;
}
async function withScreenWhy(out) {
  const first = out && out.content && out.content[0];
  if (!first || first.type !== "text" || typeof first.text !== "string" || !SCREEN_ERR.test(first.text)) return out;
  const failed = out.isError === true && first.text.startsWith("error: ");
  const json = !failed && /^\{"ok":false,"error":"[^"]*"/.test(first.text);
  if (!failed && !json) return out;
  const why = await screenWhy();
  if (!why) return out;
  // The why belongs to the error, ahead of the hints that say where else to go.
  const at = [first.text.indexOf("; " + LOFT_HINT), first.text.indexOf("; retry later, ")].filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? -1;
  first.text = failed ? (at < 0 ? first.text + "; " + why : first.text.slice(0, at) + "; " + why + first.text.slice(at)) : first.text.replace(/^(\{"ok":false,"error":"[^"]*)"/, "$1; " + why + '"');
  return out;
}

// macOS locks the screen once the display sleeps, and a locked screen refuses
// trusted input. So every call keeps the display (and with it the system) awake
// for awake.ms after it, through one `caffeinate -d -i -w <pid>` child: -w ends it
// with this process, a crash included, and the idle timer ends it otherwise.
// A room call holds the system only (`caffeinate -i`): the room's Chromium is in
// a VM that pauses if the Mac sleeps, but it needs no display, so the screen can
// sleep and lock. Off with PERCH_AWAKE=0; PERCH_AWAKE_MS sets the time. Only the
// entry point turns it on.
export const awake = { on: false, ms: 600000, spawn, proc: null, timer: null, sys: null, sysTimer: null };
const AWAKE_SLOTS = { display: ["proc", "timer", ["-d", "-i"]], system: ["sys", "sysTimer", ["-i"]] };
function holdAwake(kind = "display") {
  if (!awake.on) return;
  const [slot, timer, flags] = AWAKE_SLOTS[kind];
  if (!awake[slot]) {
    let p = null;
    try { p = awake.spawn("caffeinate", [...flags, "-w", String(process.pid)], { stdio: "ignore" }); } catch {}
    if (p) {
      const gone = () => { if (awake[slot] === p) awake[slot] = null; };
      p.on("exit", gone);
      p.on("error", gone);
      if (p.unref) p.unref();
      awake[slot] = p;
    }
  }
  clearTimeout(awake[timer]);
  awake[timer] = setTimeout(() => release(slot, timer), awake.ms);
  if (awake[timer].unref) awake[timer].unref();
}
function release(slot, timer) {
  clearTimeout(awake[timer]);
  awake[timer] = null;
  const p = awake[slot];
  awake[slot] = null;
  if (p) { try { p.kill(); } catch {} }
}
export function releaseAwake() {
  release("proc", "timer");
  release("sys", "sysTimer");
}

const roomArgs = (args) => !!args && (isRoomTab(args.target && args.target.tabId) || isRoomTab(args.tabId) || ROOM_APP.test(String(args.app)));
// ---- focus grant ----
// perch moves the user's focus (raise:true, activate_tab, a new_tab that would raise
// its window) only once the user allowed it (GOALS.md goal 1): the first such call
// asks them through the client, and a yes lasts as long as this server, which is the
// client's session. Room tabs move no Mac focus.
export const focus = { granted: false, askMs: 60000 };

// Whether a call would move the user's focus: raise:true, activate_tab, or a
// new_tab outside Safari. Live (Canary), a tab made through AppleScript brings a
// Chromium browser to the front even into a window behind other apps; an untargeted
// new_tab may land in one. Safari's is unverified. Rooms run in a VM, so nothing
// there moves the Mac's focus.
function movesFocus(name, args) {
  if (roomArgs(args)) return false;
  // A down loft is refused before anything is sent, so there is nothing to ask for.
  // So is a bad loft id.
  // A loft tab never asks either: a raise making its window is given back at once
  // (loftWindow), which the user chose over no window (GOALS.md goal 1).
  if (name === "new_tab" && args.loft != null && args.loft !== false) return false;
  if (name === "activate_tab" || args.raise === true) return true;
  return name === "new_tab" && !/^safari$/i.test(String(args.app || ""));
}
const needsFocus = (name, args = {}) => new Error(`needs_focus: ${name} would bring the browser to the front, and the user has not allowed perch to take focus; nothing was sent. ${name === "new_tab" ? "A tab the user must see needs that grant. One only the agent reads: navigate an existing tab (it loads in the background), or open it in a room (new_tab {app:\"room:<name>\"})" : "Try the call without raise (most run in the background), or move the flow into a room (new_tab {from: tabId, app:\"room:<name>\"})"}${args.loft === true ? "" : `, ${LOFT_HINT}`}, or, in a client that can ask the user (MCP elicitation), they allow it when perch asks`);

// The loft size perch makes when a caller asks for loft:true with no loft up.
const ROUTE_LOFT = "1280x800";

// A client keeps one server for its whole session, so after a pull it runs old
// code. server.js's mtime and size at start are its identity; a stat (a few µs)
// at most every `every` ms tells a change, which the next result carries once.
const SELF = fileURLToPath(import.meta.url);
export function selfIdent() {
  try { const s = statSync(SELF); return s.mtimeMs + ":" + s.size; } catch { return null; }
}
export const selfCheck = { id: selfIdent(), at: Date.now(), every: 5000, told: false, ident: selfIdent, now: Date.now };
const OUTDATED = JSON.stringify({ outdated: "server.js changed since this server started; restart the perch MCP server" });
function withOutdated(out) {
  const c = selfCheck;
  if (c.told || c.now() - c.at < c.every) return out;
  c.at = c.now();
  const id = c.ident();
  if (id == null || id === c.id) return out;
  c.told = true;
  out.content.push({ type: "text", text: OUTDATED });
  return out;
}

// opts.signal: the request's AbortSignal, which the MCP SDK fires on the client's cancel.
export async function handleCall(name, args = {}, opts = {}) {
  const kind = roomArgs(args) ? "system" : "display";
  holdAwake(kind);
  const tab = args?.target?.tabId ?? args?.tabId;
  loftIdleArm(1, tab);
  try {
    const out = await handleCallCore(name, args, opts.signal);
    return withOutdated(await withGrantee(kind === "system" ? out : await withScreenWhy(loftIdleGone(out, args))));
  }
  finally { holdAwake(kind); loftIdleArm(-1, tab); }
}
function loftIdleGone(out, args) {
  const first = out?.content?.[0], tab = args?.target?.tabId ?? args?.tabId;
  if (out?.isError && loftIdle.closed.has(tab) && /^error: stale_tab: /.test(first?.text ?? "")) first.text = "error: " + LOFT_IDLE_GONE;
  return out;
}

async function handleCallCore(name, args = {}, signal) {
  const handler = Object.hasOwn(HANDLERS, name) ? HANDLERS[name] : null;
  let note = null, busyTab = null;
  try {
    if (!handler) throw new Error(`unknown tool: ${name}`);
    if (signal && signal.aborted) throw cancelled();
    guardFrameRefs(name, args);
    args = normPatterns(args);
    if (args.app != null) args = { ...args, app: matchApp(args.app) };
    if (args.target && args.target.app != null) args = { ...args, target: { ...args.target, app: matchApp(args.target.app) } };
    // Only list_tabs and new_tab take a top-level app; elsewhere a room's name in it
    // was dropped and the call ran on the user's frontmost browser.
    const bareRoom = name !== "list_tabs" && name !== "new_tab" && ROOM_APP.exec(String(args.app ?? ""));
    if (bareRoom && !isRoomTab(args.target?.tabId) && !isRoomTab(args.tabId)) throw new Error(`bad_args: ${name} on a room needs target.tabId, a room:<name>:<id> handle from list_tabs {app:"${bareRoom[1] ? "room:" + bareRoom[1] : "room"}"}`);
    // A new_tab with no loft is for the user to see, so it is never moved to a
    // loft or a room: it opens in their window under the grant, or answers needs_focus.
    if (movesFocus(name, args) && !focus.granted) {
      const confirmed = clientConfirms();
      const allowed = confirmed || (await userAway()) || (focus.granted = await askFocus(name, args, signal));
      if (!allowed) {
        if (name === "new_tab" && args.url != null) checkUrl("new_tab", args.url);
        throw needsFocus(name, args);
      }
    }
    if (name === "close_tab" && args.tabId == null && args.target?.tabId != null) args = { ...args, tabId: args.target.tabId };
    // A label handle runs on its claimed tab's targetId handle, and results name it as the caller did.
    const shown = name === "close_tab" ? args.tabId : args.target?.tabId;
    const labeled = isRoomTab(shown) ? roomLabeled(shown) : null;
    if (labeled) args = name === "close_tab" ? { ...args, tabId: labeled.tabId } : { ...args, target: { ...args.target, tabId: labeled.tabId } };
    const claim = tabClaim(shown);
    if (claim && !roomOwn(claim) && tabClaimLive(claim)) throw tabClaimHeld(claim);
    if (claim) tabClaims.busy.set(busyTab = shown, (tabClaims.busy.get(shown) || 0) + 1);
    note ={ refs: refMaps.get(tabKey(args.target)), late: lateArm(name), signal };
    const roomTab = ROOM_LEASE_TOOLS.has(name) ? args.target?.tabId ?? (name === "close_tab" ? args.tabId : null) : null;
    const leaseTab = isRoomTab(roomTab) ? roomTab : null;
    const lockKey = leaseTab ? tabKey({ tabId: leaseTab }) : tabLockKey(name, args);
    const run = () => handler(args);
    const call = () => callNotes.run(note, () => leaseTab ? withRoomLease(leaseTab, note, run, labeled?.label) : run());
    let result = await (lockKey ? withTabLock(lockKey, call) : call());
    // settle's page flag never reaches a caller (trusted paths and fill {fields} carry it too).
    if (result && typeof result === "object") { delete result.__perch_unsent; if (Array.isArray(result.results)) for (const x of result.results) if (x && typeof x === "object") delete x.__perch_unsent; }
    result = tabClaimAfter(name, args, shown, claim, result, note.moved);
    result = await loftAdopt(name, shown, result);
    if (labeled && result && typeof result === "object") for (const k of ["tabId", "closed"]) if (result[k] === labeled.tabId) result = { ...result, [k]: shown };
    // A miss names the ref as the agent was shown it.
    if (result && result.__perch_ref_miss && note.refs && note.refs.toPage) {
      for (const [shown, p] of note.refs.toPage) if (p === String(result.ref)) result = { ...result, ref: shown };
    }
    if (name !== "eval_js" && result && typeof result === "object" && !Array.isArray(result) && result.__perch_error != null) result = scriptFault(name, result, args);
    result = refNamed(name, args, result);
    const issued = new Set(issuedHandles(name, result));
    if (note.counts) keepCounts(note.counts, (h) => issued.has(h) || (note.stamped && note.stamped.has(h)));
    for (const t of issued) {
      stampedHandles.delete(t);
      movedTo.delete(t);
      if (typeof t === "string" && t.startsWith("safari:")) remember(issueSeq, t, ++stampClock);
    }
    const late = note.late && note.late.found && note.late.found.length ? note.late.found : null;
    if (late && plainResult(result) && name !== "eval_js") result = { ...result, late };
    else if (late) return withLate(note.moved ? withMoved(name, result, note.moved) : formatResult(result), late);
    return note.moved ? withMoved(name, result, note.moved) : formatResult(result);
  } catch (e) {
    if (e && typeof e.message === "string" && e.message.includes(LATE_HELD) && note && note.late && note.late.found) {
      return formatResult({ ok: false, error: `nothing ${name === "press" ? "pressed" : "clicked"}: ${LATE_HOLD_WHY}`, late: note.late.found });
    }
    if (e instanceof RefMiss) return withLate(formatResult(refNamed(name, args, { __perch_ref_miss: true, ref: e.ref })), note && note.late && note.late.found);
    return withLate({ content: [{ type: "text", text: `error: ${roomHint(await roomsWhy(e.message), args)}` }], isError: true }, note && note.late && note.late.found);
  } finally {
    if (busyTab != null) { const n = tabClaims.busy.get(busyTab) - 1; if (n > 0) tabClaims.busy.set(busyTab, n); else tabClaims.busy.delete(busyTab); }
  }
}

const LATE_HELD = "perch-late-hold";
const LATE_HOLD_WHY = "a field filled earlier no longer holds its value (late); fill it again (fill {trusted:true} if the page converts or clears it on blur), then retry";
const plainResult = (r) => r && typeof r === "object" && !Array.isArray(r) && !r.__image && !r.__perch_ref_miss && r.__perch_error === undefined;
// A result that can't take a late key (text, an image, eval_js's value) gets it
// as one more text item.
function withLate(out, late) {
  if (late && late.length) out.content.push({ type: "text", text: JSON.stringify({ late }) });
  return out;
}

export { TOOLS };

// SKILL.md as a resource, for clients that read MCP resources but load no skills
// (Codex). It costs nothing in tools/list.
const SKILL_URI = "perch://skill", SKILL_FILE = fileURLToPath(new URL("./SKILL.md", import.meta.url));

// The connected MCP server, for asking the user through the client (elicitation).
let mcpServer = null;
// How long the user has to answer (focus.askMs), after which the answer is no; within
// the call budget, when one caps a call (PERCH_CALL_MAX_MS).
const FOCUS_ALLOW = "Allow for this session";
// The grant protects a user at the Mac: with no one there (no HID input for 5
// minutes, or the screen locked) a raise interrupts no one, so it needs no ask.
// Being away grants nothing; the next call checks again.
async function userAway() {
  try { return (await rt("userAway", {})) === true; } catch { return false; }
}
// Clients that confirm each tool call themselves, or that the user set to run
// calls unconfirmed: either way the user's own yes covers the call, so a second
// ask from perch would only repeat it. Names as each client sends them in
// initialize; an unknown client keeps perch's ask.
const CONFIRMING_CLIENTS = new Set(["claude-code", "gemini-cli-mcp-client"]);
export function clientConfirms() {
  const v = mcpServer && mcpServer.getClientVersion();
  return !!v && CONFIRMING_CLIENTS.has(v.name);
}
async function askFocus(name, args, signal) {
  const s = mcpServer, caps = s && s.getClientCapabilities();
  if (!caps || !caps.elicitation) return false;
  const budget = callBudget(), ms = budget ? Math.min(focus.askMs, Math.max(1000, budget - 3000)) : focus.askMs;
  const where = (args.target && args.target.tabId) || args.app || "the front browser";
  let r;
  try {
    r = await s.elicitInput({
      message: `perch wants to bring ${where} to the front for ${name}, which takes your focus. Allow it for this session?`,
      requestedSchema: { type: "object", properties: { allow: { type: "string", title: "Let perch take focus", enum: [FOCUS_ALLOW, "Deny"] } }, required: ["allow"] },
    }, { timeout: ms, signal });
  } catch { return false; }
  return !!r && r.action === "accept" && !!r.content && r.content.allow === FOCUS_ALLOW;
}

export function createServer() {
  const server = mcpServer = new Server({ name: "perch", version: "0.2.0" }, { capabilities: { tools: {}, resources: {} }, instructions: INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [{ uri: SKILL_URI, name: "perch skill", description: "How to drive the user's browsers with perch: targeting, verification, errors.", mimeType: "text/markdown" }] }));
  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    if (req.params.uri !== SKILL_URI) throw new Error(`unknown resource: ${req.params.uri}`);
    return { contents: [{ uri: SKILL_URI, mimeType: "text/markdown", text: readFileSync(SKILL_FILE, "utf8") }] };
  });
  server.setRequestHandler(CallToolRequestSchema, (req, extra) => handleCall(req.params.name, req.params.arguments || {}, { signal: extra && extra.signal }));
  return server;
}

// Start only when run as the entry point (realpath: npm's bin is a symlink), so tests can import.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv.includes("--loft-reap")) {
  try { await deskReaperLoop(); } catch {}
  for (const d of Object.values(DAEMONS)) { try { d.kill(); } catch {} }
  process.exit(0);
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) && !process.argv.includes("--loft-reap")) {
  const server = createServer();
  // The daemons' pipes keep node alive, so a closed client would leave this
  // process and its osascript REPLs running for good.
  awake.on = process.env.PERCH_AWAKE !== "0";
  if (Number(process.env.PERCH_AWAKE_MS) > 0) awake.ms = Number(process.env.PERCH_AWAKE_MS);
  if (process.env.PERCH_LOFT_IDLE_MS != null && Number(process.env.PERCH_LOFT_IDLE_MS) >= 0) loftIdle.ms = Number(process.env.PERCH_LOFT_IDLE_MS);
  let exiting = false;
  const shutdown = async () => {
    if (exiting) return;
    exiting = true;
    releaseAwake();
    // Bounded: a browser that doesn't answer never keeps perch from exiting.
    await Promise.race([loftShutdown(), new Promise((r) => setTimeout(r, 8000).unref())]);
    for (const d of Object.values(DAEMONS)) { try { d.kill(); } catch {} }
    process.exit(0);
  };
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, shutdown);
  await server.connect(new StdioServerTransport());
  // Pays the JXA bridge startup now instead of on each lane's first call.
  for (const lane of ["fast", "slow"]) DAEMONS[lane]?.warm();
  if (jsonFiles(join(rooms.home, "run", "tabs")).length) tabSweepArm();
}
