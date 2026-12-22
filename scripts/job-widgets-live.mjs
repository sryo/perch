#!/usr/bin/env node
// Live check of the job-form widgets agents failed on (test/fixtures/job-widgets.html),
// in a window perch makes on a loft of its own, so the user's tabs are never
// touched:
//   node scripts/job-widgets-live.mjs [--now]
// Making the loft's window brings the browser forward for a moment, so it runs only
// while the user is away (`fium away`); --now runs it with them there.
// select on a plain-button country popover (by name past the flag, and the code
// trigger's own "🇦🇷 +54" format), select on a react-select v3 without option
// roles, a trusted fill into a masked phone, a fill {fields} of Workday-style date
// rows whose month re-renders empty once, and a stale ref whose error names the
// label_pattern that then fills it. Each check is one call, as an agent makes it.
// Last, a second perch opens a loft tab and its client exits without close_tab, as
// a headless agent run does: no window with that page may be left anywhere.
// The last line is the number of failed checks.
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { connect, text, ROOT } from "./mcp-client.mjs";
import { frontGuard } from "./bench.mjs";

if (!process.argv.includes("--now")) {
  const r = spawnSync("fium", ["away"], { encoding: "utf8", timeout: 30000 });
  if (r.status !== 0) { console.error(`user_present: runs only while the user is away (${(r.stdout || "").trim() || "fium away did not answer"}); --now runs it anyway`); process.exit(2); }
}
const jxa = (src) => execFileSync("osascript", ["-l", "JavaScript", "-e", src], { encoding: "utf8" }).trim();
const frontPid = () => Number(jxa(`ObjC.import("AppKit"); $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier`));
const url = `file://${join(ROOT, "test", "fixtures", "job-widgets.html")}`;
const client = await connect({ timeoutMs: 90000, env: { ...process.env, PERCH_AWAKE: "0" } });
const guard = frontGuard(frontPid);
let failed = 0, calls = 0, tab = null;
const check = (ok, what) => { if (!ok) failed++; console.error(`${ok ? "PASS" : "FAIL"} ${what}`); };
const call = async (name, args) => {
  calls++;
  const r = await guard.step(name, () => client.call(name, tab ? { ...args, target: { tabId: tab } } : args));
  const t = text(r);
  try { return { r, t, o: JSON.parse(t) }; } catch { return { r, t, o: null }; }
};
try {
  const made = await call("new_tab", { url, loft: "1280x800" });
  tab = made.o && made.o.tabId;
  check(!!tab, `new_tab on a loft: ${made.t}`);
  if (tab) {
    let x = await call("select", { selector: "#country", text: "Argentina" });
    check(x.o && x.o.ok === true && x.o.selected === "🇦🇷 Argentina", `country popover: ${x.t}`);
    x = await call("select", { selector: "#code", text: "Argentina" });
    check(x.o && x.o.ok === true, `code popover reads back "🇦🇷 +54": ${x.t}`);
    x = await call("select", { selector: "#type_doc", text: "DNI" });
    check(x.o && x.o.ok === true, `react-select v3: ${x.t}`);
    x = await call("fill", { selector: "#tel", text: "+54 3516116242", trusted: true });
    check(x.o && x.o.ok === true, `masked phone: ${x.t}`);
    x = await call("fill", { fields: [["m1", "6"], ["y1", "2020"], ["m2", "6"], ["y2", "2024"]].map(([id, t]) => ({ selector: "#" + id, text: t, trusted: true })) });
    check(x.o && x.o.ok === true, `date rows: ${x.t}`);
    const snap = await call("accessibility_snapshot", { query: "Skills" });
    const ref = (/^(\S+) textbox "Type to Add Skills"/m.exec(snap.t) || [])[1];
    await call("eval_js", { script: "rerenderSkills()", world: "main" });
    x = await call("fill", { ref, text: "Figma" });
    const pat = (/label_pattern:("[^"]*")/.exec(x.t) || [])[1];
    check(!!pat, `stale ref names a label_pattern: ${x.t}`);
    if (pat) {
      x = await call("fill", { label_pattern: JSON.parse(pat), text: "Figma" });
      check(x.o && x.o.ok === true, `which fills it: ${x.t}`);
    }
  }
} catch (e) {
  failed++;
  console.error(`FAIL ${e.message}`);
} finally {
  if (tab) await client.call("close_tab", { tabId: tab }).catch((e) => console.error(`could not close ${tab}: ${e.message}`));
  client.close();
}
// Every browser window still showing the exit check's page, read only.
const leftOpen = () => JSON.parse(jxa(`JSON.stringify(["Safari", "Google Chrome Canary", "Google Chrome"].flatMap((n) => { let a; try { a = Application(n); if (!a.running()) return []; } catch (e) { return []; } return a.windows().filter((w) => { try { return w.tabs().some((t) => /job-widgets\\.html#exit/.test(t.url())); } catch (e) { return false; } }).map((w) => n + ":" + w.id()); }))`));
try {
  const other = await connect({ timeoutMs: 90000, env: { ...process.env, PERCH_AWAKE: "0" } });
  const r = await guard.step("new_tab, then exit", () => other.call("new_tab", { url: url + "#exit", loft: "1280x800" }));
  calls++;
  check(!r.isError, `a second perch opens a loft tab: ${text(r)}`);
  other.close();
  let left = leftOpen();
  for (let i = 0; i < 40 && left.length; i++) { await new Promise((res) => setTimeout(res, 250)); left = leftOpen(); }
  check(!left.length, `its client exits without close_tab and no window is left: ${JSON.stringify(left)}`);
  // A failed check still leaves nothing behind: only windows showing this script's own page.
  for (const w of left) { const [n, id] = w.split(":"); try { jxa(`Application(${JSON.stringify(n)}).windows.byId(${Number(id)}).close()`); } catch {} }
} catch (e) {
  failed++;
  console.error(`FAIL ${e.message}`);
}
console.error(`${calls} calls`);
console.log(failed);
process.exit(failed ? 1 : 0);
