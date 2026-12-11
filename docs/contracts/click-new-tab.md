# Clicks that open a tab

A popup blocker drops a synthetic click's tab silently, so `click` reports both outcomes. The first pass stops before clicking a `_blank` link or submit (`blankHref`), keeps a closure on `window.__perch_blank` (owner token); the runtime reads every window's tabs, clicks through it and diffs them for up to 500ms.
- `opened: {tabId, url}`: the click's tab (at the link's URL or origin, or blank); perch never selects it, and `note: "the browser showed the new tab"` when the browser did.
- `unconfirmed: true, href, note` with `ok:true`: no tab seen (blocked or still opening); check `list_tabs urlContains href` before clicking again. Other new tabs are never `opened`.
- A loft tab's popup window (only `opened` in it) moves onto its loft as perch's; else a `warning`.
- `blocked`: only when the page saw `window.open` return null.
- Pinned by `test/click-new-tab.test.mjs`; live: `scripts/trusted-live.mjs --yes --new-tab`.
