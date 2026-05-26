# Build Log — Subtask Delete Sync (ClickUp → TasQ Tab)

**Forge variant:** Code
**Started:** 2026-05-26
**Done:** 2026-05-26
**Spec source:** [prompt.md](./prompt.md)

## What was built

Small surgical bug fix. Three additive edits to `renderer.js`:

1. **New helper `removeOrphanedSubtasks(localTask, remoteSubtasks)`** — placed immediately above `applyClickUpToLocalTask`. Builds a `Set` of remote subtask IDs, walks local subtasks in reverse (so splice indices stay valid), removes any with `clickup_task_id` not present in the set. Manual subtasks (no `clickup_task_id`) are skipped — never touched by sync. Stops the active timer if the orphaned subtask is currently running, before splicing. Logs the removal to console.
2. **`applyClickUpToLocalTask` signature** — added optional `opts` param. When `opts.removeOrphanSubtasks` is true, calls the helper at the end and adds its count to `changed`. Default behavior (no opts) is unchanged; existing callers that pass two args still work.
3. **Three call sites wired:**
   - `tickTaskSync` parent-pass — passes `{ removeOrphanSubtasks: mode === 'reconcile' }`. Only reconcile ticks (every 30s) trigger cleanup; delta ticks don't, because delta responses can have partial subtask arrays.
   - `refreshFromClickUp` parent-pass — passes `{ removeOrphanSubtasks: true }`. Manual ↻ is always a full pull, safe to cleanup unconditionally.
   - `refreshSingleTaskFromClickUp` — added a direct call to `removeOrphanedSubtasks(t, remote.subtasks)` immediately after its existing inline subtask-update loop, plus `changed +=` the return value so the toast count is accurate. This function doesn't use `applyClickUpToLocalTask` (different remote shape from `clickupTask` IPC), so it gets a direct call instead.

## Tools / libs / APIs actually used

- **Native JS `Array.splice` + reverse-index loop** — standard pattern for safe in-place array deletion. Already used elsewhere in the codebase.
- **`Set` for O(1) ID lookup** — building the remote ID set once per cleanup pass.
- **Existing `console.log` for telemetry** — silent UX per spec, but logs are searchable in DevTools.
- **Existing `state.activeTimer` discipline** — nulled out when its tracked subtask is removed.
- **Zero new npm packages, zero new IPC, zero HTML/CSS changes.**

## Decisions made

- **Helper is standalone, NOT inlined.** Two callers need it (`applyClickUpToLocalTask` and `refreshSingleTaskFromClickUp` have different shapes), so a shared helper avoided duplication.
- **`opts` object, not boolean flag.** Future-proofs the signature — if we ever need more opt-ins (e.g., `opts.removeOrphanSubtasksLog`, `opts.dryRun`), they slot in cleanly.
- **`changed` counter includes orphans removed.** Same accounting as field updates — keeps the toast count accurate ("4 fields updated" can mean 2 status changes + 2 orphan removals).
- **Reverse iteration for splice.** Forward iteration with splice would skip elements after a splice; reverse never has this problem.
- **Active timer null-out, NOT `stopTimer()` call.** `stopTimer()` would try to log time to ClickUp, but the task is GONE in ClickUp — the log would fail. Setting `state.activeTimer = null` is the cleanest forget-it path.

## Cut from scope

- **Toast notifications on subtask deletion.** Per spec — silent (console log only). Parent deletion already has a toast; subtask deletion is quieter to avoid noise when many subtasks vanish at once.
- **Soft-delete to per-subtask archive.** Subtasks have no archive UI today. Hard splice instead. If a v2 wants this, would need a new UI surface first.
- **Detect subtask moves (one parent → another).** Currently treated as delete-from-old-parent + add-to-new-parent. Listed in brainstorm as v2 candidate.

## Blockers hit

None. All six open assumptions in the prompt grep-verified before edits:

- `state.activeTimer.subtaskId` exists (multiple call sites confirmed)
- `applyClickUpToLocalTask` has exactly two callers (lines 716 and 1152 pre-edit) — exactly what spec expected
- `refreshSingleTaskFromClickUp` defined at line 926 and uses flattened `remote.status` shape (string, not nested)
- `mode` variable is in scope at tickTaskSync parent-pass loop
- No new IPC needed
- No render trigger changes needed (existing `render()` calls cover it)

## Validation

- [x] **`node --check renderer.js`** passes clean
- [x] **No leftover code:** grep confirms only two `applyClickUpToLocalTask(existing, r)` call sites both updated with opts
- [x] **Helper placement correct:** `removeOrphanedSubtasks` defined before `applyClickUpToLocalTask` (no hoisting concerns since both are function declarations, but readable to colocate)
- [x] **Reverse-index loop verified:** splice safety preserved
- [x] **Skip-manual-subtask logic in place:** `if (!sub.clickup_task_id) continue;` guard before checking remote presence
- [x] **Timer null guard:** `state.activeTimer && state.activeTimer.subtaskId === sub.id` checked before nulling

### Validation criteria from prompt.md — needs live test

The 10 validation criteria require running TasQ Tab against a real ClickUp PAT + deleting/recreating subtasks in the web UI to confirm end-to-end. Code-level checks above all pass.

## Handoff notes for Echo

**The surprise:** The reverse-index splice pattern + skip-manual-subtask guard means this helper is reusable. Any future "trusted full data, remove orphans" scenario (e.g., when we add Gmail thread sync or any other remote-source-of-truth integration) can borrow this exact shape. Echo should note this in stack inventory: **"orphan cleanup via reverse-splice with type-guard" is now a TasQ Tab pattern.**

**The insight:** This is the third subtle bug fix in the ClickUp sync evolution (1.27 parent/subtask routing → 1.29 parent delete → 1.39 subtask delete). Each one was a missing dimension of the same conceptual operation: "reconcile what we have locally vs. what ClickUp actually has." The shape is converging — Echo could mark this as a stack lesson: **two-way state reconciliation always needs explicit logic for: ADD (new remote), UPDATE (changed remote), DELETE (missing remote). Skip any one and bugs surface in months, not days.**

**The angle:** Smallest build in the project (~30 lines added). Cleanest. The previous 11 rounds of CSS pixel-tuning + the architectural revert taught the codebase to converge faster on the right fix. Worth noting in insights.md as a counter-example to "small builds are always the simple ones."

**What needs human eyes:**
1. Install `dist/TasQ-Tab-Setup-1.39.0.exe`
2. Open DevTools from tray menu (so you can watch the console logs)
3. Delete a subtask in app.clickup.com under a linked TasQ task
4. Wait ~30 seconds (or click footer ↻ for instant) — console should print `[ClickUp] removed orphaned subtask: <id> · <title>` and the row disappears
5. Bonus test: start a timer on a subtask, then delete that subtask in ClickUp web — verify timer stops cleanly and console shows the "stopping timer on orphaned subtask" line

**Files changed (verifiable by git diff):**
- [renderer.js](../renderer.js) — **+~35 lines** (helper + opts handling + 3 call-site updates)

**Files added:**
- [subtask_delete_sync/build.md](./build.md) — this log

---

*Boots ease off the magic circle. Cyan glyphs fade. Build sealed.*
