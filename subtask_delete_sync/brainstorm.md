# Brainstorm — Subtask Delete Sync

**Date:** 2026-05-26
**Origin:** Jeffrey deleted a subtask in ClickUp web. The realtime sync DOESN'T propagate it — local copy stays. Manual ↻ also doesn't remove it. Parent-task deletion sync (1.29) works, but subtask deletion is invisible to the current code paths. He shared a payload that turned out to be the sidebar hierarchy fetch, not the delete operation — but we don't need a delete API listener; we can detect deletion purely from data we already pull.

---

## Problem

The realtime / reconcile / manual-refresh paths (built in `clickup_realtime_sync` v1.29) catch parent task deletions by walking local linked tasks against a set of remote IDs. But they don't catch subtask deletions because:

- `applyClickUpToLocalTask` walks `remote.subtasks[]` to UPDATE existing local subtasks (`localSub.clickup_task_id` matches one in remote)
- It never REMOVES local subtasks whose `clickup_task_id` is NOT in the remote subtasks array
- So when ClickUp deletes a subtask, our code sees fewer subtasks in the response — but does nothing about the extra local one

The data we'd need is already in the response. We just don't act on it.

## Hypothesis

Add orphan-subtask cleanup to the three refresh paths. After the existing update-or-create loop over remote subtasks, walk local subtasks of each refreshed parent — any with `clickup_task_id` not in the remote's subtasks set gets removed. Three small edits, one shared helper.

---

## Four Angles

### Layer 1 — The Obvious
Add a `removeOrphanedSubtasks(localTask, remoteTask)` helper. Call it at the end of `applyClickUpToLocalTask`. Done in every code path that uses that function.

- **blue:** One change, three benefits — `applyClickUpToLocalTask` is shared by realtime sync, manual refresh, and per-task refresh. Single point of fix.
- **pink:** During DELTA polls (not reconcile), a parent task might come through without a fresh subtasks array — if so, we'd incorrectly remove all subtasks. Need to guard: only remove when `Array.isArray(remote.subtasks)` AND the array is meaningful (not empty due to a partial response).

### Layer 2 — The Shortcut
Only do the orphan cleanup during reconcile mode (full pull) — not delta. Delta polls may have incomplete subtask arrays; reconcile is guaranteed full data.

- **blue:** Safer — the only API call where we trust the subtasks array to be complete. Reconcile fires every 30s anyway (since 1.29), so subtask deletions sync within ~30s. Within the "realtime" budget.
- **pink:** 30s lag vs. instant. Manual ↻ also catches it immediately, so user has a faster path if they want it now.

### Layer 3 — The Outside-the-Box
Don't compare — instead, on reconcile, REBUILD the local subtasks array entirely from the remote response. Skip the update/match dance.

- **blue:** Simplest logic. Most consistent. Whatever ClickUp says, that's the truth.
- **pink:** Destroys local-only metadata (`timer_seconds`, `phase`, `estimate_hours`, `active_timer`). These don't exist on ClickUp's side — we'd lose them on every reconcile. Hard pass.

### Layer 4 — The Jeffrey-Specific Play
Take Layer 2 (reconcile-only cleanup) + preserve local-only metadata: when removing a local subtask whose `clickup_task_id` is gone from remote, also stop its active timer (if running) before deletion. Match the parent-deletion convention from 1.29.

Wire it into all three paths:
- `tickTaskSync` — during reconcile branch, after the parent-pass and subtask-pass, do orphan cleanup for each parent that was touched
- `refreshFromClickUp` (manual ↻) — always reconcile mode, cleanup runs unconditionally
- `refreshSingleTaskFromClickUp` (per-task ↻) — single-task fetch returns full subtasks, cleanup runs unconditionally

- **blue:** Reuses existing infrastructure. Matches the parent-deletion semantics already shipped. Same `stopTimer` discipline (1.29 already does this for parent deletion). Ships in ~30 lines.
- **pink:** Doesn't catch deletion on DELTA polls only — but reconcile catches within 30s and manual ↻ catches instantly. Acceptable trade-off.

---

## ICE Scorecard

```
IDEA: L1 — Cleanup in applyClickUpToLocalTask (every call)
Impact:     7/10 — fixes everywhere
Confidence: 5/10 — risk of delta polls wiping subtasks on partial responses
Ease:       8/10 — one function change
ICE Score:  6.7
Verdict:    Risky — needs guard logic

IDEA: L2 — Reconcile-only cleanup
Impact:     8/10 — catches deletion within 30s + instantly on manual ↻
Confidence: 9/10 — only acts when we trust the data is full
Ease:       8/10 — small additive logic in the reconcile branch
ICE Score:  8.3
Verdict:    Build (basis for L4)

IDEA: L3 — Rebuild local subtasks from remote
Impact:     4/10 — loses local metadata
Confidence: 2/10 — clearly wrong path
Ease:       9/10 — trivial to write
ICE Score:  5.0
Verdict:    Park it (destroys data)

IDEA: L4 — Reconcile-only + timer cleanup + all 3 paths
Impact:     9/10 — covers all paths, matches existing parent-deletion convention
Confidence: 9/10 — exact mirror of 1.29 parent-delete logic
Ease:       8/10 — ~30 lines across three call sites
ICE Score:  8.7
Verdict:    Build now — this is the path
```

---

## Chosen Path

**Layer 4.** Reconcile-only orphan-subtask cleanup, applied in all three refresh paths (`tickTaskSync` reconcile branch, `refreshFromClickUp`, `refreshSingleTaskFromClickUp`). Stops any active timer on the orphaned subtask before removing it. Mirrors the parent-deletion semantics already shipped in 1.29.

## Suggested Builder Type

**Code (Forge → Claude Code).** Surgical edits to existing renderer.js. No new IPC, no new deps. Rune confirms.

## Files in Scope

- `renderer.js` only — three functions get small additions
- No HTML, CSS, IPC, or main.js changes

## Open Questions for Rune

1. **Cleanup helper signature.** Should it be a standalone `removeOrphanedSubtasks(localTask, remoteTask)` or inline? Storm leans `standalone` so all three call sites share one definition.
2. **Subtask reconcile in delta polls?** L2/L4 says NO — only reconcile mode. Confirm or extend to delta. Storm leans `reconcile-only` (safer).
3. **Hard delete vs soft delete for subtasks?** Parent deletion uses soft-delete (move to archive via `deleted_at`). Subtasks don't have an archive UI today. Storm leans `hard delete` for subtasks — splice from `parentTask.subtasks` array. If user wanted the time-tracking history preserved they'd have it on the parent.
4. **Toast on subtask deletion?** Could be noisy if many subtasks delete at once. Storm leans `silent` — count in console only. Parent deletion toasts; subtask deletion is quieter.
5. **What about a local subtask with no `clickup_task_id`?** That's a manual subtask the user added. Leave it alone — never touched by sync. Confirm.

## Out of Scope (v2 candidates)

- Soft-delete subtasks to a per-task archive (would need new UI)
- Detect subtasks that were moved from one parent to another in ClickUp (currently treated as delete+add)

---

*Sealed by Storm. Ready for Rune.*
