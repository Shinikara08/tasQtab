# TasQ Tab v1.39.0 — Subtask Delete Sync

Personal task widget for Windows. Electron desktop app that bridges ClickUp, Google Calendar, Gmail, world clocks, and a local notes drawer into one always-on-top tile.

This release closes the final dimension of the two-way ClickUp sync arc that started at v1.17.

---

## What's new in 1.39.0

**Subtask deletion now syncs from ClickUp web to TasQ Tab.** Delete a subtask in app.clickup.com; within ~30 seconds (or instantly on manual refresh) the local copy disappears from your task card.

- New `removeOrphanedSubtasks` helper walks local subtasks in reverse and splices any whose `clickup_task_id` is gone from ClickUp's response
- Manual subtasks (those without a ClickUp link, added via the "+ New task" form in v1.38) are never touched
- Active timer on a deleted subtask stops cleanly before the splice — no orphan timer references
- Only runs on **reconcile** ticks (every 30 seconds) and on **manual refresh**, never on delta polls (delta responses can have partial subtask arrays)

Net code change: **+~35 lines** in `renderer.js`. Zero new dependencies, IPC handlers, or UI changes.

---

## The arc since 1.17.0

This release closes a multi-week build that turned TasQ Tab from a single-account widget into a realtime sync surface for the user's whole ClickUp workspace. Each version was a vertical slice.

| Version | What landed |
|---|---|
| 1.17.0 | ICS calendar import (drop .ics files into the calendar panel) |
| 1.18.0 | ClickUp scheduling/v1 endpoint + adaptive 5s/30s polling + Blocked status removed |
| 1.19.0 | Show all imported calendar events + searchable timezone picker + clocks moved to top |
| 1.20.0 | ClickUp refresh button in footer + 50% window resize throttle + unlimited ICS import |
| 1.21.0 | JQ → QoreX button + 3-line calendar cards + scroll arrow + per-task ClickUp refresh |
| 1.22.0 | ClickUp auto-discover new tasks + notepad custom resize handle |
| 1.23.0 | Minimize button + Calendar/Gmail panel collapse |
| 1.24.0 | Notepad top+bottom resize at 75% throttle |
| 1.25.0 | Realtime ClickUp task sync (delta polling, 15s visible / 60s hidden, reconcile every 5m initially) |
| 1.26.0 | Drop assignee filter — pull every task you can see |
| 1.27.0 | Parent-vs-subtask routing — subtasks land under their parent, not as new top-level cards |
| 1.28.0 | Timezone picker font tuning |
| 1.29.0 | Parent task deletion sync + reconcile interval 5m → 30s for realtime feel |
| 1.30.0 | Timezone picker further compaction |
| 1.31.0 | Timezone picker iteration |
| 1.32.0 | Timezone picker 12sp |
| 1.33.0 | Resizable timezone picker (native CSS resize) |
| 1.34.0 | Vertical resize fix |
| 1.35.0 | Row-fit tuning |
| 1.36.0 | Compact picker (10px font) |
| 1.37.0 | **Architectural revert — native `<select>` + external filter input.** Eleven rounds of CSS pixel-tuning couldn't match OS-drawn dropdowns. Reverted to native widget; instant fix. Lesson logged. |
| 1.38.0 | Manual task creation in import modal (+ Add subtask button, due date, client) |
| 1.39.0 | Subtask delete sync (this release) |

---

## Install

Run `dist/TasQ-Tab-Setup-1.39.0.exe`. NSIS-built, per-user install, no admin needed. Existing users: install over the top — your `tasks.json` and `config.json` are preserved (they live in `%APPDATA%/TasqTab/`).

---

## Verify

Open DevTools from the system tray menu after launch. Then:

1. Delete a subtask in app.clickup.com under a TasQ-linked parent task
2. Wait up to 30 seconds (next reconcile tick) OR click the footer ↻ for instant verification
3. Console should print: `[ClickUp] removed orphaned subtask: <id> · <title>`
4. The subtask row disappears from the parent's card on the next render

Bonus: start a timer on a subtask, then delete the subtask in ClickUp. Console should additionally print: `[ClickUp] stopping timer on orphaned subtask before delete: <id>`.

---

## Files in this release

- `renderer.js` — +35 lines (helper + opts param + three call-site updates)
- All other files unchanged

Diff scope: surgical. No HTML, CSS, IPC, preload, or main process changes.

---

## Known limitations

- Subtask deletion runs on reconcile-mode only; delta polls (the cheap 15s/60s ticks) deliberately don't trigger cleanup since delta responses can have partial subtask arrays. Net effect: deletion latency is "up to 30 seconds" not "up to 15."
- Subtasks moved between parents in ClickUp are detected as delete-from-old + add-to-new (correct end state, but if a timer was running on the subtask, it stops).
- No "undo" for subtask deletion. The remote source of truth wins; if you want to keep the local record, recreate the subtask in ClickUp first.

---

🤖 This release closes the `subtask_delete_sync` project. See:
- [Brainstorm](./brainstorm.md) — Storm's four-layer analysis
- [Prompt](./prompt.md) — Rune's carved spec
- [Build log](./build.md) — Forge's honest field journal
- [Summary](./summary.md) — Echo's archive
