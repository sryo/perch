# perch vs Claude in Chrome

The same 8-op suite (O1 to O8, plus the one-call variants O6b and O7b) runs against
`fixture.html` in Chrome Canary.

```
node scripts/compare.mjs --app canary --reps 10 --activate
```

compare.mjs serves the fixture itself (`--fixture <url>` uses another). To run without
taking focus, use a room: `--app room:main`. The room's browser runs in a VM, so the
fixture is served on the Mac's address on the VM bridge.

Runs land in `~/.fium/runs/perch/compare.json`. Add a row to the history below when a
run is worth keeping.

With `--fium ~/.fium/runs/perch/compare-fium.json` the run is also written in fium's format:
`calls_per_task <op>` (the calls of each rep that succeeded) and `readback_hits` (the
share of click-readback reps that read back the submitted status). fium judges it:

```
~/Documents/fium/fium compare bench/compare/fium-baseline.json ~/.fium/runs/perch/compare-fium.json
```

The first such run becomes `bench/compare/fium-baseline.json`, in its own commit.

## How to read the numbers

Tool calls matter most. Each call costs the model a turn, about 6 seconds, which dwarfs
every per-op time.

perch is timed end to end through its MCP stdio server. The extension was timed with
page-side `Date.now()` stamps inside one `browser_batch`, which leaves out its MCP hop.
Treat its times as a floor, not a head-to-head.

## History

Times are median milliseconds. The September runs used Chrome Canary on macOS 27.2. The December run used a temporary Chromium room on macOS 27.3, two repetitions per operation.

| Date | Tool | Rev | Fill 5 fields | Click + verify | Navigate | Read text | Snapshot | Eval | Screenshot | Navigate ok |
|---|---|---|---|---|---|---|---|---|---|---|
| 2026-09-27 | perch | 3ba7188 | 5 calls, 245 | 2 calls, 99 | 196 | 50 | 50 | 50 | 189 | 70% |
| 2026-09-27 | perch | 5996fd3 | 1 call, 14 | 1 call, 51 | 135 | 17 | 17 | 17 | 165 | 100% |
| 2026-09-27 | perch | 39bf181 | 1 call, 15 | 1 call, 51 | 151 | 17 | 17 | 17 | 151 | 100% |
| 2026-09-28 | perch | a33de49 | 1 call, 12 | 1 call, 31 | 135 | | | | 83 | 100% |
| 2026-09-27 | Claude in Chrome | | 6 calls, 73 | 3 calls, 164 | 89 | 59 | 66 | 2 | 143 | 100% |
| 2026-12-12 | perch, room | 36d923f + local edits | 1 call, 8.4 | 1 call, 19.9 | 36.3 | 2.8 | 4.8 | 5.5 | 51.1 | 2/2 |

- **5996fd3:** navigate no longer hangs, and `fill {fields}` and `click {readback}` do
  in one call what took 5 and 2. Most calls went from 3 to 5 Apple Events down to 1.
- **39bf181:** trusted clicks aim from the Accessibility tree. With the call
  `click {selector: "#submit", trusted: true, readback: "#status"}` and Canary as the
  active tab, 10 of 10 aimed by `ax`, hit, and read back the right status. The median
  was 311ms for the whole call.
- **a33de49:** screenshots are captured and encoded in the osascript runtime instead of
  spawning screencapture and sips. A click readback, a custom select's miss and a
  typeahead's miss end once the page holds still instead of waiting out their caps. Only
  the numbers that moved are filled in. This run was without `--activate`, so the
  Screenshot cell is the `bench` p50 on Canary's shown tab (149 before).

## Payload size

These are the characters each op puts into context:
- **Read text:** perch 14.4k, the whole body. The extension 13.2k, the `<article>` only.
- **Snapshot:** perch 7.5k, with every field labelled and all 150 links.
- **Extension `read_page`:** 0.3k with the interactive filter, but its fields are
  unnamed and it only covers the viewport. 14k with the default filter.

## Extension quirks seen

- A click on a freshly loaded background tab reported success but did nothing, until
  the agent took a screenshot.
- Fields inside a `<label>` had no name in the interactive snapshot.
