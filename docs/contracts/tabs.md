# Tabs

- **`list_tabs`** returns `{tabs, total, warning?}`; rows: full app name, `tabId`.
- **`new_tab`** returns `{app, tabId}`, uses the current window, never `activate()`s, restores its tab, warns on a raise. new-tab-restore.
- **`activate_tab`** alone selects and raises.
- **Claims:** others get `tab_held`, rows `holder`/`mine`; idle 1h: closed. `notify {tabId}` drops claim and sweep, moves a loft window to the user or an up `handoff` loft (`held`). tab-claim, loft S7.
- **Desk:** Chromium loft windows park (`~<n>`); a lost reuse reply is `timeout`, never a second open. loft D.
- **Loft raise:** uncertain make: `window_ambiguous`. Restore only while ours holds focus. Warnings preserve the handle or error code.
- **Rooms:** `from` and `label` pin the room. Public hosts require matching cookies on fallback.
