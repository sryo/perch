// scripts/bench.mjs --fium: the run format `fium compare` judges (fium
// RULES.md K2). Live rows give a time metric (their samples) and a bytes metric;
// tools/list gives schema chars, capped by the baseline's limit; the
// behaviour lock's fake world gives Apple Events and result bytes per tool.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fiumRun, fiumFromBaseline, NOISY_BYTES } from "../scripts/bench.mjs";
import { readFileSync } from "node:fs";
import { SCHEMA_BUDGET, ROOT } from "../scripts/mcp-client.mjs";
import * as server from "../server.js";

test("fiumRun turns rows, schema and lock totals into metrics and limits", () => {
  const run = fiumRun({
    results: { "list_tabs": { p50: 66, bytes: 293 }, "screenshot png": { error: "tab not shown" }, schema: { tools: 17, chars: 9600 } },
    samples: { "list_tabs": [65, 66, 67] },
    lock: { click: { ev: 40, bytes: 900, err: 1, n: 12 } },
  });
  assert.deepEqual(run, {
    metrics: {
      "list_tabs ms": { dir: "lower", kind: "time", samples: [65, 66, 67] },
      "list_tabs bytes": { dir: "lower", kind: "bytes", samples: [293] },
      "schema chars": { dir: "lower", kind: "bytes", samples: [9600] },
      "lock events click": { dir: "lower", kind: "count", samples: [40] },
      "lock result bytes click": { dir: "lower", kind: "bytes", samples: [900] },
    },
    limits: { "schema chars": SCHEMA_BUDGET },
  });
});

// An unattended loop optimizes server.js and may not touch bench/*.json (bench/judge),
// so the schema limit lives in the baseline: a server.js change can't move its own limit.
test("the schema limit comes from the fium baseline, not from server.js", () => {
  const base = JSON.parse(readFileSync(`${ROOT}/bench/fium-baseline.json`, "utf8"));
  assert.equal(SCHEMA_BUDGET, base.limits["schema chars"]);
  assert.equal(server.SCHEMA_BUDGET, undefined, "server.js must not define the limit it is judged by");
  assert.doesNotMatch(readFileSync(`${ROOT}/server.js`, "utf8"), /SCHEMA_BUDGET/);
});

test("an offline run has no live rows", () => {
  const run = fiumRun({ results: { schema: { tools: 17, chars: 9600 } }, samples: {}, lock: {} });
  assert.deepEqual(Object.keys(run.metrics), ["schema chars"]);
});

// The old baseline kept p50s only, so its time metrics carry one sample each:
// fium judges those by any move until a live run records a real baseline.
test("fiumFromBaseline converts the summary baseline", () => {
  const run = fiumFromBaseline({ results: { "get_text 2000": { p50: 16.9, p95: 17.9, min: 14.7, bytes: 674 }, schema: { tools: 17, chars: 8826 } } });
  assert.deepEqual(run.metrics["get_text 2000 ms"], { dir: "lower", kind: "time", samples: [16.9] });
  assert.deepEqual(run.metrics["get_text 2000 bytes"], { dir: "lower", kind: "bytes", samples: [674] });
  assert.equal(run.metrics["schema chars"], undefined, "the offline baseline measures the schema");
});

// A live A/A showed these rows' result bytes move between identical runs (ref ids,
// rendered pixels, the user's open tabs), so they are judged like timings, over
// every rep's bytes.
test("a row whose bytes vary between identical runs is noisy, over every rep", () => {
  const run = fiumRun({
    results: { "screenshot png": { p50: 62, bytes: 116685 }, "get_text 2000": { p50: 16, bytes: 674 } },
    samples: { "screenshot png": [62, 63] }, bytes: { "screenshot png": [116633, 116685], "get_text 2000": [674, 674] }, lock: {},
  });
  assert.deepEqual(run.metrics["screenshot png bytes"], { dir: "lower", kind: "bytes", noisy: true, samples: [116633, 116685] });
  assert.deepEqual(run.metrics["get_text 2000 bytes"], { dir: "lower", kind: "bytes", samples: [674] });
  assert.ok(NOISY_BYTES.has("list_tabs") && NOISY_BYTES.has("accessibility_snapshot"));
});

// The bench must never take the user's focus (GOALS.md goal 1): it reads the
// frontmost app before and after every step and stops, naming the step, when it changed.
import { frontGuard } from "../scripts/bench.mjs";
test("frontGuard passes while the front app stays, and names the step that changed it", async () => {
  let front = 10;
  const g = frontGuard(() => front);
  await g.step("list_tabs", async () => {});
  await assert.rejects(g.step("screenshot png", async () => { front = 20; }), /the front app changed during screenshot png \(pid 10 -> 20\)/);
});

// Every loft window make raises Chromium for a moment, so the runs count them per
// agent flow (scripts/loft-flows.mjs, in the fake world).
test("loft window makes per flow are count metrics", () => {
  const run = fiumRun({ results: {}, samples: {}, lock: {}, loft: { search: 1, apply: 2 } });
  assert.deepEqual(run.metrics, {
    "loft window makes search": { dir: "lower", kind: "count", samples: [1] },
    "loft window makes apply": { dir: "lower", kind: "count", samples: [2] },
  });
});

test("loft-flows runs each flow and counts at least one window make", async () => {
  const { loftFlows } = await import("../scripts/loft-flows.mjs");
  const { focusFailures, userTabFailures, ...n } = await loftFlows();
  assert.equal(focusFailures, 0);
  assert.equal(userTabFailures, 0);
  assert.deepEqual(Object.keys(n), ["search", "apply", "servers"]);
  for (const v of Object.values(n)) assert.ok(v >= 1, JSON.stringify(n));
});

test("a single lost return in any flow blocks the offline bench", () => {
  const run = fiumRun({ results: {}, samples: {}, lock: {}, loft: { focusFailures: 1 } });
  assert.deepEqual(run.metrics["loft focus failures"], { dir: "lower", kind: "quality", samples: [1] });
  assert.equal(run.limits["loft focus failures"], 0);
});

test("a tab the user must see that lands where they can't blocks the offline bench", () => {
  const run = fiumRun({ results: {}, samples: {}, lock: {}, loft: { userTabFailures: 1 } });
  assert.deepEqual(run.metrics["user tab failures"], { dir: "lower", kind: "quality", samples: [1] });
  assert.equal(run.limits["user tab failures"], 0);
});
