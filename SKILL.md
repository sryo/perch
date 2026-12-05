---
name: perch
description: Drive the user's own macOS browsers (Chrome family, Arc, Safari) and rooms (signed-in Chromium in a VM on this Mac) via the perch MCP server. Use to list tabs, read or change a live page, fill forms, navigate, or screenshot.
allowed-tools: mcp__perch__*
---

# perch

Targeting and errors: server instructions. `app` matches `"canary"`.

## Tools

Adds to the tool descriptions; none for `activate_tab`, `close_tab`, `console_capture`, `notify`, `get_text`, `file_upload`.

| Tool | Use |
|---|---|
| `list_tabs` | Filter: `app`, `urlContains`, `titleContains`. |
| `new_tab` | `shown:false`: page tools get `tab_not_visible` until shown; see `note`. `loft`: own window, always shown; `close_tab` it when done. `routed`: a room or loft took it. |
| `navigate` | Returns the tab's current `tabId`. `url` is the committed URL (`requested` if it differs); `load_failed`: error page, or the tab stayed (download, 204). `waited:false`: not confirmed; `timeout`: not committed yet, may still load. |
| `eval_js` | `awaitPromise` only for real async. `ref` binds `el` (a parameter): `return __avis.add(el, 'x')`. |
| `screenshot` | Off-screen window: last frame only. `ref`: element only; scroll restored; `clipped`: cut. |
| `accessibility_snapshot` | Rows below; open shadow roots too. `max: 0`: header only. `diff`: changed rows; others keep refs; `gone` die. |
| `click` | `label_pattern`: button/link name; ties: `candidates`. Natively disabled (own or fieldset's): `ok:false`, not clicked, trusted too; `aria-disabled` clicks. `readback` adds `invalid?`, `form?`, `settled:false` (still busy). `form`: {gone, alert, step} after a submit/Next; navigated: `page` {heading?, alert?}; decide success yourself. `hover: true`: JS events, not `:hover`. New tab: `opened.tabId`; `blocked`/`unconfirmed`+`href`. `trusted`: below. |
| `press` | Background tabs too; Enter submits/clicks, Space clicks. `{ok, el, prevented?, focus?}` (`focus`: if moved). `trusted: true`: real keys in shown tab (named/letter/digit, +shift) if the page has the keyboard (else `tab_not_visible`: trusted click first); check `hit`. |
| `fill` | `text_path`: long bodies. One call per form: `fields` (no `raise`); `fields_path`: JSON file. `label_pattern` also matches a whole autocomplete token (`given-name`, `email`, `tel`). |

## Snapshot format

```
# {"url":"https://x/apply","title":"Apply","count":37,"focus":"4","dialogs":["Cookies"],"form":{"fields":14,"requiredEmpty":3,"unpicked":1}}
1 heading "Apply" level=1
2 textbox "Email" name="email" type="email" value="a@b.c" required
3 combobox "Country" options=["Argentina","Brazil"] value="Argentina"
```

No `ready`: complete. Values: JSON. Keys: `name` (HTML name), `type`, `value` (pick's text; none if placeholder), `options`, `level`, `href`, `error`, `reveal` (button ref). Flags: `required`, `checked`, `pressed`, `selected`, `disabled`, `expanded`, `invalid`, `unpicked` (typed, no pick), `hidden` (unseen; fill by ref). `navigation` `links`: `{ref: name}`. `behind`: rows a modal hides. Refs die on re-snapshot or navigation. Use with the snapshot's `target`. `iframes`: big frames; `same:true` rows end `frame=N`, else open `src`; `in`: parent row. `form.step`: wizard step. `requiredEmpty` includes required ones.

## Results

- `fill` returns `{ok, kind?: "rich"|"typeahead", el, len, ambiguous?, kept?, reveal?, hidden?}`. Typeaheads pick (`selected`) or fail; an empty lookup retries a short `query`; free text stays (`note`). `ok: true` is proof. A missing or disabled target waits ≤1.5s (`waited`). A write the page undoes after the call is reported by the next call on that tab: `late:[{el, error}]`; a `click`/`press` then does nothing: refill, retry.
- `fill {fields}` returns `{ok, results:[{ok, kind?, el, error?}]}`, `ok` if all landed. A field a later one cleared (named if known), or the page put back or emptied a moment later (Chrome; else `late`), is `ok:false` (the latter `reverted:true`; a list an earlier field rebuilt may name it: refill once settled), as is a select or radio group moved to another option; text reformatted later stays `ok` with a `note`. A pick the control didn't show is `ok:false` (`pressed`, `value`); `unverified`: count of fields a failed final re-read or a page change left unchecked (`warning`); an error after a field landed ends it with `error`, landed kept. `form: {requiredEmpty, unpicked?, left?:[{name, label}]}` (10 max) is what their form still wants, as the snapshot counts it; absent after a page change. `checked` clicks only on a change; `option` also answers a radio group by question. `only_empty`: skip absent/filled/disabled fields (`skipped`).
- `select`: a native pick is checked as `fill` is (`late`). A custom pick showing only the typed text is `ok:false`, also when the list stays open: retry `trusted` or check.
- `fill {trusted:true}`: `{ok, trusted, value, el}`; typeahead: pick result + `trusted:true`; free text: `{ok, note, trusted}`. Require `ok` and `trusted`.
- `moved: true`: the tab moved; use its new `tabId` (`eval_js`: 2nd text item).
- `eval_js` error: `isError`, `__perch_error`, `__perch_error_name`.
- `window_offscreen`: minimized or on another Space; `no_browser`: none running, or no window; `window_ambiguous`: move or resize a same-frame window; `timeout`: re-list, retry once; if it may have run, check first.

## Gotchas

- **Page globals are invisible** (isolated world): read the DOM.
- **Don't sleep in page code.** Background timers run ~1/s. Use `wait` (`quiet` to settle).
- **Client timeouts.** Some cut calls at 30-60s; keep `timeout` under, or set `PERCH_CALL_MAX_MS` so a longer await answers `{pending, job}` and `wait {job, target}` picks it up.
- **Dialogs.** `dialog_open` comes in ~3s; answer with `press {dialog}`, then re-read. Other prompts are the user's.

## Trusted input

`fill {trusted: true}` edits a plain input or textarea via the browser's editing command (trusted `input`, verified) in any tab, minimized too, no focus. `click {trusted: true}` reaches an on-screen window's shown tab (else `tab_not_visible`) without activating it or moving the cursor. So does `select {trusted: true}` on a control or option ignoring synthetic presses (`trusted`: what it clicked); other tabs, or a menu the click leaves shut: a filter typed into its own empty box (`"typed"`). Plain `click`: any tab; verify it. `raise: true` takes focus briefly (HID), cursor restored, once allowed (client or one ask): else `needs_focus`; offer a room or `loft`.

`frames` rows carry no values; read a trusted click's `after`. `handoff` (sign-in, captcha) and `secure` rows won't click: they're the user's (`wait {user}` hands over). `frames_unreadable`: retry.

## Where to work

| Need | Place |
|---|---|
| The user is watching, or must act | Their tab |
| Their logins, localhost, a set size, or unseen painting | Loft: `new_tab {url, loft:"1280x800"}` (`true`: theirs) |
| A login of its own, a phone, or a locked Mac | Room (below) |
| They leave the Mac unlocked for you | Their tab, under `veil up --owner <pid>`; `raise`, `activate_tab` lock it |

A loft window is yours, in their profile, or in Safari's (`note` says when). Locked Mac: a loft comes up, but trusted input fails there; use a room.

## Rooms

A room: a signed-in Chromium in a VM here; it can't reach this Mac's localhost.

| Step | Call |
|---|---|
| Find | `list_tabs {app:"room"}` or `{app:"room:work"}`; ids are `room:<name>:<targetId>`. No `app`: rooms that are up list last. |
| Open | `new_tab {app:"room:work"}`, then `navigate`. Yours until `close_tab` (rows: `holder`, `mine`). Subagent: own `label`, tabId `room:work:<label>`; reuse it to get the tab back. A room that is down: `new_tab {url}` opens in an up room with the site's cookies, at its size (`instead_of`). |
| Act | Any tool with that `target.tabId`. Untargeted calls never reach a room. |
| Move | `new_tab {from: <browser tabId>, app:"room:work"}`: same URL, page state stays behind; refill. `from` stays open. |

Room tabs answer like shown ones: no `tab_not_visible`, `activate_tab` or `raise`. `click` is trusted by default (CDP input, no cursor or focus; `trusted:false`: `el.click()`). Not in rooms: `frames` rows and `fN` refs, the file chooser (`file_upload` sets the file through the page), the `late` check. Downloads are denied except in `click {download: true}`, which returns `download.file` (a path here).

| Error | Next |
|---|---|
| `signed_out` / `challenge` (`handoff.status: "pending"`) | The user's; perch has notified them. Show `handoff.command` (`rooms signin <room> <url>`), wait, `navigate` again. Never type credentials. |
| `no_browser: room 'x' is not up` | `rooms up x` in a shell, then retry. |
| `no_browser: no room 'x'` | The user's: `rooms init x`. |
| `tab_held` | Another agent has the tab (a room tab: retry after 5s idle unless claimed): `new_tab`. |
| `stale_tab` | Closed or crashed: `list_tabs {app:"room:x"}`. |

Done: close the tabs you opened, `from` too; never the user's. `rooms check x` lists signed-out sites (exit 1 if any). Leave `rooms down`, `restore`, `signin` and `flags` to the user.

## Permissions

The first failure names the toggle (JavaScript from Apple Events per profile, Automation, Accessibility); show the user, wait.
