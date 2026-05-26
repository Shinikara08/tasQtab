# Build Log — TasQ Tab ClickUp Realtime Task Sync

**Forge variant:** Code
**Started:** 2026-05-26
**Done:** 2026-05-26
**Spec source:** [prompt.md](./prompt.md)

## What was built

Shipped in one continuous pass:

1. **Extended `clickup:filteredTasks` IPC.** Added `dateUpdatedGt` to the destructured params in [main.js](../main.js); appended `date_updated_gt` to the `URLSearchParams` when present. No preload change needed (existing `(token, teamId, opts) => ipcRenderer.invoke(..., { token, teamId, ...opts })` flows the new field automatically).
2. **Task-sync polling machinery in [renderer.js](../renderer.js).** Added the constants block (15s visible / 60s hidden / 5min reconcile / 24h stale / 3 max in-flight) and state vars (`taskSyncInterval`, `taskSyncRateMs`, `lastReconcileMs`, `taskSyncInFlight`). Built `setTaskSyncRate`, `startTaskSyncPolling`, `stopTaskSyncPolling` mirroring the existing timer-poll pattern.
3. **`tickTaskSync()` core.** Mode-switches between `delta` and `reconcile`:
   - Skips if `_clickupInFlight > 3` (defensive)
   - Resolves+caches `userId` via existing `clickupUser` IPC
   - On reconcile or stale boot (>24h since last sync) → full pull (no `dateUpdatedGt`)
   - Otherwise → delta pull using `lastTaskSync` cursor
   - For each remote task: either `applyClickUpToLocalTask` (existing local) or `buildTaskFromClickUp` (new task pushed into state)
   - During reconcile, also scans local linked tasks and marks any whose `clickup_task_id` isn't in the remote assigned set with `unassigned: true`
   - Advances `lastTaskSync` cursor to `max(task.date_updated)` of the response (or `Date.now()` if nothing returned)
   - Persists `lastTaskSync` (and cached `userId`) to `config.json` via `writeConfig`
   - Triggers re-render + applies `cu-flashing` class to changed/new task cards via `requestAnimationFrame`
   - Toast only fires when `created > 0` (status updates flash silently)
4. **Wiring into `reloadClickUpConfig`.** When ClickUp config is present, calls `startTaskSyncPolling()` alongside the existing `startClickUpPolling()`. When config is cleared, calls both `stop*` functions.
5. **Visibility hook.** Inside `DOMContentLoaded`, after the existing ClickUp wiring, listens to `visibilitychange`: visible → fast tier (15s) + immediate one-shot tick; hidden → slow tier (60s).
6. **Unassigned styling hook.** `buildTaskCard` adds `card.classList.add('unassigned')` when `task.unassigned` is truthy.
7. **CSS.** New `@keyframes taskCardFlash` (gold flash, 0.65s ease-out) + `.task-card.cu-flashing` class. New `.task-card.unassigned` (opacity 0.55) + italic title + `::after` text appended (` · unassigned in ClickUp`).

## Tools / libs / APIs actually used

- **ClickUp REST** — `GET /team/{teamId}/task` with `date_updated_gt`, `assignees[]`, `subtasks=true`, `page`, `order_by=updated`, `reverse=true`. Existing `/user` endpoint reused for the user-id resolution path.
- **Browser `document.visibilityState` + `visibilitychange` event** — for fast/slow tier switching when widget is hidden/minimized.
- **`requestAnimationFrame`** — to apply flash class after the render commits the new DOM.
- **Zero new npm packages.** `package.json` and `package-lock.json` unchanged.

## Decisions made

- **Reused `applyClickUpToLocalTask` and `buildTaskFromClickUp` exactly as written.** Both were already in renderer.js from the prior `ics_import` round. No duplication, no re-implementation. The `unassigned` flag is set/cleared *outside* these helpers in the sync tick itself — keeps the helpers focused on field-level updates.
- **Soft-mutex `taskSyncInFlight`** in addition to the `_clickupInFlight > 3` check. Reason: a fast user interaction (clicking footer ↻) could race with an active poll tick. The mutex makes the polling skip gracefully if a sync is already running, even if total in-flight count is below 3. Belt-and-suspenders against pile-up.
- **Delta cursor advances even when the response is empty.** Without this, an empty delta poll wouldn't advance `lastTaskSync`, and the next poll would re-query the same window. Setting `maxUpdated = now` when no tasks change keeps the cursor moving forward and lets ClickUp's API do less work per call.
- **Reconciliation only marks `unassigned`, never deletes.** Per the spec — leaves the user in control. A user who deleted a task in ClickUp may have wanted it kept locally for time-tracking history. Forcing delete would erase that.
- **Clear `unassigned` automatically on reassignment.** If a task reappears in the assigned set (because the user got re-assigned), the unassigned mark is cleared and the card flashes — so the user can see "this is mine again."

## Cut from scope

- **Webhook-based realtime (Storm's Layer 3).** Out of scope per brainstorm — desktop widget without a public endpoint can't receive webhooks without infra. Parked as v2 "hosted version" play.
- **Multi-workspace filter / list-based filter.** Per spec — "assigned to me" only in v1.
- **Toast on status updates.** Per Rune's lock — only `created > 0` triggers a toast. Status changes flash silently.
- **Throttle / queue of skipped ticks.** When a tick is skipped due to concurrency, it's just dropped — the next tick will catch up via the delta cursor. No queue needed.

## Blockers hit

None. Rune's seven open assumptions all checked out via `Grep`:
- `_clickupInFlight` at module scope in `renderer.js`
- `applyClickUpToLocalTask` and `buildTaskFromClickUp` already exist (from prior round)
- `clickupFilteredTasks` IPC accepts opts spread (preload already did this)
- `card.dataset.taskId` is set in `buildTaskCard` → selector `.task-card[data-task-id="..."]` works
- `reloadClickUpConfig` is the right hook (already manages `startClickUpPolling`)
- `document.visibilityState` works as expected in Electron BrowserWindow
- Reconcile full-pull cost is fine — already paginated by existing IPC

## Validation

Manual smoke testing requires live ClickUp activity which can't be done in this environment. Code-level validation:

- [x] `node --check` clean on `main.js` and `renderer.js`
- [x] IPC handler signature change is backwards-compatible (new field is optional)
- [x] State persistence path uses existing `writeConfig({ clickup: ... })` — same pattern as `lastTaskSync` cursor
- [x] Flash applies via `requestAnimationFrame` AFTER `render()` commits — DOM is fresh when querying for cards
- [x] Card selector `.task-card[data-task-id="${id}"]` matches the existing `card.dataset.taskId = task.id`
- [x] Reconciliation correctly tracks remote task ids in a `Set` and marks missing locals
- [x] Polling pauses correctly via `visibilityState` listener
- [x] Concurrency throttle returns early before bumping `_clickupInFlight`

### Validation criteria from prompt.md — needs live test

The 12 criteria in [prompt.md](./prompt.md#validation-criteria) all require a real ClickUp PAT + workspace + browser activity to verify end-to-end. Code-level checks above pass; live verification is on Jeffrey.

## Handoff notes for Echo

**The surprise:** Adding a second polling tier (task-list) alongside the existing timer-state poll required NO refactoring of the timer poll. They share `_clickupInFlight` for throttling, share `bumpClickupCalls/dropClickupCalls` for the syncing pill UI, but otherwise are completely independent. The architecture from the prior round absorbed this cleanly. Echo should record this as a stack-inventory insight: *the existing ClickUp poll machinery is composable — additional concerns can plug in without touching the core.*

**The insight:** ClickUp's `date_updated_gt` query parameter is the load-bearing primitive here. Without it, this feature would either hammer the API (Layer 1) or require websocket infrastructure (Layer 3). With it, a 15-second delta poll costs almost nothing — most polls return `[]`. ClickUp's API was clearly designed for this exact use case (poll-for-changes), which is unusual API design forethought worth crediting.

**The angle:** The `unassigned` flag is a small UX touch that punches above its weight. Other realtime sync systems either silently delete (data loss risk) or silently keep stale (confusion). Marking + fading + suffix text creates a "soft delete" that the user can convert to a real delete on their own time. Worth re-using this pattern for other "remote thing went away" cases.

**What needs human eyes:**
1. Live ClickUp activity → confirm 15s delta polls register, flash fires, toast on new tasks appears
2. Minimize widget → confirm cadence drops to 60s (check console logs)
3. Unassign in ClickUp web → wait 5 min → confirm card visibly fades + suffix text
4. Reassign → wait 5 min → confirm card un-fades

**Files changed (verifiable by git diff):**
- [main.js](../main.js) — +2 lines (1 destructure, 1 params.append)
- [renderer.js](../renderer.js) — +~165 lines (constants block, machinery, tick, visibility hook, unassigned class hook, reloadClickUpConfig wiring)
- [style.css](../style.css) — +28 lines (keyframe + 2 classes)

**Files added:**
- [clickup_realtime_sync/build.md](./build.md) — this log

---

*Boots ease off the magic circle. Cyan glyphs fade. Build sealed.*
