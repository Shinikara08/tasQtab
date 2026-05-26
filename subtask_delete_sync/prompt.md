# Prompt — Subtask Delete Sync (ClickUp → TasQ Tab)

**Carved:** 2026-05-26
**From:** [brainstorm.md](./brainstorm.md) — chosen path: **Layer 4** (reconcile-only orphan-subtask cleanup, all three refresh paths, hard delete, timer stop on splice)

---

## Builder Type

**Forge variant:** Code
**Why:** Surgical edits to `renderer.js` only. No new IPC, no HTML/CSS, no deps. Mirrors the parent-delete pattern shipped in `clickup_realtime_sync` v1.29.

---

## Goal (Definition of Done)

When the user deletes a subtask in ClickUp's web UI, TasQ Tab removes the corresponding local subtask within:
- **~30 seconds** via the realtime sync's reconcile tick (which already fires every 30s since v1.29), OR
- **Instantly** when the user clicks the footer ↻ or the per-task ↻

The local subtask is hard-deleted (spliced from `parentTask.subtasks`) — not archived (no archive UI for subtasks). If a timer was actively running on the deleted subtask, it's stopped first. Manual subtasks (those without `clickup_task_id`, added via the "+ New task" form) are NEVER touched — they're invisible to sync. Parent task data (timer_seconds, status, due_date, other subtasks) is preserved.

The build is complete when:
- Deleting a subtask in app.clickup.com → within 30s, console logs `[ClickUp] removed orphaned subtask: <id> <title>` and the row disappears from the local card
- Clicking footer ↻ immediately after a deletion → the row disappears in the next render
- A linked parent task with an active timer on a now-deleted subtask → timer stops cleanly, no orphan `state.activeTimer` reference left behind
- A parent task with a mix of linked and manual subtasks → only the linked-and-now-gone subtask is removed; the manual one survives
- A delta poll that returns a parent with an incomplete subtasks array → **does not** remove anything (only reconcile mode triggers cleanup)

---

## The Prompt

You are editing the existing Electron desktop widget **TasQ Tab**. Vanilla JavaScript, strict CSP, no new dependencies. Match existing code style.

### Files you will modify

**`renderer.js` only.** Three locations:
1. New helper `removeOrphanedSubtasks(localTask, remoteSubtasks)` — placed next to `applyClickUpToLocalTask` and `buildTaskFromClickUp`
2. Modify `applyClickUpToLocalTask` signature to accept an `opts` object with `removeOrphanSubtasks: boolean`
3. Wire the new flag into `tickTaskSync` (reconcile branch only) and `refreshFromClickUp` (always true) and add a direct call in `refreshSingleTaskFromClickUp`

No changes to `main.js`, `preload.js`, `index.html`, or `style.css`.

### File-by-file specification

#### 1. New helper — `removeOrphanedSubtasks(localTask, remoteSubtasks)`

Place this function immediately before `applyClickUpToLocalTask` (around line ~800 in current renderer.js, just before that function). It walks local subtasks in reverse and splices any whose `clickup_task_id` is no longer present in the remote subtasks array. Skips manual subtasks (no `clickup_task_id`). Stops active timer if running on the doomed subtask.

```js
// Remove local subtasks whose ClickUp counterpart no longer exists in the
// remote response. Only call this when you trust `remoteSubtasks` to be the
// COMPLETE list (i.e. a full pull / reconcile / single-task fetch). Never
// call from a delta poll — delta responses may have partial subtask data
// and we'd incorrectly wipe local subtasks.
//
// Returns the count of orphans removed.
function removeOrphanedSubtasks(localTask, remoteSubtasks) {
  if (!Array.isArray(remoteSubtasks)) return 0;
  const remoteIds = new Set(remoteSubtasks.map(s => String(s.id)));
  let removed = 0;
  // Walk in reverse so splice indices stay valid.
  for (let i = localTask.subtasks.length - 1; i >= 0; i--) {
    const sub = localTask.subtasks[i];
    if (!sub.clickup_task_id) continue;              // manual subtask — untouched
    if (remoteIds.has(String(sub.clickup_task_id))) continue; // still in ClickUp
    // Orphan: deleted in ClickUp. Stop any active timer on it before splicing.
    if (state.activeTimer && state.activeTimer.subtaskId === sub.id) {
      console.log('[ClickUp] stopping timer on orphaned subtask before delete:', sub.clickup_task_id);
      state.activeTimer = null;
    }
    console.log('[ClickUp] removed orphaned subtask:', sub.clickup_task_id, '·', sub.title);
    localTask.subtasks.splice(i, 1);
    removed++;
  }
  return removed;
}
```

#### 2. Modify `applyClickUpToLocalTask(localTask, remote)`

Add an optional third parameter `opts` so callers can opt into orphan cleanup. Default behavior unchanged (no cleanup) — every existing call site that doesn't pass opts works exactly as before.

**Find** the current signature and end of the function:

```js
function applyClickUpToLocalTask(localTask, remote) {
  let changed = 0;
  // ... existing field updates (status, name, due_date, subtask updates) ...
  return changed;
}
```

**Change to:**

```js
function applyClickUpToLocalTask(localTask, remote, opts) {
  opts = opts || {};
  let changed = 0;
  // ... existing field updates (status, name, due_date, subtask updates) — UNCHANGED ...

  // NEW: optional orphan-subtask cleanup. Only when the caller signals that
  // `remote.subtasks` is a complete, trusted list (reconcile / manual refresh).
  if (opts.removeOrphanSubtasks) {
    changed += removeOrphanedSubtasks(localTask, remote.subtasks);
  }

  return changed;
}
```

Important: the existing update-subtasks loop inside `applyClickUpToLocalTask` (the one that walks `remote.subtasks` to update name/status of existing local subtasks) **stays exactly as it is**. The new orphan-removal is purely additive.

#### 3. Pass `removeOrphanSubtasks` from the three callers

##### 3a. `tickTaskSync` — reconcile branch only

In the parent-pass loop inside `tickTaskSync`, find this call:

```js
const changed = applyClickUpToLocalTask(existing, r);
```

**Change to:**

```js
const changed = applyClickUpToLocalTask(existing, r, { removeOrphanSubtasks: mode === 'reconcile' });
```

The variable `mode` is already in scope from the earlier `const mode = (stale || dueReconcile) ? 'reconcile' : 'delta';` line. Only reconcile ticks trigger cleanup; delta polls do not.

##### 3b. `refreshFromClickUp` (manual ↻ in footer)

This function does a full pull every time — always safe to cleanup. Find the parent-pass call:

```js
const changed = applyClickUpToLocalTask(existing, r);
```

**Change to:**

```js
const changed = applyClickUpToLocalTask(existing, r, { removeOrphanSubtasks: true });
```

##### 3c. `refreshSingleTaskFromClickUp` (per-task ↻)

This function fetches a single task via the `clickupTask` IPC and has its OWN inline subtask-update logic — it doesn't call `applyClickUpToLocalTask`. So it needs a direct call to `removeOrphanedSubtasks` after its update loop.

**Find** the subtask-update block (around line ~1900 in current renderer.js):

```js
if (Array.isArray(remote.subtasks)) {
  const remoteById = new Map(remote.subtasks.map(s => [String(s.id), s]));
  for (const sub of t.subtasks) {
    if (!sub.clickup_task_id) continue;
    const r = remoteById.get(String(sub.clickup_task_id));
    if (!r) continue;
    const subStatus = clickupStatusToTasq(r.status);
    if (subStatus && sub.status !== subStatus) { sub.status = subStatus; changed++; }
    if (r.name && sub.title !== r.name) { sub.title = r.name; changed++; }
  }
}
```

**Add** a call to the orphan helper immediately after this block:

```js
// Cleanup: remove local subtasks that no longer exist in ClickUp.
const orphans = removeOrphanedSubtasks(t, remote.subtasks);
changed += orphans;
```

#### 4. No changes elsewhere

`buildTaskFromClickUp` does not need changes — it's only called when a parent is brand new (no existing subtasks to orphan).

`main.js`, `preload.js`, `index.html`, `style.css` — untouched.

---

## Dependencies

- **APIs:** None new.
- **Libraries / packages:** None new.
- **Secrets / accounts:** None.
- **Environment:** No change.

---

## Output Artifact Spec

### Modified files

- [renderer.js](../renderer.js) — net **+~30 lines**:
  - New `removeOrphanedSubtasks` helper (~22 lines including comments)
  - 1-line signature change on `applyClickUpToLocalTask` (+ 3-line opts handling + cleanup call)
  - 1-line change in `tickTaskSync` parent-pass (add opts arg)
  - 1-line change in `refreshFromClickUp` parent-pass (add opts arg)
  - 2-line addition in `refreshSingleTaskFromClickUp` after its inline subtask-update block

### No new files

This is a small additive bug fix to existing code paths.

---

## Validation Criteria

- [ ] **Boot clean:** `node --check renderer.js` passes; `npm start` boots without errors.
- [ ] **Delta poll does NOT remove subtasks:** delta-mode ticks call `applyClickUpToLocalTask` with `removeOrphanSubtasks: false`. Verify by tracing console — only `reconcile` ticks print `removed orphaned subtask` lines.
- [ ] **Reconcile detects deletion:** delete a subtask in ClickUp web. Within ~30s, the next reconcile tick prints `[ClickUp] removed orphaned subtask: <id> · <title>` to the console, and the row disappears from the local card on next render.
- [ ] **Manual ↻ detects deletion instantly:** delete a subtask in ClickUp web, click footer ↻ immediately. The orphan is removed before the toast fires.
- [ ] **Per-task ↻ detects deletion:** delete a subtask in ClickUp web, click ↻ on the parent's task card. The orphan is removed, toast shows the updated field count.
- [ ] **Timer stops cleanly:** start a timer on a linked subtask; delete that subtask in ClickUp web; wait for reconcile. Console shows the "stopping timer on orphaned subtask before delete" line. `state.activeTimer` is null after.
- [ ] **Manual subtasks survive:** add a manual subtask (no ClickUp link) to a linked parent. Trigger a refresh. The manual subtask is still there.
- [ ] **Parent's other subtasks survive:** parent has 3 linked subtasks + 1 manual. Delete one linked in ClickUp. After sync: 2 linked + 1 manual remain.
- [ ] **No duplicate behavior:** delete + recreate a subtask with the same name in ClickUp (will get a new clickup_task_id). On reconcile, the old one is removed (orphan), the new one is added (via Pass 2 in tickTaskSync).
- [ ] **No unintended parent deletion:** when only a subtask is deleted, the parent is NOT marked `deleted_at` or otherwise harmed.

---

## Open Assumptions (Forge to confirm)

1. **`state.activeTimer.subtaskId` is the field name** — confirm by grepping. The active-timer state object has `taskId` and `subtaskId` keys (per the earlier active-timer code from the timer-tracking work).
2. **`applyClickUpToLocalTask` has no other callers** beyond `tickTaskSync` parent-pass and `refreshFromClickUp` parent-pass — confirm with grep. If there's a third caller, decide whether to add opts there too.
3. **`refreshSingleTaskFromClickUp` uses `remote.subtasks` directly** (the flattened shape from the `clickupTask` IPC, NOT the nested `r.status.status` shape) — verify the existing subtask-update loop's pattern. The orphan helper uses `String(s.id)` which works for both shapes.
4. **`mode` variable is in scope** at the parent-pass loop in `tickTaskSync` — confirm by reading the function. (It's declared near the top of the try block.)
5. **No persistence concerns** — orphan subtasks are spliced from in-memory `state.data.tasks` then the existing `saveToDisk()` call elsewhere in the sync persists the change. No new write logic needed.
6. **No render concerns** — existing `render()` call at the end of the sync flow re-renders task cards from `state.data.tasks` with current subtasks. No new render trigger needed.

---

*The rune is carved. The cyan is set. Forge will see the marks.*
