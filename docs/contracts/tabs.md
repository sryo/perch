# Tabs

- **`list_tabs`** returns `{tabs, total, warning?}`; rows carry the full app name and a `tabId`.
- **`new_tab`** returns `{app, tabId}`, defaults to the browser in use, needs a browser window, never `activate()`s, and puts back the tab a window showed. A raise anyway: `warning: "creating the tab brought the browser to the front"`. new-tab-restore.
- **`activate_tab`** alone selects a tab and raises its window.
- **Claims:** a tab perch opened is its server's; others get `tab_held`, rows `holder`/`mine`. Idle 1h: closed if untouched. `notify {tabId}` hands a tab to the user: claim gone, never swept or closed; its loft window moves onto their display, its loft gone; a `handoff` loft up holds it (`held`). tab-claim, loft S7.
- **Desk:** closed/idle Chromium loft windows park for any perch; handle `~<n>`. loft D.
