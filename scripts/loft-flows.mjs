// Counts the browser windows perch makes for loft tabs over an agent's flows, in the
// fake JXA world with the fake loft CLI: every window make raises Chromium for a
// moment (live, Canary), so fewer is better. Each flow gets fresh server instances
// and a fresh world; a "server" is one server.js module instance, as one perch
// process per `claude -p` stage would be.
//   search:  new_tab {loft:"1280x800"}, three navigates, close_tab
//   apply:   two jobs in sequence, each new_tab {loft:"1280x800"} then close_tab
//   servers: two servers in sequence, each opening and closing one loft tab
// node scripts/loft-flows.mjs [server.js] prints {search, apply, servers, focusFailures}.
import { pathToFileURL, fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { makeWorld } from "../test/fakes/jxa-world.mjs";
import { tempDir } from "./temp-dirs.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SIZED = { id: 81, x: -1280, y: 0, w: 1280, h: 800, vendor: 0x6c66, product: 0x7466 };

process.env.PERCH_SETTLE_MS = "0";
process.env.PERCH_AWAKE = "0";
process.env.LOFT_BIN = join(ROOT, "test", "fakes", "fake-loft.mjs");
delete process.env.FAKE_LOFT;
delete process.env.FAKE_LOFT_LOG;

let seq = 0;
async function server(src, world, home) {
  const m = await import(`${pathToFileURL(src).href}?loft-flows=${++seq}`);
  for (const lane of Object.keys(m.DAEMONS)) m.DAEMONS[lane] = world.daemon;
  m.deps.exec = async (cmd) => { throw new Error(`loft-flows: ${cmd} reached the real system`); };
  m.deps.appearance = async () => null;
  m.deps.grantee = async () => null;
  m.deps.reaper = () => {};
  m.rooms.home = join(home, "rooms");
  m.focus.granted = false;
  m.loftIdle.ms = 0;
  const call = async (name, args) => {
    const r = await m.handleCall(name, args);
    const t = r.content.find((c) => c.type === "text")?.text;
    if (r.isError) throw new Error(`${name}: ${t}`);
    return JSON.parse(t);
  };
  return { m, call, exit: () => m.loftShutdown() };
}

function world(src) {
  const home = tempDir("perch-loft-flows-");
  mkdirSync(join(home, "rooms", "run"), { recursive: true });
  process.env.LOFT_HOME = join(home, "loft");
  mkdirSync(process.env.LOFT_HOME, { recursive: true });
  const w = makeWorld({
    browsers: [{ name: "Google Chrome", kind: "chrome", raiseOnMake: true, windows: [{ id: 1, active: 0, tabs: [{ url: "https://user.test/", title: "u", id: "u" }] }] }],
    cg: [{ owner: "Terminal", pid: 200 }, { owner: "Google Chrome", pid: 300 }],
  });
  w.state.frontPid = 200;
  w.state.displays = [SIZED];
  return { w, home, made: () => {
    const makes = w.log.filter(([k]) => k === "makeWindow").length;
    const returns = w.log.filter(([k, pid]) => k === "activatePid" && pid === 200).length;
    return { makes, failed: Number(returns !== makes || w.state.frontPid !== 200) };
  } };
}

const LOFT = "1280x800";
const FLOWS = {
  async search(src) {
    const { w, home, made } = world(src);
    const s = await server(src, w, home);
    w.run(s.m.JXA_PRELUDE); w.reset();
    s.m.focus.granted = true; // A previous grant cannot leave this background flow in front.
    const t = await s.call("new_tab", { url: "https://jobs.test/search?q=1", loft: LOFT });
    for (const q of [2, 3, 4]) await s.call("navigate", { url: `https://jobs.test/search?q=${q}`, target: { tabId: t.tabId } });
    await s.call("close_tab", { tabId: t.tabId });
    await s.exit();
    return made();
  },
  async apply(src) {
    const { w, home, made } = world(src);
    const s = await server(src, w, home);
    w.run(s.m.JXA_PRELUDE); w.reset();
    for (const job of [1, 2]) {
      const t = await s.call("new_tab", { url: `https://jobs.test/apply/${job}`, loft: LOFT });
      await s.call("close_tab", { tabId: t.tabId });
    }
    await s.exit();
    return made();
  },
  async servers(src) {
    const { w, home, made } = world(src);
    for (const job of [1, 2]) {
      const s = await server(src, w, home);
      w.run(s.m.JXA_PRELUDE);
      const t = await s.call("new_tab", { url: `https://jobs.test/apply/${job}`, loft: LOFT });
      await s.call("close_tab", { tabId: t.tabId });
      await s.exit();
    }
    return made();
  },
};

export async function loftFlows(src = join(ROOT, "server.js")) {
  const out = { focusFailures: 0 };
  for (const [k, f] of Object.entries(FLOWS)) {
    const { makes, failed } = await f(resolve(src));
    out[k] = makes;
    out.focusFailures += failed;
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await loftFlows(process.argv[2])));
  process.exit(0);
}
