# Summary — Subtask Delete Sync (ClickUp → TasQ Tab)

**Closed:** 2026-05-26
**Status:** Shipped (1.39.0, live-verified)
**Lifecycle:** Same-day brainstorm → carve → build → echo. One Storm-Rune-Forge-Echo loop.

---

## Problem

Subtask deletion in ClickUp's web UI did not propagate to TasQ Tab. The realtime sync infrastructure (built in `clickup_realtime_sync` v1.29) already caught **parent** task deletions via reconcile soft-delete. But **subtask** deletions were invisible. When a user deleted a subtask in app.clickup.com, the local copy persisted indefinitely. Manual ↻ refresh also did nothing about it.

Root cause: `applyClickUpToLocalTask` walked `remote.subtasks[]` to UPDATE existing local subtasks (matching by `clickup_task_id`), but never REMOVED local subtasks whose `clickup_task_id` was missing from the remote array. The data was already in the response. The code just ignored that dimension.

The original network capture Jeffrey shared was misleading — it pointed at ClickUp's sidebar tree fetch, not the delete API. Detection didn't need a new endpoint; it needed a new comparison.

## What was built

Three additive edits to `renderer.js`:

1. New helper `removeOrphanedSubtasks(localTask, remoteSubtasks)` — walks local subtasks in reverse, splices any with `clickup_task_id` not present in the remote set. Skips manual subtasks (those without `clickup_task_id`). Stops any active timer running on the orphaned subtask before splicing.
2. `applyClickUpToLocalTask` gained an optional `opts.removeOrphanSubtasks` flag. Default behavior unchanged.
3. Three call sites wired with the flag: `tickTaskSync` (only when `mode === 'reconcile'`), `refreshFromClickUp` (always), `refreshSingleTaskFromClickUp` (direct helper call after its inline subtask-update loop, since it has a different remote shape from the IPC).

Net change: **+~35 lines** in `renderer.js`. No other file touched.

## Stack used

- Vanilla JavaScript, Electron 33.x, native HTML
- Existing `applyClickUpToLocalTask` / `clickupFilteredTasks` IPC / `clickupTask` IPC — extended, not replaced
- Existing `state.activeTimer` discipline — null-out on subtask removal (no `stopTimer()` call because the remote task is already gone; logging to ClickUp would fail)
- Native `Array.splice` + reverse-index loop for safe in-place deletion
- `Set` for O(1) remote-ID lookup

Zero new npm packages. Zero new IPC. Zero HTML / CSS changes.

## What was cut

- **Toast notifications on subtask deletion.** Per spec — silent (console-only logging). Parent deletion has a toast; subtask removal is quieter to avoid noise when multiple subtasks vanish together.
- **Soft-delete subtasks to a per-subtask archive.** Subtasks have no archive UI in TasQ Tab. Hard splice instead. If needed in v2, would require new UI.
- **Detecting subtask moves between parents.** Currently treated as `delete-from-old-parent` + `add-to-new-parent`. Acceptable.

## The surprise

This was the third subtle bug fix in the ClickUp sync evolution. Each one was a missing dimension of the same conceptual operation: "reconcile what we have locally vs. what ClickUp actually has."

- **v1.27**: parent-vs-subtask routing — distinguishing top-level parents from subtasks during sync
- **v1.29**: parent deletion — detecting when a local parent no longer exists in ClickUp
- **v1.39**: subtask deletion — detecting when a local subtask no longer exists under its parent in ClickUp

The shape has converged. **Two-way state reconciliation needs explicit logic for ADD (new remote), UPDATE (changed remote), DELETE (missing remote). Skip any one — bugs surface in months, not days.**

Worth noting in `_brain/insights.md` as a stack-pattern lesson.

## Future-Jeffrey notes

- **The orphan helper is reusable.** Reverse-index splice + skip-manual-items + active-timer guard. Any future "trusted full data, remove orphans" scenario (Gmail sync, third-party calendar sync, etc.) can borrow the exact shape.
- **`opts` parameter, not boolean.** Future-proofs the signature. If a fourth opt-in is ever needed (`opts.dryRun`, `opts.logVerbose`, etc.), it slots in cleanly.
- **Delta polls deliberately DON'T cleanup.** Delta responses can have partial subtask arrays. If we ever change the API call shape to guarantee full subtasks in delta, we can flip the flag and remove the guard.
- **Active timer null-out, NOT `stopTimer()` call.** `stopTimer()` would try to log time to a now-deleted ClickUp task — would fail or create a phantom entry. Setting `state.activeTimer = null` is the forget-it path.
- **The bug took three rounds to fully fix.** Don't be surprised when the same fix-shape applies to other sync patterns later.

## Upstream artifacts

- [brainstorm.md](./brainstorm.md)
- [prompt.md](./prompt.md)
- [build.md](./build.md)
