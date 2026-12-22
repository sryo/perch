// A long wait slows its polls instead of asking the page 15 times a second for as
// long as it lasts: every 50ms for 3s, then 5% of the time waited, at most 1s, so
// what it waits for is seen at most 5% late. Fake world, virtual clock.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { JXA_PRELUDE, DAEMONS, handleCall, deps } from "../server.js";
import { makeWorld } from "./fakes/jxa-world.mjs";
import { page } from "./helpers/page.mjs";

const saved = { fast: DAEMONS.fast, slow: DAEMONS.slow, dialogs: deps.dialogs };
afterEach(() => { DAEMONS.fast = saved.fast; DAEMONS.slow = saved.slow; deps.dialogs = saved.dialogs; });

function install(dom) {
  const world = makeWorld({
    browsers: [{ name: "Google Chrome", kind: "chrome", windows: [{ id: 1, active: 0, tabs: [{ url: "https://a.test/", id: "x", dom }] }] }],
    cg: [{ owner: "Google Chrome" }],
  });
  world.run(JXA_PRELUDE);
  DAEMONS.fast = DAEMONS.slow = world.daemon;
  deps.dialogs = async () => [];
  return world;
}
const wait = async (args) => (await handleCall("wait", args)).content.find((c) => c.type === "text").text;

for (const [what, args] of [["selector", { selector: "#late", readyState: "loading" }], ["expression", { expression: "!!document.querySelector('#late')" }]]) {
  test(`wait {${what}}: seen at most 5% late after 20s, for a third of the polls or fewer`, async () => {
    const dom = page("<p>loading</p>"), world = install(dom);
    let polls = 0;
    const t0 = world.clock.t, at = 20000;
    world.state.onExecute = () => {
      polls++;
      if (world.clock.t - t0 >= at && !dom.document.querySelector("#late")) dom.document.body.insertAdjacentHTML("beforeend", "<button id=late>Go</button>");
    };
    const r = JSON.parse(await wait({ ...args, timeout: 30000 }));
    const took = world.clock.t - t0;
    assert.equal(r.ok, true);
    assert.ok(took >= at && took <= at * 1.05 + 100, `took ${took}ms`);
    assert.ok(polls <= 105, `${polls} polls`); // 300 at a fixed 50ms
  });
}

test("a wait that ends within 3s keeps its 50ms polls", async () => {
  const dom = page("<p>loading</p>"), world = install(dom), at = [];
  world.state.onExecute = () => at.push(world.clock.t);
  await wait({ selector: "#never", timeout: 2500 });
  const gaps = at.slice(2).map((t, i) => t - at[i + 1]);
  assert.ok(Math.max(...gaps) <= 80, `gaps ${gaps}`);
});
