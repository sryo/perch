# Tabs

- **`list_tabs`** returns `{tabs, total, warning?}`; rows: full app name, `tabId`.
- **`new_tab`** returns `{app, tabId}` in a user window on screen, no `activate()`, restores its tab, warns on a raise. new-tab-restore.
- **`activate_tab`** alone selects and raises on screen (`moved`) or is `window_offscreen`.
- **Claims:** others get `tab_held`, rows `holder`/`mine`; idle 1h: closed. `notify {tabId}` drops claim and sweep, moves a loft window to the user or the `handoff` loft (`held`). tab-claim, loft S7.
- **Desk:** Chromium loft windows park (`~<n>`); a lost reuse reply: `timeout`, never a second open. loft D.
- **Loft raise:** uncertain make: `window_ambiguous`. While ours is front, restore the last proven choice.
- **Rooms:** `from` and `label` pin the room. Fallback to a public host needs its cookies.
