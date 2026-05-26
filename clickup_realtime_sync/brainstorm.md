# Brainstorm — Realtime ClickUp Task Sync

**Date:** 2026-05-26
**Origin:** Jeffrey has a manual ↻ button (footer + per-task) that pulls tasks assigned to him from ClickUp. He wants the same sync to happen automatically, continuously, in real time — tasks added or updated in ClickUp's web UI should appear in TasQ Tab without a click. Constraint: PAT auth only — no websocket. Existing reverse-sync poll runs for timer state at 5s/30s adaptive.

---

## Problem

The manual refresh works. But Jeffrey is doing the loop himself: open widget → click ↻ → see updates → close. He wants the loop closed — TasQ Tab should already know, before he looks. The widget is a glance-surface, not a click-surface.

## Hypothesis

A background polling tier specifically for the task list — separate from the existing timer-state poll — will close the loop. ClickUp's REST API supports a delta query (`date_updated_gt`) so polling stays cheap even at fast cadence. The widget never feels stale, and the API never gets hammered.

---

## Four Angles

### Layer 1 — The Obvious
Wrap `refreshFromClickUp()` in a `setInterval` that fires every 30s. Pull everything assigned to the user, dedupe by `clickup_task_id`, render.

- **blue:** Trivial. 10 lines. Reuses existing logic. Confidence high it'll work.
- **pink:** API hammer. ClickUp's PAT rate limit is 100 requests/minute/team. Pulling 100+ tasks every 30s, every minute, all day = ~120 req/hour just for task list. Add in the existing timer poll + manual refreshes + per-task ↻ clicks, you approach the ceiling. List re-renders every poll even when nothing changed = UI flicker, scroll position lost.

### Layer 2 — The Shortcut
Delta polling via ClickUp's `date_updated_gt` query parameter. Each tick: `GET /team/{teamId}/task?assignees[]={userId}&date_updated_gt={lastSyncMs}`. Response contains only tasks updated since last poll. Most polls return `[]` (1KB response, almost free).

- **blue:** Massively cheaper than naive polling. Delta-only payload. Same adaptive 5s/30s rhythm can be reused. ClickUp's API was designed for this — the parameter exists for exactly this use case.
- **pink:** Doesn't catch deletions or unassignments. Needs a reconciliation full-sync every N minutes. Needs persistent `lastSyncMs`. Stale timestamp after a week of widget-not-open = first poll could return hundreds of tasks. Need cap or "first poll = full sync" branch.

### Layer 3 — The Outside-the-Box
**ClickUp Webhooks.** Register a webhook URL with ClickUp → ClickUp POSTs to that URL within seconds whenever a task changes. Push instead of pull. True realtime, zero polling.

- **blue:** Actually realtime. No rate-limit pressure. Push-based architecture is correct for "watch for changes."
- **pink:** TasQ Tab is a desktop widget behind a residential router — no public URL. Webhook target needs: ngrok tunnel, OR a cloud relay (Vercel function + websocket back to widget), OR Jeffrey's home n8n acting as receiver and the widget polls n8n. All of these add infra dependency to what was a self-contained Electron app. Wrong tool for the shape of this project. Park as "future hosted version" play.

Alternative L3: hijack ClickUp's internal websocket (the one their web UI uses at frontdoor-prod-*). Requires cookie/session auth instead of PAT, reverse-engineering their handshake, and crossing a TOS line. Hard pass.

### Layer 4 — The Jeffrey-Specific Play
Take Layer 2 (delta polling) and tailor to TasQ Tab's existing patterns:

- **Reuse the polling infrastructure.** The current `setInterval` + `clickupPollInterval` + adaptive rate machine already exists for the timer. Add a second adaptive timer for task list, on its own rate (slower base — tasks change less frequently than timers).
- **Persist `lastTaskSync`** in `config.json` under `clickup.lastTaskSync`. Stale-on-boot detection: if more than 24h since last sync, do a full pull (no delta) for that first poll, then resume delta.
- **Reconciliation cadence:** every 5 minutes, do a full pull to catch unassignments and deletions. Compare local linked tasks against the full assigned list — if any local task's `clickup_task_id` is no longer in the assigned set, mark it `unassigned: true` (visual hint) rather than deleting.
- **Pause when minimized.** Subscribe to `document.visibilityState` — when hidden, suspend the task-sync interval. Resume on visible + immediate one-shot pull. Saves CPU + network + rate limit when widget isn't visible.
- **Visual feedback for discovered changes.** When a poll yields more than zero new/updated tasks, brief gold flash on the affected rows (CSS keyframe — reuse the existing `cuFlash` pattern). Toast on new tasks only: `+N from ClickUp`. No toast for routine status updates (would be noisy).
- **Keep the manual ↻** as a "force right now" trigger. Delta polling is the default; manual is the override.
- **Throttle ceiling.** Track in-flight ClickUp API calls. If we exceed N concurrent or M per minute, skip polls until the queue drains. Defensive.

- **blue:** Builds on infrastructure already present (`setClickUpPollRate`, `bumpClickupCalls`, `cuFlash`). No new architecture. Delta is cheap. Pause-on-hidden is one event listener. Reconciliation is one extra poll every 5 min. Ships in ~4 hours of Forge time.
- **pink:** Time-zone subtlety — `date_updated_gt` is server-side ClickUp time, not local. Need to use the response's most recent `date_updated` to advance the cursor, not `Date.now()`. ClickUp's `/team/{teamId}/task` returns up to 100 tasks per page — for delta polling this is almost never relevant, but reconciliation polls could hit it. Existing `clickupFilteredTasks` IPC already pages — reuse it.

---

## ICE Scorecard

```
IDEA: L1 — Naive interval polling
Impact:     6/10 — solves it but creates noise + API pressure
Confidence: 9/10 — trivial pattern
Ease:       9/10 — 10 lines of code
ICE Score:  8.0
Verdict:    Park it (L4 is the same shape but smarter)

IDEA: L2 — Delta polling via date_updated_gt
Impact:     8/10 — realtime-feeling without API hammer
Confidence: 8/10 — documented ClickUp parameter
Ease:       7/10 — needs delta tracking + reconciliation
ICE Score:  7.7
Verdict:    Build (L4 wraps this with Jeffrey UX)

IDEA: L3 — Webhook push
Impact:     9/10 — true realtime
Confidence: 4/10 — TasQ has no public endpoint
Ease:       2/10 — significant infra
ICE Score:  5.0
Verdict:    Park it (right shape, wrong project — desktop widget)

IDEA: L4 — Delta polling + Jeffrey-stack tailoring
Impact:     9/10 — realtime-feeling + good UX
Confidence: 8/10 — builds on existing reverse-poll infra
Ease:       7/10 — ~4hr build, no new deps
ICE Score:  8.0
Verdict:    Build now — this is the path
```

---

## Chosen Path

**Layer 4.** Delta polling via `date_updated_gt`, second adaptive interval separate from the timer poll, persisted `lastTaskSync` timestamp, reconciliation full-pull every 5 minutes, pause-on-hidden, subtle gold flash on changed rows, manual ↻ stays as the override. Webhook push stays in the cathedral as a future hosted-version play.

## Suggested Builder Type

**Code (Forge → Claude Code).** Direct edits to the existing Electron app, mirroring the `clickup_realtime` work already done in `ics_import`. No new repo, no n8n, no Next.js. Rune confirms.

## Files in Scope

- `main.js` — extend `clickup:filteredTasks` IPC to accept `dateUpdatedGt` parameter
- `preload.js` — pass the new param through
- `renderer.js` — new `taskSyncPoll` machinery, new `lastTaskSync` config persistence, visibility-pause hook, visual flash on changed rows
- `style.css` — new `.task-card.cu-flashing` keyframe (reuse `cuFlash`)
- `config.json` (runtime) — new `clickup.lastTaskSync` field

## Open Questions for Rune

1. **Polling cadence.** The timer poll uses 5s/30s adaptive. The task poll should be slower — tasks change less often than timer state. Storm leans 15s when widget is visible, 60s when hidden. Confirm or pick different numbers.
2. **Reconciliation interval.** Full-pull every 5 minutes? 10 minutes? Once per hour? Storm leans 5 min — cheap enough, covers unassignments quickly.
3. **Toast cadence.** New tasks discovered → toast. Status updated only → no toast (just gold flash on row). Both → only toast for new. Confirm.
4. **Unassigned tasks.** Reconciliation finds a local task whose `clickup_task_id` is no longer in the assigned set. Options: (a) mark `unassigned: true` and visually fade it, (b) auto-archive it, (c) leave it untouched (current behavior, but stale). Storm leans (a) — mark + fade, let user decide.
5. **Stale-on-boot.** Widget opens after a week. `lastTaskSync` is 7 days old. Delta could return hundreds. Branch: if `Date.now() - lastTaskSync > 24h` → do full pull first, then resume delta. Confirm threshold.
6. **Concurrency throttle.** If `_clickupInFlight > 3`, skip the next poll tick. Defensive against pile-up when network is slow. Reasonable?
7. **Visual flash design.** Storm proposed reusing `cuFlash` keyframe (gold flash). Should the changed task card visibly flash, the row briefly highlight, or just a small badge appear? Pick one.

## Out of Scope (v2 candidates)

- Webhook-based realtime (Layer 3) — requires hosting / tunnel infrastructure
- Multi-workspace task discovery (currently single team)
- Bidirectional sync of subtask additions (TasQ creating subtasks pushes to ClickUp)
- Project / list / folder filtering (currently "assigned to me" only)

---

*Sealed by Storm. Ready for Rune.*
