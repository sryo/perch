#!/usr/bin/env node
// Live check of new_tab on a room that is down, through the MCP server as an agent calls it.
// It makes two throwaway rooms of its own, perch-fb (1G, up) and perch-fb-390 (down, a
// 390x844 window), and never touches another room's tabs.
//   node scripts/room-fallback-live.mjs
// Expect: new_tab {app:"room:perch-fb-390", url} for a site perch-fb holds cookies for opens
// in perch-fb with instead_of, the page 390x844 and the cookie there; for a site no up room
// has cookies for, the error says so. perch-fb is downed at the end, whatever happened.
// The last line is the number of failed checks; a room that can't start (the Mac's memory
// limit) exits 1 with no number, as not measured.

import { execFileSync } from "node:child_process";
import { connect, text } from "./mcp-client.mjs";

const UP = "perch-fb", DOWN = "perch-fb-390";
const rooms = (...a) => { try { return execFileSync("rooms", [...a, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); } catch (e) { return e.stdout || e.message; } };
for (const n of [UP, DOWN]) { rooms("init", n); rooms("down", n); rooms("set", n, "memory=1G"); }
rooms("flags", "set", DOWN, "--window-size=390,844");
const up = rooms("up", UP);
if (!/"state":"up"/.test(up)) { console.error(`room_down: room ${UP} did not start (${up.trim()}); rooms status, then rooms down a room nothing uses, and run this again`); process.exit(1); }

let failed = 0;
const check = (ok, what, got) => { if (!ok) { failed++; console.error(`FAIL ${what}: ${JSON.stringify(got)}`); } else console.error(`ok   ${what}`); };
const perch = await connect({ timeoutMs: 30000 });
const json = async (name, args) => { const r = await perch.call(name, args); const t = text(r); try { return { err: r.isError, v: JSON.parse(t) }; } catch { return { err: r.isError, v: t }; } };
const opened = [];
try {
  const seed = (await json("new_tab", { app: `room:${UP}`, url: "https://example.com/" })).v;
  opened.push(seed.tabId);
  await json("navigate", { target: { tabId: seed.tabId }, url: "https://example.com/" });
  const set = await json("eval_js", { target: { tabId: seed.tabId }, script: "document.cookie='perch-fb=1; max-age=600; path=/'; return [location.href, document.cookie]" });

  const o = (await json("new_tab", { app: `room:${DOWN}`, url: "https://example.com/" })).v;
  if (o.tabId) opened.push(o.tabId);
  check(o.app === `room:${UP}` && o.instead_of === `room:${DOWN}`, "a down room's tab opens in the up room with the cookies, and says so", o);
  // new_tab answers before the page loads, and the blank document before it has no cookies.
  if (o.tabId) await json("wait", { target: { tabId: o.tabId }, expression: "location.host === 'example.com' && document.readyState === 'complete'", timeout: 15000 });
  const page = o.tabId ? (await json("eval_js", { target: { tabId: o.tabId }, script: "return [innerWidth, innerHeight, document.cookie]" })).v : null;
  check(Array.isArray(page) && page[0] === 390 && page[1] === 844, "the tab is the down room's size", page);
  check(Array.isArray(page) && /perch-fb=1/.test(page[2]), "the tab has the site's cookie", page);

  const none = await json("new_tab", { app: `room:${DOWN}`, url: "https://perch-fb.invalid/" });
  check(none.err && /no room that is up has perch-fb\.invalid's cookies/.test(String(none.v)), "with no up room holding the cookies, the error says so", none.v);
} finally {
  for (const t of opened) await perch.call("close_tab", { tabId: t }).catch(() => {});
  perch.close();
  rooms("down", UP);
}
console.log(failed);
process.exit(0);
