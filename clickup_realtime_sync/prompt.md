# Prompt — TasQ Tab ClickUp Realtime Task Sync

**Carved:** 2026-05-26
**From:** [brainstorm.md](./brainstorm.md) — chosen path: **Layer 4** (delta polling via ClickUp `date_updated_gt`, separate adaptive timer, persisted `lastTaskSync`, 5-min reconciliation, pause-on-hidden, gold flash on changed cards, manual ↻ stays as override)

---

## Builder Type

**Forge variant:** Code
**Why:** Direct edits to the existing Electron app. Same shape as the prior `ics_import` work — no new repo, no dependencies, no framework.

---

## Goal (Definition of Done)

After install, TasQ Tab pulls task changes from ClickUp automatically without the user clicking ↻. A task added in app.clickup.com (assigned to the authenticated user) appears in TasQ Tab within ~15 seconds while the widget is visible, within ~60 seconds when minimized. A task status changed in ClickUp's web UI updates the local card within the same window, with a brief gold flash drawing the user's eye. A task unassigned from the user in ClickUp fades visually in TasQ Tab (kept, not deleted) within 5 minutes (the reconciliation cadence). The manual footer ↻ button still works and forces an immediate sync. The polling pauses (slow tier) when the widget is hidden, resumes (fast tier) on visible, and never exceeds 3 concurrent ClickUp API calls.

The build is complete when:
- `npm start` boots without errors and renders normally
- Console shows `[ClickUp] task sync poll → delta` (or `→ reconcile`) every ~15s while visible
- Adding a task in ClickUp web → it appears in TasQ within 15s, with a gold flash
- Changing a task's status in ClickUp web → local card updates + flashes within 15s
- Unassigning a task in ClickUp web → within 5 min, local card visibly fades and gets `unassigned: true`
- Minimizing the widget → polling drops to 60s cadence
- Manual ↻ button still works and still shows toast as before

---

## The Prompt

You are editing the existing Electron desktop widget **TasQ Tab**. Vanilla JavaScript with strict CSP. No frameworks, no new dependencies. Match existing code style (2-space indent, single quotes, semicolons, `function` over arrow where surrounding code uses `function`).

### Files you will modify

1. **`main.js`** — Extend the `clickup:filteredTasks` IPC handler to accept `dateUpdatedGt`.
2. **`preload.js`** — No new methods needed (the existing `clickupFilteredTasks` already passes `opts` through; the new field flows automatically).
3. **`renderer.js`** — Add the task-sync polling machinery; persist `lastTaskSync`; visibility hook; flash-on-change; unassigned marking.
4. **`style.css`** — Add `.task-card.cu-flashing` keyframe + `.task-card.unassigned` fade.

### File-by-file specification

#### 1. `main.js` — extend `clickup:filteredTasks`

Locate the existing IPC handler (added in the prior `ics_import` work):

```js
ipcMain.handle('clickup:filteredTasks', async (_e, { token, teamId, assigneeId, includeClosed, maxPages }) => {
```

Add a new field `dateUpdatedGt` to the destructure and to the query params:

```js
ipcMain.handle('clickup:filteredTasks', async (_e, { token, teamId, assigneeId, includeClosed, maxPages, dateUpdatedGt }) => {
  // ... existing code ...
  // Inside the per-page loop, after `if (assigneeId) params.append(...)`:
  if (dateUpdatedGt) params.append('date_updated_gt', String(dateUpdatedGt));
```

No other changes to `main.js`.

#### 2. `preload.js`

No changes needed. The existing `clickupFilteredTasks: (token, teamId, opts) => ipcRenderer.invoke('clickup:filteredTasks', { token, teamId, ...(opts || {}) })` passes `opts.dateUpdatedGt` through automatically.

#### 3. `renderer.js` — the polling machinery

##### 3a. Constants + state

Near the existing ClickUp poll constants (`CLICKUP_POLL_FAST_MS`, `CLICKUP_POLL_IDLE_MS`), add:

```js
const TASK_SYNC_VISIBLE_MS = 15000;   // 15s while widget is visible
const TASK_SYNC_HIDDEN_MS  = 60000;   // 60s when minimized/hidden
const TASK_RECONCILE_MS    = 5 * 60 * 1000; // full-pull reconciliation every 5 min
const TASK_STALE_BOOT_MS   = 24 * 60 * 60 * 1000; // if lastTaskSync >24h old, full pull
const TASK_SYNC_MAX_IN_FLIGHT = 3;    // skip tick if concurrent ClickUp calls exceed this

let taskSyncInterval = null;
let taskSyncRateMs = null;
let lastReconcileMs = 0;
let taskSyncInFlight = false; // soft-mutex so two ticks don't overlap
```

##### 3b. Persistent `lastTaskSync`

Lives on `state.clickupConfig.lastTaskSync` (already a config object loaded by `reloadClickUpConfig`). Read it as `state.clickupConfig && state.clickupConfig.lastTaskSync`. Persist via `window.api.writeConfig({ clickup: state.clickupConfig })` after each successful poll that advances the cursor.

##### 3c. Poll rate control

Mirror the existing `setClickUpPollRate` pattern:

```js
function setTaskSyncRate(intervalMs) {
  if (taskSyncRateMs === intervalMs && taskSyncInterval) return;
  if (taskSyncInterval) { clearInterval(taskSyncInterval); taskSyncInterval = null; }
  taskSyncRateMs = intervalMs;
  taskSyncInterval = setInterval(() => tickTaskSync().catch((e) => console.error('[ClickUp] task sync tick failed:', e)), intervalMs);
}

function startTaskSyncPolling() {
  if (taskSyncInterval) return;
  // Initial tick after a short delay so boot settles first.
  setTimeout(() => tickTaskSync().catch(() => {}), 3000);
  const rate = document.visibilityState === 'hidden' ? TASK_SYNC_HIDDEN_MS : TASK_SYNC_VISIBLE_MS;
  setTaskSyncRate(rate);
}

function stopTaskSyncPolling() {
  if (taskSyncInterval) { clearInterval(taskSyncInterval); taskSyncInterval = null; }
  taskSyncRateMs = null;
}
```

Wire into `reloadClickUpConfig` — when config has token + teamId, call `startTaskSyncPolling()` alongside the existing `startClickUpPolling()`. When config is cleared, call `stopTaskSyncPolling()`.

##### 3d. The actual tick

```js
async function tickTaskSync() {
  const cfg = state.clickupConfig;
  if (!cfg || !cfg.token || !cfg.teamId) return;
  if (taskSyncInFlight) return; // don't pile up
  if (_clickupInFlight > TASK_SYNC_MAX_IN_FLIGHT) {
    console.log('[ClickUp] task sync tick skipped — too many in-flight calls');
    return;
  }

  // Need userId; resolve and cache once (same as refreshFromClickUp).
  let userId = cfg.userId;
  if (!userId) {
    const ures = await window.api.clickupUser(cfg.token);
    if (!ures.ok || !ures.user) return;
    userId = ures.user.id;
    state.clickupConfig = { ...cfg, userId };
    await window.api.writeConfig({ clickup: state.clickupConfig });
  }

  taskSyncInFlight = true;
  bumpClickupCalls();
  try {
    const now = Date.now();
    const lastSync = (state.clickupConfig && state.clickupConfig.lastTaskSync) || 0;
    const stale = !lastSync || (now - lastSync) > TASK_STALE_BOOT_MS;
    const dueReconcile = (now - lastReconcileMs) >= TASK_RECONCILE_MS;
    const mode = (stale || dueReconcile) ? 'reconcile' : 'delta';

    const opts = { assigneeId: userId };
    if (mode === 'delta') opts.dateUpdatedGt = lastSync;
    // else: full pull (no dateUpdatedGt)

    console.log(`[ClickUp] task sync poll → ${mode}${mode === 'delta' ? ` (since ${new Date(lastSync).toISOString()})` : ''}`);

    const res = await window.api.clickupFilteredTasks(cfg.token, cfg.teamId, opts);
    if (!res.ok) {
      console.warn('[ClickUp] task sync poll failed:', res.error);
      return;
    }
    const remoteTasks = res.tasks || [];

    // Apply: update existing local tasks, create new ones, track changed task ids for flash.
    const localByCuId = new Map();
    for (const t of state.data.tasks) {
      if (t.deleted_at) continue;
      if (t.clickup_task_id) localByCuId.set(String(t.clickup_task_id), t);
    }

    let created = 0;
    let updated = 0;
    let fieldsChanged = 0;
    const flashIds = new Set();

    for (const r of remoteTasks) {
      const existing = localByCuId.get(String(r.id));
      if (existing) {
        const changed = applyClickUpToLocalTask(existing, r);
        if (changed > 0) {
          updated++;
          fieldsChanged += changed;
          flashIds.add(existing.id);
          // If it had been marked unassigned previously, clear the mark — it's back.
          if (existing.unassigned) { delete existing.unassigned; }
        }
      } else {
        const fresh = buildTaskFromClickUp(r);
        state.data.tasks.push(fresh);
        created++;
        flashIds.add(fresh.id);
      }
    }

    // Reconciliation: detect unassigned local tasks (locally linked, no longer in assigned set).
    if (mode === 'reconcile') {
      const remoteIds = new Set(remoteTasks.map(r => String(r.id)));
      for (const t of state.data.tasks) {
        if (t.deleted_at) continue;
        if (!t.clickup_task_id) continue;
        const stillAssigned = remoteIds.has(String(t.clickup_task_id));
        if (!stillAssigned && !t.unassigned) {
          t.unassigned = true;
          flashIds.add(t.id);
        }
      }
      lastReconcileMs = now;
    }

    // Advance the delta cursor based on the most recent task in the response.
    // ClickUp's task object exposes `date_updated` as a millisecond string.
    let maxUpdated = lastSync;
    for (const r of remoteTasks) {
      const ms = Number(r.date_updated);
      if (isFinite(ms) && ms > maxUpdated) maxUpdated = ms;
    }
    // If no tasks returned and we're in delta mode, still advance to now() so the
    // next delta window is fresh. If we're in reconcile mode without delta filter,
    // also advance to now() — we just observed the whole set.
    if (maxUpdated === lastSync) maxUpdated = now;
    state.clickupConfig = { ...state.clickupConfig, lastTaskSync: maxUpdated };
    await window.api.writeConfig({ clickup: state.clickupConfig });

    // Recompute parent statuses for any task whose subtasks may have shifted.
    for (const id of flashIds) recomputeParentStatus(id);

    if (created > 0 || updated > 0 || flashIds.size > 0) {
      state.pendingSave = true;
      saveToDisk();
      render();
      // Apply visual flash AFTER render (the card DOM is fresh).
      requestAnimationFrame(() => {
        for (const id of flashIds) {
          const card = document.querySelector(`.task-card[data-task-id="${id}"]`);
          if (!card) continue;
          card.classList.remove('cu-flashing');
          void card.offsetWidth; // restart animation
          card.classList.add('cu-flashing');
          // Strip the class after the animation so future flashes restart cleanly.
          setTimeout(() => card.classList.remove('cu-flashing'), 700);
        }
      });

      // Toast only for new tasks. Status updates flash silently.
      if (created > 0) {
        showToast(`+${created} new task${created !== 1 ? 's' : ''} from ClickUp`, false);
      }
    }
  } finally {
    dropClickupCalls();
    taskSyncInFlight = false;
  }
}
```

##### 3e. Visibility hook

Inside `DOMContentLoaded` (after the existing ClickUp wiring), add:

```js
document.addEventListener('visibilitychange', () => {
  if (!taskSyncInterval) return; // only matters if polling is active
  if (document.visibilityState === 'visible') {
    setTaskSyncRate(TASK_SYNC_VISIBLE_MS);
    // Immediate one-shot tick so a returning user sees fresh data.
    tickTaskSync().catch((e) => console.error('[ClickUp] visibility tick failed:', e));
  } else {
    setTaskSyncRate(TASK_SYNC_HIDDEN_MS);
  }
});
```

##### 3f. Task card data attribute

In `buildTaskCard`, ensure each card has `data-task-id="${task.id}"` (it already does via `card.dataset.taskId = task.id` — confirm). If it's `dataset.taskId` rather than `data-task-id`, the querySelector in 3d works because they're the same attribute. Confirm by grep before relying.

##### 3g. Unassigned styling hook

In `buildTaskCard`, after creating the card element, add:

```js
if (task.unassigned) card.classList.add('unassigned');
```

#### 4. `style.css` — flash + unassigned

Add at the end of the existing ClickUp/animation block:

```css
/* Brief gold flash on a task card whose ClickUp state just changed (status,
   name, due date, or newly-discovered task). Reuses the cuFlash family. */
@keyframes taskCardFlash {
  0%   { background: rgba(201, 168, 76, 0.25); box-shadow: 0 0 0 0 rgba(201, 168, 76, 0.45); }
  100% { background: transparent;              box-shadow: 0 0 0 6px rgba(201, 168, 76, 0); }
}
.task-card.cu-flashing {
  animation: taskCardFlash 0.65s ease-out;
}

/* Visual hint that a task is no longer assigned to the user in ClickUp.
   Faded, italic title. The user can decide whether to delete it. */
.task-card.unassigned {
  opacity: 0.55;
}
.task-card.unassigned .task-title {
  font-style: italic;
}
.task-card.unassigned .task-title::after {
  content: ' · unassigned in ClickUp';
  font-size: 9px;
  color: var(--text-faint);
  font-weight: 400;
  font-style: normal;
  margin-left: 4px;
}
```

---

## Dependencies

- **APIs:** None new. ClickUp REST `/team/{teamId}/task` with `date_updated_gt` query parameter (already documented; existing IPC handler just needs to pass it through).
- **Libraries / packages:** None new.
- **Secrets / accounts:** Existing ClickUp PAT (`state.clickupConfig.token`) and team id.
- **Environment:** No change. Same Node / Electron / Windows packaging.

---

## Output Artifact Spec

### Modified files

- [main.js](../main.js) — +1 destructured param + 1 query-param append (~3 lines)
- [renderer.js](../renderer.js) — +~150 lines (constants, machinery, tick, visibility hook, unassigned styling hook)
- [style.css](../style.css) — +~20 lines (one keyframe + two classes)

### Modified runtime data

- `config.json` (per-user data) — new fields:
  - `clickup.lastTaskSync`: number (epoch ms of the most recent `date_updated` we've seen)
  - `clickup.userId`: number (cached after first `/user` call, already added in prior round)

### Sample config.json shape after first sync

```json
{
  "clickup": {
    "token": "pk_...",
    "teamId": "90161635906",
    "teamName": "Boughtnex",
    "userId": 312713160,
    "lastTaskSync": 1779800000000
  }
}
```

### Task object shape change

Local task objects in `tasks.json` may now have:
- `unassigned: true` — set by reconciliation when the task's `clickup_task_id` is no longer in the user's assigned set. Cleared automatically if the task is reassigned and reappears.

---

## Validation Criteria

- [ ] **Boot clean:** `npm start` → no console errors; existing UI renders normally.
- [ ] **Polling active on launch:** within 3s of boot, console shows `[ClickUp] task sync poll → reconcile` (first poll is always reconcile because `lastTaskSync` is 0 or stale).
- [ ] **Cadence — visible:** while widget is visible, polls fire every ~15s. Confirm by counting console logs.
- [ ] **Cadence — hidden:** minimize the widget. After 1-2 cycles, cadence drops to ~60s. Restore widget → next tick fires immediately + cadence returns to 15s.
- [ ] **Discovery — new task:** create a task in ClickUp web (assigned to you). Within ~15s, it appears in TasQ Tab with a gold flash + toast `+1 new task from ClickUp`.
- [ ] **Update — status change:** change a task's status in ClickUp web. Within ~15s, the local card's status updates + brief gold flash. No toast (status-only updates don't toast).
- [ ] **Reconciliation — unassignment:** unassign yourself from a task in ClickUp web. Within ~5 min (one reconcile cycle), the local card visibly fades + shows `· unassigned in ClickUp` after the title.
- [ ] **Reassignment cleared:** reassign yourself to that task in ClickUp. On next reconcile, the fade clears.
- [ ] **Stale-on-boot:** stop the widget, leave for 25h+, restart. First tick is a `reconcile` (full pull), not a `delta`. Subsequent ticks are `delta`.
- [ ] **Throttle:** simulate many in-flight calls (open settings + click Test logging + Diagnose realtime + click ↻ rapidly). Console shows at least one `task sync tick skipped — too many in-flight calls`.
- [ ] **Manual ↻ unchanged:** clicking the footer ↻ button still works exactly as today (toast with stats).
- [ ] **Persistence:** `config.json` shows `clickup.lastTaskSync` advancing on each successful poll.

---

## Open Assumptions (Forge to confirm)

1. **`_clickupInFlight` is accessible:** it's declared at module scope in `renderer.js`. Forge should confirm it's visible inside `tickTaskSync` (likely yes — same scope as `refreshFromClickUp` which already reads it).
2. **`applyClickUpToLocalTask` and `buildTaskFromClickUp` helpers exist:** these were added in the prior `ics_import` round for `refreshFromClickUp`. Reuse them as-is.
3. **`clickupFilteredTasks` IPC accepts a generic opts spread:** the preload signature `(token, teamId, opts) => ipcRenderer.invoke(..., { token, teamId, ...opts })` means the `dateUpdatedGt` field flows from renderer → main without preload changes. Confirm by reading [preload.js](../preload.js).
4. **`buildTaskCard` sets `card.dataset.taskId`:** confirm by grep. The flash uses `querySelector('.task-card[data-task-id="..."]')`. If the attribute is named differently, adjust the selector.
5. **`reloadClickUpConfig` is the right hook to start/stop polling:** it already calls `startClickUpPolling()` based on config presence. Wire `startTaskSyncPolling()` / `stopTaskSyncPolling()` into the same branches.
6. **`document.visibilityState` works correctly in an Electron BrowserWindow:** standard browser behavior — when the window is minimized or hidden, `visibilityState === 'hidden'`. Confirm with a quick console log.
7. **Reconciliation full-pull cost is acceptable:** if the user has 200+ assigned tasks, the reconcile pull pages through `clickup:filteredTasks` (max 5 pages × 100 tasks). Once per 5 min = ~12/hour. Within rate limit budget. If user has 500+ tasks, increase `maxPages` accordingly.

---

*The rune is carved. The cyan is set. Forge will see the marks.*
