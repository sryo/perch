# Tabs

- **`list_tabs`** returns `{tabs, total, warning?}`; rows carry the full app name and a `tabId`.
- **`new_tab`** returns `{app, tabId}`, defaults to the browser in use, needs a running browser with a window, never `activate()`s, and puts back the tab a window showed. A raise anyway: `warning: "creating the tab brought the browser to the front"`. `test/new-tab-restore.test.mjs`.
- **`activate_tab`** alone selects a tab and raises its window.
- **Claims:** a tab perch opened is its server's; others get `tab_held`, rows `holder`/`mine`. Idle 1h: closed if untouched. `notify {tabId}` hands a tab to the user: claim gone, never swept or closed; a loft window moves onto their display (no raise) and its loft goes; a `handoff` loft up holds it (`held`). `test/tab-claim.test.mjs`, `test/loft.test.mjs` S7.
