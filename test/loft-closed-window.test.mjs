// Safari goes on listing a closed window, with its old bounds and no tabs. One left on
// a loft's display must not count as in use, or that loft is never taken down.
import { test } from "node:test";
import assert from "node:assert/strict";
import { JXA_PRELUDE } from "../server.js";
import { makeWorld } from "./fakes/jxa-world.mjs";

const occupied = (tabs) => {
  const world = makeWorld({
    browsers: [{ name: "Safari", kind: "safari", windows: [
      { id: 1, active: 0, tabs: [{ url: "https://u.test/", title: "u" }] },
      { id: 2, active: 0, x: 4000, y: 30, w: 1280, h: 770, tabs },
    ] }],
    cg: [{ owner: "Terminal" }, { owner: "Safari" }],
  });
  world.state.displays = [{ id: 77, x: 4000, y: 0, w: 1280, h: 800, vendor: 0x6c66, product: 0x7466 }];
  world.run(JXA_PRELUDE);
  return JSON.parse(world.run("JSON.stringify(__perch.loftOccupied({ displayId: 77 }))"));
};

test("a Safari window already closed doesn't keep its loft up", () => {
  assert.equal(occupied([]), 0);
});

test("one still holding a tab does", () => {
  assert.equal(occupied([{ url: "https://a.test/", title: "a" }]), 1);
});
