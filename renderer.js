// Tasq Tab — Widget Renderer
// Vanilla JS, loads dayjs from node_modules via require-like resolution.
// Since we use contextIsolation, we cannot require() in renderer.
// Instead we ship dayjs as a small inline implementation by loading it from disk
// via a <script> tag. To stay within CSP and keep things vanilla, we implement
// the small subset of timezone conversion we need ourselves using Intl.

// ---- Timezone formatting (no dayjs needed; Intl.DateTimeFormat handles it) ----
function formatInTimezone(dateStr, timezone) {
  // dateStr: "2026-05-13" (a calendar date, treated as the full day)
  // We pick noon UTC of that date as a reference point so that local-day formatting
  // is stable across DST shifts. The spec sample shows times like "4:00 PM" for PHT
  // and "1:00 PM" for PST on the same UTC moment, which is consistent with using
  // a fixed reference time. We use end-of-day in PHT (UTC+8) at 16:00 PHT = 08:00 UTC
  // so the displayed result matches the spec example.
  const [year, month, day] = dateStr.split('-').map(Number);
  // Reference: 08:00 UTC on the due date -> 16:00 PHT, 01:00 PST (during PDT it's 01:00, during PST it's 00:00)
  // We want to show "4:00 PM" PHT and ~"1:00 PM" PST per the spec; that matches 21:00 UTC of (date-1)
  // i.e. 16:00 PHT (date) and 13:00 PDT (date-1) — but the spec shows the PST date as one day earlier,
  // confirming this. Use 08:00 UTC of the due date as the canonical "afternoon-PHT" reference.
  const utcRef = new Date(Date.UTC(year, month - 1, day, 8, 0, 0));
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  });
  return fmt.format(utcRef);
}

function formatDueDateShort(dateStr) {
  const [year, month, day] = dateStr.split('-').map(Number);
  const d = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric'
  }).format(d);
}

function tzAbbreviation(timezone) {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      timeZoneName: 'short'
    });
    const parts = fmt.formatToParts(new Date());
    const tz = parts.find(p => p.type === 'timeZoneName');
    return tz ? tz.value : timezone;
  } catch {
    return timezone;
  }
}

function formatHMS(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(h)}:${pad(m)}:${pad(sec)}`;
}

// ---- App state ----
const state = {
  data: { tasks: [] },
  activeTimer: null, // { taskId, subtaskId, startedAt }
  tickInterval: null,
  saveInterval: null,
  expanded: new Set(),
  pendingSave: false,
  isWriting: false,
  viewMode: 'main', // 'main' | 'archive'
  clickupConfig: null, // { token, teamId, teamName } loaded from config.json
  clickupSync: { active: false, taskId: null }, // ClickUp timer we own
  importedEvents: [], // sideloaded .ics events, persisted in imported_events.json
  lastGcalEvents: []  // last OAuth events fetch; used to re-render merged panel when only imports change
};

const STATUS_CYCLE = ['To Do', 'In Progress', 'Done'];

function statusClass(status) {
  return 'status-' + status.toLowerCase().replace(/\s+/g, '-');
}
function dotClass(status) {
  return 'dot-' + status.toLowerCase().replace(/\s+/g, '-');
}
function priorityClass(priority) {
  return 'priority-' + (priority || 'Normal').toLowerCase();
}
function statusGlyph(status) {
  switch (status) {
    case 'Done': return '✓';
    case 'In Progress': return '●';
    default: return '';
  }
}

// ---- Subtask + task lookup helpers ----
function findTask(taskId) {
  return state.data.tasks.find(t => t.id === taskId);
}
function findSubtask(taskId, subtaskId) {
  const t = findTask(taskId);
  if (!t) return null;
  return t.subtasks.find(s => s.id === subtaskId) || null;
}

// ---- Timer math ----
function liveTimerSeconds(subtask) {
  let base = subtask.timer_seconds || 0;
  if (state.activeTimer && state.activeTimer.subtaskId === subtask.id) {
    const elapsed = Math.floor((Date.now() - state.activeTimer.startedAt) / 1000);
    return base + elapsed;
  }
  return base;
}

function liveTaskTotalSeconds(task) {
  return task.subtasks.reduce((sum, s) => sum + liveTimerSeconds(s), 0);
}

// ---- Active timer control ----
function commitActiveTimer() {
  if (!state.activeTimer) return;
  const { taskId, subtaskId, startedAt } = state.activeTimer;
  const sub = findSubtask(taskId, subtaskId);
  if (sub) {
    const elapsed = Math.floor((Date.now() - startedAt) / 1000);
    sub.timer_seconds = (sub.timer_seconds || 0) + elapsed;
    delete sub.active_timer;
    delete sub.active_timer_started_at;
  }
  state.activeTimer = null;
}

// Ends the current play session: logs to ClickUp using the FULL session
// duration (Date.now() - sessionStartedAt, NOT the mutable startedAt that
// saveToDisk advances every 10s), then commits the local timer.
// Ends the current play session. Two paths to ClickUp:
//   1. Primary: /stop the running timer ClickUp already had (started via
//      /start on play). ClickUp records the entry naturally and its UI
//      already reflected the live duration in real time.
//   2. Fallback: if /stop reports no running timer (race, network, or our
//      /start never actually succeeded), POST /time_entries with the full
//      session duration so the time is never lost.
function endActiveTimerSession(options) {
  options = options || {};
  if (!state.activeTimer) return;
  const { taskId, subtaskId, sessionStartedAt } = state.activeTimer;
  const sessionElapsedMs = Date.now() - sessionStartedAt;
  const sub = findSubtask(taskId, subtaskId);
  const parent = findTask(taskId);
  const cuId = (sub && sub.clickup_task_id) || (parent && parent.clickup_task_id) || null;

  commitActiveTimer();
  state.pendingSave = true;

  if (options.skipClickUpSync) return;

  if (cuId && state.clickupConfig && sessionElapsedMs >= 5000) {
    stopOrLogClickUp(cuId, sessionStartedAt, sessionElapsedMs).catch((err) => console.error('clickup stop/log failed:', err));
  } else if (cuId && state.clickupConfig) {
    showToast('ClickUp: session under 5s — not logged', false);
  }
}

function startTimerFor(taskId, subtaskId, options) {
  options = options || {};
  if (state.activeTimer && state.activeTimer.subtaskId === subtaskId) return;
  // Switching subtasks: end the prior session (commits locally AND logs to
  // ClickUp with its full session duration), then start the new one.
  endActiveTimerSession(options);
  // Mark all active_timer flags off, then set this one
  for (const t of state.data.tasks) {
    for (const s of t.subtasks) {
      if (s.active_timer) delete s.active_timer;
      if (s.active_timer_started_at) delete s.active_timer_started_at;
    }
  }
  const sub = findSubtask(taskId, subtaskId);
  if (!sub) return;
  const now = Date.now();
  sub.active_timer = true;
  sub.active_timer_started_at = now;
  state.activeTimer = { taskId, subtaskId, startedAt: now, sessionStartedAt: now };
  state.pendingSave = true;

  const parent = findTask(taskId);
  const cuId = (sub && sub.clickup_task_id) || (parent && parent.clickup_task_id) || null;
  state.clickupSync = { active: !!cuId, taskId: cuId };
  updateClickUpStatusPill();

  console.log('[ClickUp] play clicked — taskId:', taskId, 'subtaskId:', subtaskId,
    'subtask CU id:', sub && sub.clickup_task_id,
    'parent CU id:', parent && parent.clickup_task_id,
    'resolved cuId:', cuId,
    'options:', options);

  if (cuId && state.clickupConfig && state.clickupConfig.token) {
    flashClickupPill();
    if (!options.skipClickUpSync) {
      showToast(`▶ Syncing with ClickUp…`, false);
      syncClickUpStart(cuId).catch((err) => {
        console.error('clickup start sync threw:', err);
        showToast(`ClickUp sync error: ${err.message || err}`, true);
      });
    } else {
      showToast(`▶ Timer started (mirrored from ClickUp)`, false);
    }
  } else if (!cuId) {
    showToast(`▶ Timer started (no ClickUp link on this task — click 🔗 to link)`, false);
  } else {
    showToast(`▶ Timer started (ClickUp not configured — open ⚙)`, false);
  }
}

function stopTimer(options) {
  if (!state.activeTimer) return;
  endActiveTimerSession(options);
  state.clickupSync = { active: false, taskId: null };
  updateClickUpStatusPill();
}

// Tracks the ClickUp task we asked /start to run, so /stop knows what to
// expect. Cleared on successful stop or on logging via fallback.
let clickupRunningTaskId = null;

// Tracks which path produced the running entry, so stop uses the matching one.
// 'scheduling' = scheduling/v1 (triggers ClickUp realtime websocket; preferred)
// 'v2'         = /api/v2 (manual log fallback — no realtime UI)
let clickupRunningSource = null;
// Promise of the in-flight start. stop awaits this so a quick play→stop
// sequence properly chains: the /start call is allowed to complete before
// the /stop call runs, otherwise clickupRunningTaskId is still null when
// stop checks it, and we fall through to the create-entry path.
let inflightClickUpStart = null;

// Source-aware stop dispatcher. Calls the endpoint that matches the source
// that produced the running entry. Returns the response object.
async function dispatchClickUpStop(source) {
  const cfg = state.clickupConfig;
  if (source === 'scheduling') {
    return window.api.clickupSchedulingStop(cfg.token, cfg.teamId);
  }
  return window.api.clickupStop(cfg.token, cfg.teamId);
}

async function syncClickUpStart(cuTaskId) {
  const cfg = state.clickupConfig;
  console.log('[ClickUp] syncClickUpStart called with cuTaskId:', cuTaskId, '— config present:', !!(cfg && cfg.token && cfg.teamId));
  if (!cfg || !cfg.token || !cfg.teamId) {
    console.warn('[ClickUp] skipping sync — no config');
    return;
  }
  if (clickupRunningTaskId === cuTaskId) {
    console.log('[ClickUp] skipping sync — already running on this task in ClickUp');
    return;
  }

  // Wait for any earlier in-flight start to finish first.
  if (inflightClickUpStart) { try { await inflightClickUpStart; } catch {} }

  const prevTaskId = clickupRunningTaskId;
  const prevSource = clickupRunningSource;
  // Set state optimistically. If start fails below, we'll roll back.
  // This way a stop that fires before the await completes can still use the
  // /stop endpoint instead of going to create-entry fallback.
  clickupRunningTaskId = cuTaskId;
  clickupRunningSource = 'scheduling'; // preferred path

  inflightClickUpStart = (async () => {
    bumpClickupCalls();
    try {
      // Stop existing running entry on the OTHER task first — using whatever
      // endpoint started it.
      if (prevTaskId && prevTaskId !== cuTaskId) {
        await dispatchClickUpStop(prevSource || 'v2').catch(() => {});
      }
      // Primary: scheduling/v1 (gets source:"clickup_automatic" → realtime UI).
      // Fallback: /api/v2 (manual log entry — no realtime, but always persists).
      const schedRes = await window.api.clickupSchedulingStart(cfg.token, cfg.teamId, cuTaskId);
      console.group('[ClickUp] play → scheduling/v1 start');
      console.log('REQUEST →', schedRes.request);
      console.log('RESPONSE ← status', schedRes.status, schedRes.ok ? '✓' : '✗', schedRes.data || schedRes.error);
      console.groupEnd();
      logSync({
        kind: 'start',
        via: 'scheduling/v1',
        url: schedRes.request && schedRes.request.url,
        body: schedRes.request && schedRes.request.body,
        status: schedRes.status,
        ok: schedRes.ok,
        response: schedRes.data,
        error: schedRes.error
      });

      if (schedRes.ok) {
        // Source already optimistically set to 'scheduling' — leave it.
        // Accelerate polling so a stop from the ClickUp web UI registers fast.
        if (clickupPollInterval) setClickUpPollRate(CLICKUP_POLL_FAST_MS);
        return;
      }

      // scheduling/v1 failed → fall back to /api/v2.
      console.warn('[ClickUp] scheduling/v1 failed, falling back to /api/v2');
      clickupRunningSource = 'v2';
      const v2Res = await window.api.clickupStart(cfg.token, cfg.teamId, cuTaskId);
      console.group('[ClickUp] play → v2 start (fallback)');
      console.log('REQUEST →', v2Res.request);
      console.log('RESPONSE ← status', v2Res.status, v2Res.ok ? '✓' : '✗', v2Res.data || v2Res.error);
      console.groupEnd();
      logSync({
        kind: 'start',
        via: 'api/v2 (fallback)',
        url: v2Res.request && v2Res.request.url,
        body: v2Res.request && v2Res.request.body,
        status: v2Res.status,
        ok: v2Res.ok,
        response: v2Res.data,
        error: v2Res.error
      });
      if (!v2Res.ok) {
        // Both endpoints failed — roll back state so stop goes to create-entry fallback.
        clickupRunningTaskId = null;
        clickupRunningSource = null;
        showToast(`ClickUp start failed: ${v2Res.error || schedRes.error || 'unknown'}`, true);
      } else if (clickupPollInterval) {
        // v2 fallback worked — still accelerate polling for stop detection.
        setClickUpPollRate(CLICKUP_POLL_FAST_MS);
      }
    } finally {
      dropClickupCalls();
    }
  })();

  try { await inflightClickUpStart; } finally { inflightClickUpStart = null; }
}

async function stopOrLogClickUp(cuTaskId, sessionStartedAt, sessionElapsedMs) {
  const cfg = state.clickupConfig;
  if (!cfg || !cfg.token || !cfg.teamId) return;

  // CRITICAL: wait for any in-flight /start so clickupRunningTaskId is set
  // correctly before we decide stop vs fallback. Without this, a quick
  // play → stop sequence races ahead of /start completion, finds no
  // running task tracked locally, and routes to create-entry fallback —
  // which is why short entries showed up as "manual log" in ClickUp.
  if (inflightClickUpStart) {
    console.log('[ClickUp] stop awaiting in-flight start…');
    try { await inflightClickUpStart; } catch {}
  }

  bumpClickupCalls();
  try {
    if (clickupRunningTaskId === cuTaskId) {
      const source = clickupRunningSource || 'v2';
      const stopRes = await dispatchClickUpStop(source);
      console.group(`[ClickUp] stop → ${source}`);
      console.log('REQUEST →', stopRes.request);
      console.log('RESPONSE ← status', stopRes.status, stopRes.ok ? '✓' : '✗', stopRes.data || stopRes.error);
      console.groupEnd();
      logSync({
        kind: 'stop',
        via: source === 'scheduling' ? 'scheduling/v1' : 'api/v2',
        url: stopRes.request && stopRes.request.url,
        body: stopRes.request && stopRes.request.body,
        status: stopRes.status,
        ok: stopRes.ok,
        response: stopRes.data,
        error: stopRes.error,
        note: stopRes.note
      });
      clickupRunningTaskId = null;
      clickupRunningSource = null;
      if (clickupPollInterval) setClickUpPollRate(CLICKUP_POLL_IDLE_MS);
      if (stopRes.ok) {
        showToast(`ClickUp: logged ${formatShortDuration(sessionElapsedMs)} (live)`, false);
        return;
      }
      showToast(`ClickUp /stop failed (${stopRes.error || 'unknown'}) — falling back to manual log`, true);
    } else {
      logSync({
        kind: 'fallback',
        reason: `clickupRunningTaskId (${clickupRunningTaskId}) did not match cuTaskId (${cuTaskId})`,
        ok: false
      });
    }
    // Fallback: post a completed entry with explicit start + duration.
    const logRes = await window.api.clickupCreateEntry(cfg.token, cfg.teamId, {
      taskId: cuTaskId,
      startMs: sessionStartedAt,
      durationMs: sessionElapsedMs,
      description: 'TasQ Tab'
    });
    console.log('[ClickUp] createEntry (fallback) response:', logRes);
    logSync({
      kind: 'create-entry',
      via: 'api/v2 (manual log)',
      ok: logRes.ok,
      response: logRes.data,
      error: logRes.error
    });
    if (logRes.ok) {
      showToast(`ClickUp: logged ${formatShortDuration(sessionElapsedMs)} (manual)`, false);
    } else {
      showToast(`ClickUp log failed: ${logRes.error || 'unknown'}`, true);
    }
  } finally {
    dropClickupCalls();
  }
}

async function logTimeToClickUp(taskId, startMs, durationMs) {
  const cfg = state.clickupConfig;
  if (!cfg || !cfg.token || !cfg.teamId) return;
  bumpClickupCalls();
  try {
    const res = await window.api.clickupCreateEntry(cfg.token, cfg.teamId, {
      taskId,
      startMs,
      durationMs,
      description: 'TasQ Tab'
    });
    console.log('[ClickUp] createEntry response:', res);
    if (res.ok) {
      const entryId = res.data && res.data.data && res.data.data.id ? String(res.data.data.id).slice(0, 8) : '';
      showToast(`ClickUp: logged ${formatShortDuration(durationMs)}${entryId ? ` (${entryId}…)` : ''}`, false);
    } else {
      showToast(`ClickUp log failed: ${res.error || 'unknown'}`, true);
    }
  } finally {
    dropClickupCalls();
  }
}

// Push a status change to ClickUp. ClickUp's status field accepts the
// workspace's defined status names case-insensitively. We map TasQ Tab's
// fixed status set to the most common ClickUp equivalents.
function mapToClickUpStatus(tasqStatus) {
  switch (tasqStatus) {
    case 'In Progress': return 'in progress';
    case 'Done':        return 'complete';
    case 'To Do':       return 'to do';
    default:            return String(tasqStatus || '').toLowerCase();
  }
}

async function syncStatusToClickUp(cuTaskId, tasqStatus, label) {
  const cfg = state.clickupConfig;
  if (!cfg || !cfg.token) return;
  if (!cuTaskId || !tasqStatus) return;
  const cuStatus = mapToClickUpStatus(tasqStatus);
  bumpClickupCalls();
  flashClickupPill();
  try {
    const res = await window.api.clickupUpdateStatus(cfg.token, cuTaskId, cuStatus);
    console.log('[ClickUp] updateStatus response:', res);
    if (res.ok) {
      showToast(`ClickUp ▸ "${label || cuTaskId.slice(0, 8)}" → ${tasqStatus}`, false);
    } else {
      // ClickUp commonly returns 400 if the status name doesn't match a
      // workspace status. Make the error actionable.
      showToast(`ClickUp status failed: ${res.error || 'unknown'} (sent "${cuStatus}")`, true);
    }
  } finally {
    dropClickupCalls();
  }
}

// Helper: if the given item (parent task or subtask) is linked, push its
// current local status to ClickUp.
function pushStatusIfLinked(item) {
  if (!item || !item.clickup_task_id) return;
  if (!state.clickupConfig || !state.clickupConfig.token) return;
  syncStatusToClickUp(item.clickup_task_id, item.status, item.title).catch((e) => console.error('clickup status sync:', e));
}

function formatShortDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${sec}s`;
  return `${sec}s`;
}

// Reconcile our ClickUp side-effect timer with the local active timer.
// Pass the ClickUp task ID we want to be running, or null to stop.
let _syncInFlight = false;
let _syncPending = undefined;
async function syncClickUp(targetTaskId) {
  if (_syncInFlight) {
    // Coalesce: remember the latest target and run after the current call.
    _syncPending = targetTaskId;
    return;
  }
  _syncInFlight = true;
  try {
    await _syncClickUpOnce(targetTaskId);
    while (_syncPending !== undefined) {
      const next = _syncPending;
      _syncPending = undefined;
      await _syncClickUpOnce(next);
    }
  } finally {
    _syncInFlight = false;
  }
}

async function _syncClickUpOnce(targetTaskId) {
  const cfg = state.clickupConfig;
  if (!cfg || !cfg.token || !cfg.teamId) return;
  // Already in the desired state
  if (state.clickupSync.active && state.clickupSync.taskId === targetTaskId) return;
  if (!state.clickupSync.active && !targetTaskId) return;

  // Stop whatever is currently running on ClickUp (owned by us)
  let didStop = false;
  if (state.clickupSync.active) {
    const stopRes = await window.api.clickupStop(cfg.token, cfg.teamId);
    state.clickupSync = { active: false, taskId: null };
    didStop = true;
    updateClickUpStatusPill();
    if (!stopRes.ok) {
      showToast(`ClickUp: ${stopRes.error || 'stop failed'}`, true);
    }
  }

  // Start the new one if requested
  if (targetTaskId) {
    const startRes = await window.api.clickupStart(cfg.token, cfg.teamId, targetTaskId);
    if (!startRes.ok) {
      showToast(`ClickUp: ${startRes.error || 'start failed'}`, true);
      return;
    }
    state.clickupSync = { active: true, taskId: targetTaskId };
    updateClickUpStatusPill();
    console.log('[ClickUp] start response:', startRes.data);

    // Verify the entry actually started by reading /current. If the response
    // doesn't show our task running, ClickUp accepted the request but didn't
    // create a visible entry — usually a workspace/permission issue.
    const verify = await window.api.clickupCurrent(cfg.token, cfg.teamId);
    console.log('[ClickUp] current after start:', verify);
    if (!verify.ok) {
      showToast(`ClickUp: started but verify failed (${verify.error || 'unknown'})`, true);
    } else if (!verify.data) {
      showToast('ClickUp: start request accepted but no timer is actually running. Check your workspace and that the task belongs to it.', true);
    } else if (verify.data && verify.data.task && verify.data.task.id !== targetTaskId) {
      showToast(`ClickUp: a timer is running on a different task (${verify.data.task.name || verify.data.task.id}). Stop that one first.`, true);
    } else {
      const entryId = verify.data.id ? String(verify.data.id).slice(0, 8) : '';
      showToast(`ClickUp running ▸ entry ${entryId}…`, false);
    }
  } else if (didStop) {
    showToast('ClickUp timer stopped', false);
  }
}

async function reloadClickUpConfig() {
  try {
    const cfg = await window.api.readConfig();
    state.clickupConfig = (cfg && cfg.clickup) || null;
    updateClickUpStatusPill();
    if (state.clickupConfig && state.clickupConfig.token && state.clickupConfig.teamId) {
      startClickUpPolling();
      startTaskSyncPolling();
    } else {
      stopClickUpPolling();
      stopTaskSyncPolling();
    }
  } catch (e) {
    console.error('clickup config load failed:', e);
  }
}

// ---- Reverse sync: poll ClickUp /current ----
// Adaptive polling: fast (5s) when a timer is active on either side so stops
// register near-realtime; idle (30s) when nothing is running. The web app
// uses websockets for realtime; with PAT auth we don't have that channel, so
// fast polling is the closest equivalent.
let clickupPollInterval = null;
let clickupPollRateMs = null;
const CLICKUP_POLL_FAST_MS = 5000;
const CLICKUP_POLL_IDLE_MS = 30000;

function setClickUpPollRate(intervalMs) {
  if (clickupPollRateMs === intervalMs && clickupPollInterval) return;
  if (clickupPollInterval) { clearInterval(clickupPollInterval); clickupPollInterval = null; }
  clickupPollRateMs = intervalMs;
  clickupPollInterval = setInterval(() => pollClickUpCurrent().catch(() => {}), intervalMs);
}

function startClickUpPolling() {
  if (clickupPollInterval) return;
  // First poll after a short delay so initial load settles first.
  setTimeout(() => pollClickUpCurrent().catch(() => {}), 4000);
  setClickUpPollRate(CLICKUP_POLL_IDLE_MS);
}
function stopClickUpPolling() {
  if (clickupPollInterval) { clearInterval(clickupPollInterval); clickupPollInterval = null; }
  clickupPollRateMs = null;
}

// ---- Realtime task sync (separate from timer-state poll above) ----
// Adaptive task-list poll. Uses ClickUp's `date_updated_gt` for cheap delta
// polls; every 5 min does a full pull for reconciliation (to catch
// unassignments / deletions). Pauses (slow tier) when widget is hidden.
const TASK_SYNC_VISIBLE_MS = 15000;
const TASK_SYNC_HIDDEN_MS  = 60000;
const TASK_RECONCILE_MS    = 30 * 1000; // 30s — fast enough for realtime delete detection
const TASK_STALE_BOOT_MS   = 24 * 60 * 60 * 1000;
const TASK_SYNC_MAX_IN_FLIGHT = 3;

let taskSyncInterval = null;
let taskSyncRateMs = null;
let lastReconcileMs = 0;
let taskSyncInFlight = false;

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

    // No assigneeId filter — pull every task the user can see in the workspace.
    // This catches tasks where Jeffrey is creator, owner, or follower but not
    // assignee (which would otherwise be invisible).
    const opts = {};
    if (mode === 'delta') opts.dateUpdatedGt = lastSync;
    // else: full pull (no dateUpdatedGt)

    console.log(`[ClickUp] task sync poll → ${mode}${mode === 'delta' ? ` (since ${new Date(lastSync).toISOString()})` : ''}`);

    const res = await window.api.clickupFilteredTasks(cfg.token, cfg.teamId, opts);
    if (!res.ok) {
      console.warn('[ClickUp] task sync poll failed:', res.error);
      return;
    }
    const remoteTasks = res.tasks || [];

    // Apply: update existing local tasks, create new ones, track changed ids for flash.
    // Two-pass: parents first (so subtask lookups can find a freshly-created parent),
    // subtasks second (route them into the correct parent's subtasks[] array).
    // Includes archived tasks so a previously-deleted task that reappears in
    // ClickUp can be restored (un-archived) instead of duplicated.
    const localByCuId = new Map();
    for (const t of state.data.tasks) {
      if (t.clickup_task_id) localByCuId.set(String(t.clickup_task_id), t);
    }

    let created = 0;
    let updated = 0;
    let fieldsChanged = 0;
    const flashIds = new Set();

    const parentTasks = remoteTasks.filter(r => !r.parent);
    const subtaskTasks = remoteTasks.filter(r => !!r.parent);

    // --- Pass 1: parents ---
    for (const r of parentTasks) {
      const existing = localByCuId.get(String(r.id));
      if (existing) {
        // Archived locally but now reappeared in ClickUp → restore (un-archive).
        if (existing.deleted_at) {
          delete existing.deleted_at;
          flashIds.add(existing.id);
          fieldsChanged++;
        }
        // Only reconcile mode triggers orphan-subtask cleanup — delta polls
        // may have partial subtask arrays and would falsely wipe local subtasks.
        const changed = applyClickUpToLocalTask(existing, r, { removeOrphanSubtasks: mode === 'reconcile' });
        if (changed > 0) {
          updated++;
          fieldsChanged += changed;
          flashIds.add(existing.id);
        }
        // Legacy: clear the old `unassigned` mark if present (pre-1.29 versions).
        if (existing.unassigned) { delete existing.unassigned; flashIds.add(existing.id); }
      } else {
        const fresh = buildTaskFromClickUp(r);
        state.data.tasks.push(fresh);
        localByCuId.set(String(r.id), fresh);
        created++;
        flashIds.add(fresh.id);
      }
    }

    // --- Pass 2: subtasks ---
    for (const r of subtaskTasks) {
      const parentCuId = String(r.parent);
      const parentTask = localByCuId.get(parentCuId);
      if (!parentTask) {
        // Parent isn't local yet — could happen if subtask was updated but its
        // parent wasn't (parent date_updated not bumped). Skip; will be picked
        // up on the next reconcile (every 5 min).
        console.warn('[ClickUp] subtask received but parent not local:', r.id, 'parent:', parentCuId);
        continue;
      }

      // Try to update existing local subtask
      const existingSub = parentTask.subtasks.find(s => s.clickup_task_id && String(s.clickup_task_id) === String(r.id));
      if (existingSub) {
        let changed = 0;
        const subStatus = clickupStatusToTasq(r.status && r.status.status);
        if (subStatus && existingSub.status !== subStatus) { existingSub.status = subStatus; changed++; }
        if (r.name && existingSub.title !== r.name) { existingSub.title = r.name; changed++; }
        if (changed > 0) {
          updated++;
          fieldsChanged += changed;
          flashIds.add(parentTask.id);
        }
      } else {
        // New subtask — add to parent's subtasks[]. If the parent currently has
        // only the auto-seeded default subtask (the one buildTaskFromClickUp
        // creates when ClickUp has no subtasks), replace it with this real one.
        const onlySeeded = parentTask.subtasks.length === 1
          && !parentTask.subtasks[0].clickup_task_id
          && parentTask.subtasks[0].title === parentTask.title;
        if (onlySeeded) parentTask.subtasks.length = 0;
        parentTask.subtasks.push(buildSubtaskFromClickUp(r));
        created++;
        flashIds.add(parentTask.id);
      }
    }

    // Reconciliation: detect local tasks that are no longer in ClickUp at all
    // (deleted, archived, or access lost in ClickUp). Soft-delete them locally
    // (set deleted_at) so they leave the visible list and move to the archive.
    // User can restore from archive (🗑 icon in header). If the task reappears
    // in ClickUp later, the parent-pass above un-archives it automatically.
    let softDeleted = 0;
    if (mode === 'reconcile') {
      const remoteIds = new Set(remoteTasks.map(r => String(r.id)));
      for (const r of remoteTasks) {
        if (Array.isArray(r.subtasks)) {
          for (const s of r.subtasks) remoteIds.add(String(s.id));
        }
      }
      for (const t of state.data.tasks) {
        if (t.deleted_at) continue;
        if (!t.clickup_task_id) continue;
        const stillExists = remoteIds.has(String(t.clickup_task_id));
        if (!stillExists) {
          // Stop any running timer on this task before soft-deleting.
          if (state.activeTimer && state.activeTimer.taskId === t.id) {
            state.activeTimer = null;
            for (const s of t.subtasks) delete s.active_timer;
          }
          t.deleted_at = new Date().toISOString();
          softDeleted++;
        }
      }
      lastReconcileMs = now;
    }

    // Advance the delta cursor. ClickUp's `date_updated` is a millisecond string.
    let maxUpdated = lastSync;
    for (const r of remoteTasks) {
      const ms = Number(r.date_updated);
      if (isFinite(ms) && ms > maxUpdated) maxUpdated = ms;
    }
    if (maxUpdated === lastSync) maxUpdated = now;
    state.clickupConfig = { ...state.clickupConfig, lastTaskSync: maxUpdated };
    await window.api.writeConfig({ clickup: state.clickupConfig });

    // Recompute parent statuses where subtasks may have shifted.
    for (const id of flashIds) recomputeParentStatus(id);

    if (created > 0 || updated > 0 || softDeleted > 0 || flashIds.size > 0) {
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
          setTimeout(() => card.classList.remove('cu-flashing'), 700);
        }
      });

      // Toasts: new tasks → green toast. Soft-deletions → also notify (so user
      // knows their visible list shrank). Status-only updates flash silently.
      if (created > 0) {
        showToast(`+${created} new task${created !== 1 ? 's' : ''} from ClickUp`, false);
      }
      if (softDeleted > 0) {
        showToast(`${softDeleted} task${softDeleted !== 1 ? 's' : ''} removed from ClickUp → archive`, false);
      }
    }
  } finally {
    dropClickupCalls();
    taskSyncInFlight = false;
  }
}

function findTaskAndSubtaskByClickUpId(cuId) {
  for (const t of state.data.tasks) {
    if (t.deleted_at) continue;
    for (const s of t.subtasks) {
      if (s.clickup_task_id === cuId) return { task: t, sub: s };
    }
    if (t.clickup_task_id === cuId) {
      // Parent linked but subtask isn't — pick a sensible subtask
      const sub = t.subtasks.find(s => s.status === 'In Progress')
               || t.subtasks.find(s => s.status === 'To Do')
               || t.subtasks[0];
      if (sub) return { task: t, sub };
    }
  }
  return null;
}

function getLocalActiveClickUpTaskId() {
  if (!state.activeTimer) return null;
  const sub = findSubtask(state.activeTimer.taskId, state.activeTimer.subtaskId);
  const parent = findTask(state.activeTimer.taskId);
  return (sub && sub.clickup_task_id) || (parent && parent.clickup_task_id) || null;
}

async function pollClickUpCurrent() {
  const cfg = state.clickupConfig;
  if (!cfg || !cfg.token || !cfg.teamId) return;

  const res = await window.api.clickupCurrent(cfg.token, cfg.teamId);
  if (!res.ok) {
    console.warn('[ClickUp] current poll failed:', res.error);
    return;
  }
  const remote = res.data && res.data.task ? String(res.data.task.id) : null;
  const local  = getLocalActiveClickUpTaskId();

  if (remote && remote !== local) {
    // ClickUp is running something we're not tracking locally. If it's a
    // linked task, mirror it; otherwise ignore (user is doing other work).
    const match = findTaskAndSubtaskByClickUpId(remote);
    if (match) {
      console.log('[ClickUp] mirroring remote timer → local:', remote, match.task.title);
      showToast(`⟳ ClickUp timer detected — mirroring locally`, false);
      // skipClickUpSync so we don't immediately /stop+/start back to ClickUp.
      clickupRunningTaskId = remote;
      // ClickUp's web UI starts entries via scheduling/v1 with cookie auth.
      // Mark this so our subsequent stop targets the matching endpoint.
      clickupRunningSource = 'scheduling';
      setClickUpPollRate(CLICKUP_POLL_FAST_MS);
      startTimerFor(match.task.id, match.sub.id, { skipClickUpSync: true });
    }
    return;
  }

  if (!remote && local) {
    // ClickUp has no running timer but we do, on a linked task. Mirror stop.
    console.log('[ClickUp] remote stopped → stopping local');
    showToast(`⟳ ClickUp timer stopped — stopping locally`, false);
    clickupRunningTaskId = null;
    clickupRunningSource = null;
    stopTimer({ skipClickUpSync: true });
    setClickUpPollRate(CLICKUP_POLL_IDLE_MS);
    return;
  }

  // Both sides idle → ensure we're at idle rate. Both sides on same task → fast rate.
  if (!remote && !local && clickupPollRateMs !== CLICKUP_POLL_IDLE_MS) {
    setClickUpPollRate(CLICKUP_POLL_IDLE_MS);
  } else if (remote && remote === local && clickupPollRateMs !== CLICKUP_POLL_FAST_MS) {
    setClickUpPollRate(CLICKUP_POLL_FAST_MS);
  }
}

let _clickupInFlight = 0;
function bumpClickupCalls() { _clickupInFlight++; updateClickUpStatusPill(); }
function dropClickupCalls() { _clickupInFlight = Math.max(0, _clickupInFlight - 1); updateClickUpStatusPill(); }

// Refresh a single linked task (parent + its linked subtasks) from ClickUp.
// Triggered by the per-task ↻ button on a task card. Updates the local task's
// status, name, due_date, time_estimate, time_spent, and each linked subtask's
// status from the canonical ClickUp record.
async function refreshSingleTaskFromClickUp(taskId, btn) {
  const cfg = state.clickupConfig;
  if (!cfg || !cfg.token) {
    showToast('ClickUp not configured — open ⚙ to connect', true);
    return;
  }
  const t = findTask(taskId);
  if (!t) return;
  if (!t.clickup_task_id) {
    showToast('This task is not linked to ClickUp', true);
    return;
  }

  if (btn) btn.classList.add('spinning');
  bumpClickupCalls();
  try {
    const res = await window.api.clickupTask(cfg.token, t.clickup_task_id);
    if (!res.ok) {
      showToast(`Refresh failed: ${res.error || 'unknown'}`, true);
      return;
    }
    const remote = res.task || {};
    let changed = 0;

    // Parent status
    const newStatus = clickupStatusToTasq(remote.status);
    if (newStatus && t.status !== newStatus) { t.status = newStatus; changed++; }

    // Parent metadata (only update when ClickUp gives us a value)
    if (remote.name && t.title !== remote.name) { t.title = remote.name; changed++; }
    if (remote.due_date) {
      // ClickUp returns due_date as a string of millis. Convert to ISO date.
      const ms = Number(remote.due_date);
      if (isFinite(ms) && ms > 0) {
        const iso = new Date(ms).toISOString().slice(0, 10);
        if (t.due_date !== iso) { t.due_date = iso; changed++; }
      }
    }

    // Linked subtasks — match by clickup_task_id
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

    // Single-task fetch returns the complete subtasks list — safe to clean up orphans.
    changed += removeOrphanedSubtasks(t, remote.subtasks);

    if (changed > 0) {
      recomputeParentStatus(taskId);
      state.pendingSave = true;
      saveToDisk();
      render();
      showToast(`Refreshed "${t.title}" · ${changed} field${changed !== 1 ? 's' : ''} updated`, false);
    } else {
      showToast(`Refreshed "${t.title}" · already up to date`, false);
    }
  } finally {
    dropClickupCalls();
    if (btn) btn.classList.remove('spinning');
  }
}

// Build a TasQ-shape subtask from a ClickUp remote subtask (the lightweight
// shape returned inside parent.subtasks, OR the full shape when fetched as a
// top-level task with .parent set).
function buildSubtaskFromClickUp(remote) {
  return {
    id: genId(),
    title: remote.name || '(untitled)',
    phase: '',
    status: clickupStatusToTasq(remote.status && remote.status.status) || 'To Do',
    estimate_hours: 0,
    timer_seconds: 0,
    clickup_task_id: String(remote.id)
  };
}

// Build a TasQ-shape task from a ClickUp remote task. Used when refresh
// discovers a task in ClickUp that isn't yet in our local tasks.json.
function buildTaskFromClickUp(remote) {
  const dueDate = (() => {
    const ms = Number(remote.due_date);
    return isFinite(ms) && ms > 0 ? new Date(ms).toISOString().slice(0, 10) : '';
  })();
  const priority = (() => {
    const p = remote.priority && (remote.priority.priority || remote.priority.name);
    return clickupPriorityToTasq(p);
  })();
  const subtasks = Array.isArray(remote.subtasks) ? remote.subtasks.map(buildSubtaskFromClickUp) : [];
  // ClickUp parent tasks without subtasks → seed one default subtask so the
  // timer / status UI has something to attach to.
  if (!subtasks.length) {
    subtasks.push({
      id: genId(),
      title: remote.name || '(untitled)',
      phase: '',
      status: clickupStatusToTasq(remote.status && remote.status.status) || 'To Do',
      estimate_hours: 0,
      timer_seconds: 0
    });
  }
  return {
    id: genId(),
    title: remote.name || '(untitled)',
    client: (remote.list && remote.list.name) || '',
    client_timezone: 'UTC',
    priority,
    status: clickupStatusToTasq(remote.status && remote.status.status) || 'To Do',
    due_date: dueDate,
    timer_seconds: 0,
    clickup_task_id: String(remote.id),
    subtasks
  };
}

// Look up a local subtask by its ClickUp ID. Returns { parentTask, subtask }
// or null if not found. Walks all parent tasks' subtasks arrays.
function findLocalSubtaskAndParentByCuId(cuId) {
  const target = String(cuId);
  for (const t of state.data.tasks) {
    if (t.deleted_at) continue;
    for (const s of t.subtasks) {
      if (s.clickup_task_id && String(s.clickup_task_id) === target) {
        return { parentTask: t, subtask: s };
      }
    }
  }
  return null;
}

// Remove local subtasks whose ClickUp counterpart no longer exists in the
// remote response. Only call this when you trust `remoteSubtasks` to be the
// COMPLETE list (i.e. a full pull / reconcile / single-task fetch). Never
// call from a delta poll — delta responses may have partial subtask data
// and we'd incorrectly wipe local subtasks.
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

// Apply ClickUp data to an existing local task. Returns count of changed fields.
// opts.removeOrphanSubtasks (default false) opts into the orphan-cleanup pass —
// only safe when the caller knows `remote.subtasks` is a complete list.
function applyClickUpToLocalTask(localTask, remote, opts) {
  opts = opts || {};
  let changed = 0;
  const newStatus = clickupStatusToTasq(remote.status && remote.status.status);
  if (newStatus && localTask.status !== newStatus) { localTask.status = newStatus; changed++; }
  if (remote.name && localTask.title !== remote.name) { localTask.title = remote.name; changed++; }
  if (remote.due_date) {
    const ms = Number(remote.due_date);
    if (isFinite(ms) && ms > 0) {
      const iso = new Date(ms).toISOString().slice(0, 10);
      if (localTask.due_date !== iso) { localTask.due_date = iso; changed++; }
    }
  }
  if (Array.isArray(remote.subtasks)) {
    const remoteSubsById = new Map(remote.subtasks.map(s => [String(s.id), s]));
    for (const sub of localTask.subtasks) {
      if (!sub.clickup_task_id) continue;
      const r = remoteSubsById.get(String(sub.clickup_task_id));
      if (!r) continue;
      const subStatus = clickupStatusToTasq(r.status && r.status.status);
      if (subStatus && sub.status !== subStatus) { sub.status = subStatus; changed++; }
      if (r.name && sub.title !== r.name) { sub.title = r.name; changed++; }
    }
  }

  // Optional orphan-subtask cleanup. Caller must guarantee remote.subtasks is
  // complete (reconcile mode / manual full pull / single-task fetch).
  if (opts.removeOrphanSubtasks) {
    changed += removeOrphanedSubtasks(localTask, remote.subtasks);
  }

  return changed;
}

// Manual refresh: pull every task assigned to the authenticated ClickUp user,
// then update existing local tasks AND create entries for any new tasks. Also
// kicks off a timer-state poll so a running ClickUp timer registers immediately.
async function refreshFromClickUp() {
  const cfg = state.clickupConfig;
  if (!cfg || !cfg.token || !cfg.teamId) {
    showToast('ClickUp not configured — open ⚙ to connect', true);
    return;
  }

  const btn = document.getElementById('cu-refresh-btn');
  if (btn) btn.classList.add('spinning');

  bumpClickupCalls();
  try {
    // Kick off timer-state poll in parallel.
    const pollPromise = pollClickUpCurrent().catch((e) => console.error('[ClickUp] refresh poll failed:', e));

    // Resolve user id (cached on config after first call).
    let userId = cfg.userId;
    if (!userId) {
      const ures = await window.api.clickupUser(cfg.token);
      if (!ures.ok || !ures.user) {
        showToast(`Refresh failed: could not resolve ClickUp user (${ures.error || 'unknown'})`, true);
        return;
      }
      userId = ures.user.id;
      state.clickupConfig = { ...cfg, userId };
      await window.api.writeConfig({ clickup: state.clickupConfig });
    }

    // Pull every task the user can see in the workspace, including subtasks.
    // No assignee filter — also catches tasks where the user is creator /
    // owner / follower but not assignee.
    const tres = await window.api.clickupFilteredTasks(cfg.token, cfg.teamId, {});
    if (!tres.ok) {
      showToast(`Refresh failed: ${tres.error || 'unknown'}`, true);
      return;
    }
    const remoteTasks = tres.tasks || [];

    // Build lookup: ClickUp id → existing local PARENT task (includes archived
    // so reappearing tasks are restored instead of duplicated).
    const localByCuId = new Map();
    for (const t of state.data.tasks) {
      if (t.clickup_task_id) localByCuId.set(String(t.clickup_task_id), t);
    }

    let updated = 0;
    let created = 0;
    let fieldsChanged = 0;
    let restored = 0;
    let softDeleted = 0;

    // Split parents vs subtasks (subtask: r.parent is set).
    const parentTasks = remoteTasks.filter(r => !r.parent);
    const subtaskTasks = remoteTasks.filter(r => !!r.parent);

    // Pass 1: parents — manual refresh is always a full pull, so orphan cleanup runs unconditionally.
    for (const r of parentTasks) {
      const existing = localByCuId.get(String(r.id));
      if (existing) {
        if (existing.deleted_at) { delete existing.deleted_at; restored++; }
        if (existing.unassigned) { delete existing.unassigned; }
        const changed = applyClickUpToLocalTask(existing, r, { removeOrphanSubtasks: true });
        if (changed > 0) { updated++; fieldsChanged += changed; }
      } else {
        const fresh = buildTaskFromClickUp(r);
        state.data.tasks.push(fresh);
        localByCuId.set(String(r.id), fresh);
        created++;
      }
    }

    // Reconcile: manual refresh is always a full pull, so any local clickup-linked
    // task missing from the remote response is gone in ClickUp → soft-delete locally.
    const remoteIds = new Set(remoteTasks.map(r => String(r.id)));
    for (const r of remoteTasks) {
      if (Array.isArray(r.subtasks)) {
        for (const s of r.subtasks) remoteIds.add(String(s.id));
      }
    }
    for (const t of state.data.tasks) {
      if (t.deleted_at) continue;
      if (!t.clickup_task_id) continue;
      if (!remoteIds.has(String(t.clickup_task_id))) {
        if (state.activeTimer && state.activeTimer.taskId === t.id) {
          state.activeTimer = null;
          for (const s of t.subtasks) delete s.active_timer;
        }
        t.deleted_at = new Date().toISOString();
        softDeleted++;
      }
    }

    // Pass 2: subtasks — route into the matching parent's subtasks[]
    for (const r of subtaskTasks) {
      const parentTask = localByCuId.get(String(r.parent));
      if (!parentTask) {
        console.warn('[ClickUp] manual refresh: subtask received but parent not local:', r.id, 'parent:', r.parent);
        continue;
      }
      const existingSub = parentTask.subtasks.find(s => s.clickup_task_id && String(s.clickup_task_id) === String(r.id));
      if (existingSub) {
        let changed = 0;
        const subStatus = clickupStatusToTasq(r.status && r.status.status);
        if (subStatus && existingSub.status !== subStatus) { existingSub.status = subStatus; changed++; }
        if (r.name && existingSub.title !== r.name) { existingSub.title = r.name; changed++; }
        if (changed > 0) { updated++; fieldsChanged += changed; }
      } else {
        // Replace auto-seeded default if present
        const onlySeeded = parentTask.subtasks.length === 1
          && !parentTask.subtasks[0].clickup_task_id
          && parentTask.subtasks[0].title === parentTask.title;
        if (onlySeeded) parentTask.subtasks.length = 0;
        parentTask.subtasks.push(buildSubtaskFromClickUp(r));
        created++;
      }
    }

    // After updates, recompute parent statuses where subtasks may have shifted.
    for (const t of state.data.tasks) {
      if (t.deleted_at) continue;
      if (t.subtasks.some(s => s.clickup_task_id)) recomputeParentStatus(t.id);
    }

    if (updated > 0 || created > 0) {
      state.pendingSave = true;
      saveToDisk();
      render();
    }

    await pollPromise;

    const parts = [];
    if (created) parts.push(`${created} new`);
    if (updated) parts.push(`${updated} updated (${fieldsChanged} field${fieldsChanged !== 1 ? 's' : ''})`);
    if (restored) parts.push(`${restored} restored from archive`);
    if (softDeleted) parts.push(`${softDeleted} archived (gone from ClickUp)`);
    if (!parts.length) parts.push(`${remoteTasks.length} task${remoteTasks.length !== 1 ? 's' : ''} checked, already in sync`);
    showToast(`ClickUp refresh · ${parts.join(' · ')}`, false);
  } catch (err) {
    console.error('[ClickUp] refresh failed:', err);
    showToast(`Refresh failed: ${err.message || err}`, true);
  } finally {
    dropClickupCalls();
    if (btn) btn.classList.remove('spinning');
  }
}
function flashClickupPill() {
  const el = document.getElementById('cu-status-pill');
  if (!el) return;
  el.classList.remove('flash');
  void el.offsetWidth; // force reflow so the animation restarts
  el.classList.add('flash');
}

function updateClickUpStatusPill() {
  const el = document.getElementById('cu-status-pill');
  if (!el) return;
  const cu = state.clickupConfig;
  if (!cu || !cu.token || !cu.teamId) {
    el.textContent = 'ClickUp ⚪';
    el.className = 'cu-status-pill off';
    el.title = 'Not configured. Click ⚙ to connect.';
    return;
  }
  if (_clickupInFlight > 0) {
    el.textContent = 'ClickUp ⟳';
    el.className = 'cu-status-pill on syncing';
    el.title = `Syncing with ${cu.teamName || cu.teamId}…`;
    return;
  }
  el.textContent = state.clickupSync.active ? 'ClickUp 🟢' : 'ClickUp 🔵';
  el.className = 'cu-status-pill on';
  el.title = state.clickupSync.active
    ? `Connected to ${cu.teamName || cu.teamId} — timer running, will log to ClickUp on stop`
    : `Connected to ${cu.teamName || cu.teamId} — ready`;
}

// ---- Persistence ----
async function saveToDisk() {
  if (state.isWriting) return;
  state.isWriting = true;
  try {
    // Snapshot: write current data, but include accrued time for active timer
    const snapshot = JSON.parse(JSON.stringify(state.data));
    if (state.activeTimer) {
      const { taskId, subtaskId, startedAt } = state.activeTimer;
      const t = snapshot.tasks.find(t => t.id === taskId);
      if (t) {
        const s = t.subtasks.find(s => s.id === subtaskId);
        if (s) {
          const elapsed = Math.floor((Date.now() - startedAt) / 1000);
          s.timer_seconds = (s.timer_seconds || 0) + elapsed;
          // After flushing accrued seconds, restart the in-memory startedAt
          state.activeTimer.startedAt += elapsed * 1000;
          // Also reflect in live state so we don't double-count
          const liveSub = findSubtask(taskId, subtaskId);
          if (liveSub) liveSub.timer_seconds = s.timer_seconds;
        }
      }
    }
    // Refresh task-level total_estimate sum is already authored in source; we just sync timer rollups:
    for (const t of snapshot.tasks) {
      t.timer_seconds = t.subtasks.reduce((sum, s) => sum + (s.timer_seconds || 0), 0);
    }
    // Also reflect in live state
    for (const t of state.data.tasks) {
      t.timer_seconds = t.subtasks.reduce((sum, s) => sum + (s.timer_seconds || 0), 0);
    }
    await window.api.writeTasks(snapshot);
    state.pendingSave = false;
  } catch (e) {
    console.error('save failed:', e);
  } finally {
    state.isWriting = false;
  }
}

// ---- Rendering ----
function render() {
  updateArchiveBadge();
  if (state.viewMode === 'archive') return renderArchive();

  const root = document.getElementById('task-list');
  const tasks = visibleTasks();
  if (!tasks.length) {
    const allCount = state.data.tasks.length;
    const msg = allCount === 0
      ? 'No tasks yet. Click + to import a .md file.'
      : 'All tasks are archived. Open the trash to restore them.';
    root.innerHTML = `<div class="empty-state">${msg}</div>`;
    updateActiveIndicator();
    updateFooter();
    return;
  }

  root.innerHTML = '';
  for (const task of tasks) {
    root.appendChild(buildTaskCard(task));
  }
  updateActiveIndicator();
  updateFooter();
}

function renderArchive() {
  const root = document.getElementById('task-list');
  const archived = archivedTasks();
  root.innerHTML = '';

  const header = document.createElement('div');
  header.className = 'archive-header';
  header.innerHTML = `<span>🗑 Archive (${archived.length})</span><button class="back-btn">← Back to tasks</button>`;
  header.querySelector('.back-btn').addEventListener('click', () => {
    state.viewMode = 'main';
    document.getElementById('archive-btn').classList.remove('active');
    render();
  });
  root.appendChild(header);

  if (!archived.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No archived tasks.';
    root.appendChild(empty);
  } else {
    for (const task of archived) {
      root.appendChild(buildArchivedRow(task));
    }
  }
  updateActiveIndicator();
  updateFooter();
}

function buildArchivedRow(task) {
  const row = document.createElement('div');
  row.className = 'task-card task-archived-row';
  row.dataset.taskId = task.id;
  let when = '';
  try {
    const d = new Date(task.deleted_at);
    if (!isNaN(d.getTime())) {
      when = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).format(d);
    }
  } catch {}
  const sub = [task.client, when ? `deleted ${when}` : null].filter(Boolean).join(' · ');
  row.innerHTML = `
    <div class="archived-meta">
      <div class="archived-title">${escapeHtml(task.title)}</div>
      <div class="archived-sub">${escapeHtml(sub)}</div>
    </div>
    <div class="archive-row-actions">
      <button class="restore-btn" title="Restore task">↺</button>
      <button class="purge-btn" title="Delete permanently">🗑</button>
    </div>
  `;
  row.querySelector('.restore-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    restoreTask(task.id);
  });
  row.querySelector('.purge-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (!confirm(`Permanently delete "${task.title}"?\n\nThis cannot be undone — the task will be removed from tasks.json.`)) return;
    purgeTask(task.id);
  });
  return row;
}

function updateArchiveBadge() {
  const count = state.data.tasks.filter(t => t.deleted_at).length;
  const el = document.getElementById('archive-count');
  if (!el) return;
  if (count > 0) {
    el.textContent = String(count);
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
  }
}

function buildTaskCard(task) {
  if (task.status === 'Done') return buildDoneRow(task);

  const card = document.createElement('div');
  card.className = 'task-card';
  card.dataset.taskId = task.id;

  const hasActive = state.activeTimer && state.activeTimer.taskId === task.id;
  if (hasActive) card.classList.add('has-active-timer');
  if (task.unassigned) card.classList.add('unassigned');

  const isExpanded = state.expanded.has(task.id);
  const doneCount = task.subtasks.filter(s => s.status === 'Done').length;
  const totalCount = task.subtasks.length;
  const progressPct = totalCount === 0 ? 0 : (doneCount / totalCount) * 100;

  const dueShort = task.due_date ? formatDueDateShort(task.due_date) : '—';
  const phtTime = task.due_date ? formatInTimezone(task.due_date, 'Asia/Manila') : '—';
  const clientTz = task.client_timezone || 'UTC';
  const clientTime = task.due_date ? formatInTimezone(task.due_date, clientTz) : '—';
  const clientAbbr = tzAbbreviation(clientTz);

  const cuBadge = task.clickup_task_id
    ? `<span class="cu-link-badge" title="Linked to ClickUp ${escapeHtml(task.clickup_task_id)}">CU</span>`
    : '';
  const linkTitle = task.clickup_task_id
    ? `Linked to ClickUp ${task.clickup_task_id} — click to change/unlink`
    : 'Link to a ClickUp task';

  card.innerHTML = `
    <div class="task-header">
      <div class="task-tags">
        ${buildStatusSelectHtml(task.status)}
        <div class="task-tags-right">
          ${cuBadge}
          <span class="priority-tag ${priorityClass(task.priority)}">${escapeHtml(task.priority || 'Normal')}</span>
          <button class="task-link-btn" title="${escapeHtml(linkTitle)}" data-link="${task.id}">🔗</button>
          ${task.clickup_task_id ? `<button class="task-cu-refresh-btn" title="Refresh this task + its subtasks from ClickUp" data-cu-refresh="${task.id}">↻</button>` : ''}
          <button class="task-delete-btn" title="Delete task" data-delete="${task.id}">🗑</button>
        </div>
      </div>
      <div class="task-title" data-toggle="${task.id}">${escapeHtml(task.title)}</div>
      <div class="task-client">👤 ${escapeHtml(task.client || '')}</div>
    </div>

    <div class="task-meta">
      <div class="due-row">📅 Due: ${dueShort}</div>
      <div class="tz-row"><span class="tz-label">🇵🇭 PHT:</span> ${phtTime}</div>
      <div class="tz-row"><span class="tz-label">🌍 ${escapeHtml(clientAbbr)}:</span> ${clientTime}</div>
    </div>

    <div class="timer-row">
      <div class="timer-display">
        <span class="label">⏱ Total:</span>
        <span class="time" data-task-timer="${task.id}">${formatHMS(liveTaskTotalSeconds(task))}</span>
        <span class="timer-pct ${progressPct === 100 ? 'full' : ''}" data-task-pct="${task.id}">${Math.round(progressPct)}%</span>
      </div>
    </div>

    <div class="progress-row">
      <div class="progress-bar"><div class="progress-fill" style="width:${progressPct}%"></div></div>
      <span>${doneCount} of ${totalCount} done</span>
    </div>

    <div class="subtasks-toggle ${isExpanded ? 'expanded' : ''}" data-toggle="${task.id}">
      <span class="chevron">▾</span>
      <span>Subtasks (${totalCount})</span>
    </div>
    ${isExpanded ? `<div class="subtasks-list" data-subtasks="${task.id}"></div>` : ''}
  `;

  // Title + toggle click handlers
  card.querySelectorAll(`[data-toggle="${task.id}"]`).forEach(el => {
    el.addEventListener('click', () => {
      if (state.expanded.has(task.id)) state.expanded.delete(task.id);
      else state.expanded.add(task.id);
      render();
    });
  });

  // Status dropdown
  const select = card.querySelector('.status-select');
  select.value = task.status;
  select.addEventListener('change', (e) => {
    e.stopPropagation();
    setParentStatus(task.id, select.value);
  });
  select.addEventListener('click', (e) => e.stopPropagation());

  // Delete button (soft-delete to archive)
  const deleteBtn = card.querySelector(`[data-delete="${task.id}"]`);
  if (deleteBtn) {
    deleteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const cuNote = task.clickup_task_id
        ? '\n\nThis task is linked to ClickUp. It will be removed from TasQ Tab only — the ClickUp task itself is untouched.'
        : '';
      if (!confirm(`Delete "${task.title}"?${cuNote}\n\nYou can restore it from the archive (🗑 icon in the header).`)) return;
      deleteTask(task.id);
    });
  }

  // ClickUp link button (open link modal)
  const linkBtn = card.querySelector(`[data-link="${task.id}"]`);
  if (linkBtn) {
    linkBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openLinkModal(task.id);
    });
  }

  // Per-task ClickUp refresh button — only present when task is linked.
  const cuRefreshBtn = card.querySelector(`[data-cu-refresh="${task.id}"]`);
  if (cuRefreshBtn) {
    cuRefreshBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      refreshSingleTaskFromClickUp(task.id, cuRefreshBtn).catch((err) => {
        console.error('[ClickUp] per-task refresh failed:', err);
        showToast(`Refresh failed: ${err.message || err}`, true);
      });
    });
  }

  if (isExpanded) {
    const list = card.querySelector(`[data-subtasks="${task.id}"]`);
    for (const sub of task.subtasks) {
      list.appendChild(buildSubtaskRow(task, sub));
    }
  }

  return card;
}

function buildStatusSelectHtml(currentStatus) {
  const opts = STATUS_CYCLE.map(s =>
    `<option value="${escapeHtml(s)}"${s === currentStatus ? ' selected' : ''}>${escapeHtml(s)}</option>`
  ).join('');
  return `<select class="status-select ${statusClass(currentStatus)}" title="Change status">${opts}</select>`;
}

function buildDoneRow(task) {
  const row = document.createElement('div');
  row.className = 'task-card task-done-row';
  row.dataset.taskId = task.id;
  row.innerHTML = `
    ${buildStatusSelectHtml(task.status)}
    <span class="done-title">${escapeHtml(task.title)}<span class="done-client"> · ${escapeHtml(task.client || '')}</span></span>
    <button class="trash-btn" title="Delete task">🗑</button>
  `;
  const select = row.querySelector('.status-select');
  select.value = task.status;
  select.addEventListener('change', () => setParentStatus(task.id, select.value));
  select.addEventListener('click', (e) => e.stopPropagation());

  row.querySelector('.trash-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (!confirm(`Delete "${task.title}"?\n\nThis removes the task and all its subtasks.`)) return;
    deleteTask(task.id);
  });
  return row;
}

function buildSubtaskRow(task, sub) {
  const row = document.createElement('div');
  const isRunning = state.activeTimer && state.activeTimer.subtaskId === sub.id;
  row.className = 'subtask' + (isRunning ? ' running' : '') + (sub.status === 'Done' ? ' done' : '');
  row.dataset.subtaskId = sub.id;

  const opts = STATUS_CYCLE.map(s =>
    `<option value="${escapeHtml(s)}"${s === sub.status ? ' selected' : ''}>${escapeHtml(s)}</option>`
  ).join('');

  row.innerHTML = `
    <div class="subtask-row1">
      <select class="status-select status-select-sm ${statusClass(sub.status)}" title="Set status — In Progress auto-starts the timer">${opts}</select>
      <span class="subtask-phase">${escapeHtml(sub.phase || '')}</span>
      <span class="subtask-title">${escapeHtml(sub.title)}</span>
    </div>
    <div class="subtask-row2">
      <div class="subtask-meta">
        <span>Est: ${formatEstimate(sub.estimate_hours)}</span>
        <span>·</span>
        <span class="timer" data-sub-timer="${sub.id}">${formatHMS(liveTimerSeconds(sub))}</span>
      </div>
      <button class="timer-btn ${isRunning ? 'running' : ''}" data-timer-btn="${sub.id}" title="${isRunning ? 'Pause' : 'Start'}">
        ${isRunning ? '⏸' : '▶'}
      </button>
    </div>
  `;

  const select = row.querySelector('.status-select');
  select.value = sub.status;
  select.addEventListener('change', (e) => {
    e.stopPropagation();
    setSubtaskStatus(task.id, sub.id, select.value);
  });
  select.addEventListener('click', (e) => e.stopPropagation());

  row.querySelector(`[data-timer-btn="${sub.id}"]`).addEventListener('click', (e) => {
    e.stopPropagation();
    if (isRunning) {
      // Pause/Stop → flip the subtask back to "To Do" (which also stops the
      // timer via setSubtaskStatus).
      setSubtaskStatus(task.id, sub.id, 'To Do');
    } else {
      // Play → flip the subtask to "In Progress" (which auto-starts the timer
      // and pauses any other running one via setSubtaskStatus).
      setSubtaskStatus(task.id, sub.id, 'In Progress');
    }
  });

  return row;
}

function formatEstimate(h) {
  if (h === undefined || h === null) return '—';
  if (h === Math.floor(h)) return `${h}h`;
  return `${h}h`;
}

function escapeHtml(s) {
  if (s === undefined || s === null) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ---- Status setting ----
function setSubtaskStatus(taskId, subtaskId, newStatus) {
  const sub = findSubtask(taskId, subtaskId);
  if (!sub) return;
  if (!STATUS_CYCLE.includes(newStatus)) return;

  const prevStatus = sub.status;
  sub.status = newStatus;

  if (newStatus === 'In Progress') {
    startTimerFor(taskId, subtaskId);
  } else {
    if (state.activeTimer && state.activeTimer.subtaskId === subtaskId) stopTimer();
  }

  // Push the SUBTASK status to ClickUp (not the parent). The parent's local
  // status still gets recomputed for sorting/visuals, but we deliberately do
  // NOT push it to ClickUp — otherwise pausing a subtask demotes the parent
  // task to "To Do" in ClickUp, which is wrong. Parent task status syncs
  // only when the user explicitly changes the parent's dropdown.
  if (prevStatus !== newStatus) pushStatusIfLinked(sub);
  recomputeParentStatus(taskId);

  saveToDisk();
  render();
}

function setParentStatus(taskId, newStatus) {
  const t = findTask(taskId);
  if (!t) return;
  if (!STATUS_CYCLE.includes(newStatus)) return;
  const prevStatus = t.status;
  t.status = newStatus;
  if (newStatus === 'Done' && state.activeTimer && state.activeTimer.taskId === taskId) {
    stopTimer();
  }
  if (prevStatus !== newStatus) pushStatusIfLinked(t);
  saveToDisk();
  render();
}

function deleteTask(taskId) {
  const t = findTask(taskId);
  if (!t) return;
  if (state.activeTimer && state.activeTimer.taskId === taskId) {
    state.activeTimer = null;
    // Clear any active_timer flags on subtasks of this task
    for (const s of t.subtasks) delete s.active_timer;
  }
  t.deleted_at = new Date().toISOString();
  state.expanded.delete(taskId);
  saveToDisk();
  render();
  showToast('Task moved to archive');
}

function restoreTask(taskId) {
  const t = findTask(taskId);
  if (!t) return;
  delete t.deleted_at;
  saveToDisk();
  render();
  showToast('Task restored');
}

function purgeTask(taskId) {
  state.data.tasks = state.data.tasks.filter(t => t.id !== taskId);
  state.expanded.delete(taskId);
  saveToDisk();
  render();
  showToast('Task permanently deleted');
}

function visibleTasks() {
  // In Progress always pinned to top; otherwise preserve insertion order.
  return state.data.tasks
    .filter(t => !t.deleted_at)
    .map((t, i) => ({ t, i }))
    .sort((a, b) => {
      const aIP = a.t.status === 'In Progress' ? 0 : 1;
      const bIP = b.t.status === 'In Progress' ? 0 : 1;
      if (aIP !== bIP) return aIP - bIP;
      return a.i - b.i;
    })
    .map(x => x.t);
}

function archivedTasks() {
  return state.data.tasks
    .filter(t => !!t.deleted_at)
    .sort((a, b) => (b.deleted_at || '').localeCompare(a.deleted_at || ''));
}

function recomputeParentStatus(taskId) {
  const t = findTask(taskId);
  if (!t) return;
  const all = t.subtasks;
  if (all.every(s => s.status === 'Done')) t.status = 'Done';
  else if (all.some(s => s.status === 'In Progress')) t.status = 'In Progress';
  else t.status = 'To Do';
}

// ---- Live tick (every second, only update timer numbers; don't re-render whole UI) ----
function tick() {
  if (!state.activeTimer) {
    // Still update non-running displays once if needed; nothing to do otherwise.
    return;
  }
  const { taskId, subtaskId } = state.activeTimer;
  // Update subtask timer text
  const subEl = document.querySelector(`[data-sub-timer="${subtaskId}"]`);
  if (subEl) {
    const sub = findSubtask(taskId, subtaskId);
    if (sub) subEl.textContent = formatHMS(liveTimerSeconds(sub));
  }
  // Update task total
  const taskEl = document.querySelector(`[data-task-timer="${taskId}"]`);
  if (taskEl) {
    const t = findTask(taskId);
    if (t) taskEl.textContent = formatHMS(liveTaskTotalSeconds(t));
  }
}

function updateActiveIndicator() {
  const el = document.getElementById('active-indicator');
  const nameEl = document.getElementById('active-task-name');
  if (!state.activeTimer) {
    el.classList.add('hidden');
    return;
  }
  const sub = findSubtask(state.activeTimer.taskId, state.activeTimer.subtaskId);
  if (!sub) {
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');
  nameEl.textContent = `${sub.phase || ''} ${sub.title}`.trim();
}

function updateFooter() {
  const el = document.getElementById('footer-status');
  const live = state.data.tasks.filter(t => !t.deleted_at);
  const total = live.length;
  const subs = live.reduce((n, t) => n + t.subtasks.length, 0);
  const archived = state.data.tasks.length - live.length;
  let txt = `${total} task${total !== 1 ? 's' : ''} · ${subs} subtask${subs !== 1 ? 's' : ''}`;
  if (archived > 0) txt += ` · ${archived} archived`;
  el.textContent = txt;
}

// ---- Load + reload ----
async function loadFromDisk() {
  try {
    const data = await window.api.readTasks();
    if (data && Array.isArray(data.tasks)) {
      state.data = data;
    } else {
      state.data = { tasks: [] };
    }

    // Adopt active_timer flag if present in file (e.g. set by external editor)
    // Skip archived tasks so a stale flag on a deleted task doesn't restart its timer.
    let adopted = null;
    for (const t of state.data.tasks) {
      if (t.deleted_at) {
        for (const s of t.subtasks) delete s.active_timer;
        continue;
      }
      for (const s of t.subtasks) {
        if (s.active_timer) {
          if (!adopted) adopted = { taskId: t.id, subtaskId: s.id };
          else delete s.active_timer; // only allow one
        }
      }
    }
    if (adopted && (!state.activeTimer || state.activeTimer.subtaskId !== adopted.subtaskId)) {
      // Don't double-charge time: startedAt starts fresh now (incremental
      // counter for saveToDisk). sessionStartedAt restores from disk so the
      // ClickUp log on the next stop still represents the full session.
      const now = Date.now();
      const sub = findSubtask(adopted.taskId, adopted.subtaskId);
      const sessionStartedAt = (sub && sub.active_timer_started_at) || now;
      state.activeTimer = {
        taskId: adopted.taskId,
        subtaskId: adopted.subtaskId,
        startedAt: now,
        sessionStartedAt
      };
    } else if (!adopted && state.activeTimer) {
      // External edit cleared the active timer
      state.activeTimer = null;
    }

    render();
  } catch (e) {
    console.error('load failed:', e);
  }
}

// ---- Markdown import ----
function genId() {
  return Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

// ---- Parser helpers ----
const MONTH_MAP = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
};

// Common timezone abbreviations → IANA names. The widget's display logic only
// needs an IANA string; abbreviations resolve to the right offset/DST.
const TZ_ABBR = {
  PHT: 'Asia/Manila',
  EDT: 'America/New_York', EST: 'America/New_York',
  CDT: 'America/Chicago', CST: 'America/Chicago',
  MDT: 'America/Denver', MST: 'America/Denver',
  PDT: 'America/Los_Angeles', PST: 'America/Los_Angeles',
  AKDT: 'America/Anchorage', AKST: 'America/Anchorage',
  HDT: 'Pacific/Honolulu', HST: 'Pacific/Honolulu',
  GMT: 'Europe/London', BST: 'Europe/London',
  WET: 'Europe/Lisbon', WEST: 'Europe/Lisbon',
  CET: 'Europe/Paris', CEST: 'Europe/Paris',
  EET: 'Europe/Athens', EEST: 'Europe/Athens',
  MSK: 'Europe/Moscow',
  IST: 'Asia/Kolkata',
  SGT: 'Asia/Singapore',
  HKT: 'Asia/Hong_Kong',
  JST: 'Asia/Tokyo',
  KST: 'Asia/Seoul',
  AEST: 'Australia/Sydney', AEDT: 'Australia/Sydney',
  NZST: 'Pacific/Auckland', NZDT: 'Pacific/Auckland',
  UTC: 'UTC'
};

function abbrToIANA(abbr) {
  if (!abbr) return null;
  return TZ_ABBR[abbr.toUpperCase()] || null;
}

function parseHours(s) {
  if (!s) return 0;
  const m = String(s).match(/(\d+(?:\.\d+)?)\s*h/i);
  return m ? parseFloat(m[1]) : 0;
}

function parseHMSToSeconds(s) {
  if (!s) return 0;
  const m = String(s).trim().match(/^(\d+):(\d{1,2}):(\d{1,2})$/);
  if (!m) return 0;
  return parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10);
}

function parseDateLoose(s, yearCtx) {
  if (!s) return '';
  const str = String(s).trim();
  // ISO date
  const iso = str.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  // "May 11" / "May 11 9:30 AM" / "May 11, 9:30 AM"
  const named = str.match(/([A-Za-z]{3,9})\s+(\d{1,2})/);
  if (named) {
    const month = MONTH_MAP[named[1].toLowerCase()];
    if (month) {
      const day = parseInt(named[2], 10);
      const yr = yearCtx || String(new Date().getFullYear());
      return `${yr}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  return '';
}

function normalizeStatus(s) {
  const v = String(s || '').trim().toLowerCase();
  if (!v) return 'To Do';
  if (v === 'done' || v === 'complete' || v === 'completed') return 'Done';
  if (v === 'in progress' || v === 'in-progress' || v === 'inprogress' || v === 'doing' || v === 'wip') return 'In Progress';
  return 'To Do';
}

function normalizePriority(s) {
  const v = String(s || '').trim().toLowerCase();
  if (v === 'urgent' || v === 'critical') return 'Urgent';
  if (v === 'high') return 'High';
  return 'Normal';
}

function findCol(headers, names) {
  for (const name of names) {
    const i = headers.findIndex(h => h.includes(name));
    if (i >= 0) return i;
  }
  return -1;
}

function parseTableLines(tableLines) {
  // Drop the separator row(s) like "|---|---|"
  const data = tableLines.filter(l => !/^\|[\s|:\-]+\|?$/.test(l));
  return data.map(l =>
    l.replace(/^\|/, '').replace(/\|\s*$/, '').split('|').map(c => c.trim())
  );
}

// Parses markdown into the tasks.json shape. Supports two formats:
//
// (A) Table format (the Tasq Tab generated brief):
//   # Task Title
//   | Field | Value |
//   |-------|-------|
//   | Client | Acme Corp |
//   | Priority | High |
//   | Due Date | 2026-05-12 |
//
//   ## Subtasks
//   | # | Subtask | Est | PHT Due | Client Due (EDT) | Status | Tracked |
//   |---|---------|-----|---------|------------------|--------|---------|
//   | P1.1 | Hero section | 2h | May 11 9:30 AM | May 10 9:30 PM | To Do | 00:00:00 |
//
// (B) Frontmatter / bullet format:
//   # Task Title
//   Client: Acme Corp
//   - [ ] P1.1 Subtask title | 2h | 2026-05-12
//
// Multiple tasks per file: separated by another `# Title` line.
function parseMarkdown(text) {
  const lines = text.split(/\r?\n/);
  const tasks = [];
  let current = null;
  let mode = 'meta'; // 'meta' | 'subtasks' | 'notes'
  let yearCtx = String(new Date().getFullYear());

  function applyMeta(rawKey, rawVal) {
    if (!current) return;
    const key = String(rawKey || '').toLowerCase().trim().replace(/\s+/g, ' ');
    const val = String(rawVal || '').trim();
    switch (key) {
      case 'client': current.client = val; break;
      case 'tz':
      case 'timezone':
      case 'client tz':
      case 'client timezone': {
        const iana = abbrToIANA(val) || val;
        if (iana) current.client_timezone = iana;
        break;
      }
      case 'priority': current.priority = normalizePriority(val); break;
      case 'status': current.status = normalizeStatus(val); break;
      case 'start':
      case 'start date': {
        const d = parseDateLoose(val, yearCtx);
        if (d) {
          current.start_date = d;
          const m = d.match(/^(\d{4})-/);
          if (m) yearCtx = m[1];
        }
        break;
      }
      case 'due':
      case 'due date': {
        const d = parseDateLoose(val, yearCtx);
        if (d) {
          current.due_date = d;
          const m = d.match(/^(\d{4})-/);
          if (m) yearCtx = m[1];
        }
        break;
      }
      case 'total estimate':
      case 'estimate':
        current.total_estimate_hours = parseHours(val) || current.total_estimate_hours;
        break;
      case 'total tracked':
      case 'tracked':
        current.timer_seconds = parseHMSToSeconds(val) || current.timer_seconds;
        break;
    }
  }

  function processTable(tableLines) {
    if (!current || tableLines.length === 0) return;
    const cells = parseTableLines(tableLines);
    if (!cells.length) return;

    if (mode === 'subtasks') {
      if (cells.length < 2) return;
      const headers = cells[0].map(h => h.toLowerCase());
      const idx = {
        phase: findCol(headers, ['#', 'phase']),
        title: findCol(headers, ['subtask', 'title', 'task']),
        est: findCol(headers, ['est', 'estimate']),
        phtDue: findCol(headers, ['pht due', 'pht', 'due']),
        clientDue: findCol(headers, ['client due', 'client time']),
        status: findCol(headers, ['status']),
        tracked: findCol(headers, ['tracked', 'timer'])
      };

      // Detect client TZ from "Client Due (EDT)" header
      if (idx.clientDue >= 0 && (current.client_timezone === 'UTC' || !current.client_timezone)) {
        const m = cells[0][idx.clientDue].match(/\(([A-Z]{2,5})\)/);
        if (m) {
          const iana = abbrToIANA(m[1]);
          if (iana) current.client_timezone = iana;
        }
      }

      for (let r = 1; r < cells.length; r++) {
        const row = cells[r];
        if (row.length === 0 || row.every(c => !c)) continue;
        const phase = (idx.phase >= 0 ? row[idx.phase] : '').trim();
        const title = (idx.title >= 0 ? row[idx.title] : (row[1] || row[0])).trim();
        if (!title) continue;
        const estimate = idx.est >= 0 ? parseHours(row[idx.est]) : 0;
        const status = idx.status >= 0 ? normalizeStatus(row[idx.status]) : 'To Do';
        const tracked = idx.tracked >= 0 ? parseHMSToSeconds(row[idx.tracked]) : 0;
        const due = idx.phtDue >= 0 ? parseDateLoose(row[idx.phtDue], yearCtx) : '';

        current.subtasks.push({
          id: 'sub_' + genId(),
          phase: phase || `P${current.subtasks.length + 1}`,
          title,
          estimate_hours: estimate,
          due_date: due,
          status,
          timer_seconds: tracked
        });
      }
    } else {
      // Metadata table: each row's first column = field, second = value.
      for (const row of cells) {
        if (row.length < 2) continue;
        const k = row[0].toLowerCase().trim();
        if (k === 'field' || k === '' || /^[\-:]+$/.test(k)) continue;
        applyMeta(row[0], row[1]);
      }
    }
  }

  function startTask(title) {
    closeCurrent();
    current = {
      id: 'task_' + genId(),
      title: title.trim(),
      client: '',
      client_timezone: 'UTC',
      priority: 'Normal',
      status: 'To Do',
      total_estimate_hours: 0,
      start_date: '',
      due_date: '',
      timer_seconds: 0,
      subtasks: []
    };
    mode = 'meta';
  }

  function closeCurrent() {
    if (!current) return;
    if (!current.due_date && current.subtasks.length) {
      const subDates = current.subtasks.map(s => s.due_date).filter(Boolean).sort();
      if (subDates.length) current.due_date = subDates[subDates.length - 1];
    }
    if (!current.total_estimate_hours) {
      current.total_estimate_hours = current.subtasks.reduce((n, s) => n + (s.estimate_hours || 0), 0);
    }
    for (const s of current.subtasks) {
      if (!s.due_date) s.due_date = current.due_date;
    }
    tasks.push(current);
  }

  let i = 0;
  while (i < lines.length) {
    const raw = lines[i];
    const line = raw.trim();

    // # Heading → new task
    const h1 = line.match(/^#\s+(.+)$/);
    if (h1) { startTask(h1[1]); i++; continue; }

    // ## Heading → section switch
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      const sec = h2[1].toLowerCase();
      if (/subtasks?/.test(sec)) mode = 'subtasks';
      else if (/notes?/.test(sec)) mode = 'notes';
      else mode = 'meta';
      i++; continue;
    }

    // Skip empties, horizontal rules, italic footers, bold-only labels
    if (line === '' || /^-{3,}$/.test(line) || /^\*[^*]+\*$/.test(line) || /^\*\*[^*]+\*\*$/.test(line)) {
      i++; continue;
    }

    if (!current) { i++; continue; }
    if (mode === 'notes') { i++; continue; }

    // Markdown table block
    if (line.startsWith('|')) {
      const buf = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        buf.push(lines[i].trim());
        i++;
      }
      processTable(buf);
      continue;
    }

    // Bullet subtask: - [ ] P1.1 Title | 2h | 2026-05-12
    const sub = line.match(/^[-*+]\s+\[([\sxX])\]\s+(.+)$/);
    if (sub) {
      const checked = /[xX]/.test(sub[1]);
      let body = sub[2].trim();
      let phase = '';
      let estimate = 0;
      let dueDate = '';

      const phaseMatch = body.match(/^(P\d+(?:\.\d+)?)\s+(.+)$/i);
      if (phaseMatch) {
        phase = phaseMatch[1].toUpperCase();
        body = phaseMatch[2].trim();
      }

      const pipeParts = body.split('|').map(s => s.trim());
      let title = pipeParts[0];
      for (let p = 1; p < pipeParts.length; p++) {
        const part = pipeParts[p];
        if (parseHours(part)) estimate = parseHours(part);
        else if (parseDateLoose(part, yearCtx)) dueDate = parseDateLoose(part, yearCtx);
      }

      if (estimate === 0 && !dueDate) {
        const parenMatch = title.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
        if (parenMatch) {
          title = parenMatch[1].trim();
          for (const part of parenMatch[2].split(/[,;]/).map(s => s.trim())) {
            if (parseHours(part)) estimate = parseHours(part);
            else if (parseDateLoose(part, yearCtx)) dueDate = parseDateLoose(part, yearCtx);
          }
        }
      }

      current.subtasks.push({
        id: 'sub_' + genId(),
        phase: phase || `P${current.subtasks.length + 1}`,
        title: title.trim(),
        estimate_hours: estimate,
        due_date: dueDate,
        status: checked ? 'Done' : 'To Do',
        timer_seconds: 0
      });
      i++; continue;
    }

    // Dual-timezone hint line: "🌐 EDT: ..." → infer client timezone
    if (current.client_timezone === 'UTC' || !current.client_timezone) {
      const tzLine = line.match(/\b([A-Z]{2,5})\s*[:]/);
      if (tzLine && tzLine[1] !== 'PHT') {
        const iana = abbrToIANA(tzLine[1]);
        if (iana) { current.client_timezone = iana; i++; continue; }
      }
    }

    // Old key:value meta in non-table form
    const meta = line.match(/^([A-Za-z][\w\s]*?):\s*(.+)$/);
    if (meta) { applyMeta(meta[1], meta[2]); i++; continue; }

    i++;
  }
  closeCurrent();
  return tasks;
}

async function importMarkdownText(text, sourceLabel) {
  const newTasks = parseMarkdown(text);
  if (!newTasks.length) throw new Error('No tasks found in ' + (sourceLabel || 'source'));
  const today = new Date().toISOString().slice(0, 10);
  for (const t of newTasks) {
    if (!t.due_date) t.due_date = today;
    for (const s of t.subtasks) {
      if (!s.due_date) s.due_date = t.due_date;
    }
  }
  state.data.tasks.push(...newTasks);
  await saveToDisk();
  render();
  return newTasks;
}

// ---- Manual task creation (import modal "+ New task") ----
// Reveals an inline form inside the import modal that lets the user create a
// task with title, client, due date, and 1-N subtasks. No file or URL.
function setupManualTaskForm() {
  const openBtn = document.getElementById('import-manual-btn');
  const form = document.getElementById('manual-form');
  const titleInput = document.getElementById('manual-title');
  const clientInput = document.getElementById('manual-client');
  const dueInput = document.getElementById('manual-due-date');
  const subtasksList = document.getElementById('manual-subtasks-list');
  const addSubtaskBtn = document.getElementById('manual-add-subtask-btn');
  const createBtn = document.getElementById('manual-create-btn');
  const cancelBtn = document.getElementById('manual-cancel-btn');
  if (!openBtn || !form) return;

  function resetForm() {
    titleInput.value = '';
    clientInput.value = '';
    dueInput.value = '';
    // Reset to one empty subtask row
    subtasksList.innerHTML = '';
    appendSubtaskRow();
  }

  function appendSubtaskRow() {
    const idx = subtasksList.querySelectorAll('.manual-subtask-row').length + 1;
    const row = document.createElement('div');
    row.className = 'manual-subtask-row';
    row.innerHTML = `
      <input type="text" class="manual-subtask-input" placeholder="Subtask ${idx}" autocomplete="off" />
      <button type="button" class="manual-subtask-remove" title="Remove subtask">×</button>
    `;
    row.querySelector('.manual-subtask-remove').addEventListener('click', () => {
      // Always keep at least one subtask row in the DOM
      if (subtasksList.querySelectorAll('.manual-subtask-row').length <= 1) {
        row.querySelector('.manual-subtask-input').value = '';
        return;
      }
      row.remove();
    });
    subtasksList.appendChild(row);
    row.querySelector('.manual-subtask-input').focus();
  }

  // Wire the initial subtask row's × button (it's in the HTML, not added dynamically)
  const initialRow = subtasksList.querySelector('.manual-subtask-row');
  if (initialRow) {
    initialRow.querySelector('.manual-subtask-remove').addEventListener('click', () => {
      if (subtasksList.querySelectorAll('.manual-subtask-row').length <= 1) {
        initialRow.querySelector('.manual-subtask-input').value = '';
        return;
      }
      initialRow.remove();
    });
  }

  openBtn.addEventListener('click', () => {
    form.classList.remove('hidden');
    openBtn.classList.add('hidden');
    titleInput.focus();
    setModalStatus('import-status', '');
  });

  addSubtaskBtn.addEventListener('click', appendSubtaskRow);

  cancelBtn.addEventListener('click', () => {
    form.classList.add('hidden');
    openBtn.classList.remove('hidden');
    resetForm();
    setModalStatus('import-status', '');
  });

  createBtn.addEventListener('click', () => {
    const title = titleInput.value.trim();
    if (!title) {
      setModalStatus('import-status', 'Task title is required', 'error');
      titleInput.focus();
      return;
    }
    const client = clientInput.value.trim();
    const due = dueInput.value; // YYYY-MM-DD string from <input type="date">
    const subtaskTitles = Array.from(subtasksList.querySelectorAll('.manual-subtask-input'))
      .map(i => i.value.trim())
      .filter(Boolean);

    const subtasks = subtaskTitles.length
      ? subtaskTitles.map((t) => ({
          id: genId(),
          title: t,
          phase: '',
          status: 'To Do',
          estimate_hours: 0,
          timer_seconds: 0
        }))
      : [{
          // Always at least one subtask so the timer/status UI has a target.
          id: genId(),
          title: title,
          phase: '',
          status: 'To Do',
          estimate_hours: 0,
          timer_seconds: 0
        }];

    const task = {
      id: genId(),
      title,
      client: client,
      client_timezone: 'UTC',
      priority: 'Normal',
      status: 'To Do',
      due_date: due || '',
      timer_seconds: 0,
      subtasks
    };

    state.data.tasks.push(task);
    state.pendingSave = true;
    saveToDisk();
    render();

    showToast(`Created "${title}"${subtasks.length > 1 || subtaskTitles.length ? ` with ${subtasks.length} subtask${subtasks.length !== 1 ? 's' : ''}` : ''}`);
    closeModal('import-modal');
    // Reset form for next time
    form.classList.add('hidden');
    openBtn.classList.remove('hidden');
    resetForm();
  });

  // Enter on title/client/due → move focus to next field or first subtask
  titleInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); clientInput.focus(); }
  });
  clientInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); dueInput.focus(); }
  });
  dueInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const firstSub = subtasksList.querySelector('.manual-subtask-input');
      if (firstSub) firstSub.focus();
    }
  });
  // Enter on a subtask input → add another subtask row
  subtasksList.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if (!e.target.classList.contains('manual-subtask-input')) return;
    e.preventDefault();
    if (e.target.value.trim()) {
      appendSubtaskRow();
    } else {
      createBtn.focus();
    }
  });
}

async function importMarkdownFile(file) {
  try {
    const text = await file.text();
    const newTasks = await importMarkdownText(text, file.name);
    const subCount = newTasks.reduce((n, t) => n + t.subtasks.length, 0);
    showToast(`Imported ${newTasks.length} task${newTasks.length !== 1 ? 's' : ''} (${subCount} subtask${subCount !== 1 ? 's' : ''})`);
    closeModal('import-modal');
  } catch (err) {
    console.error('import failed:', err);
    showToast('Import failed: ' + (err.message || err), true);
  }
}

// Detect a ClickUp task ID inside a URL. ClickUp task URLs look like:
//   https://app.clickup.com/t/<task_id>
//   https://app.clickup.com/<workspace>/v/li/<list>/t/<task_id>
//   https://app.clickup.com/t/<list>/<task_id>
function extractClickUpTaskId(url) {
  if (!/clickup\.com/i.test(url)) return null;
  const m = url.match(/\/t\/(?:[^\/?#]+\/)?([a-z0-9]+)(?:[\/?#]|$)/i);
  return m ? m[1] : null;
}

function clickupStatusToTasq(s) {
  const v = String(s || '').toLowerCase();
  if (v.includes('complete') || v.includes('done') || v.includes('closed')) return 'Done';
  if (v.includes('progress') || v.includes('doing') || v.includes('active')) return 'In Progress';
  return 'To Do';
}

function clickupPriorityToTasq(p) {
  const v = String(p || '').toLowerCase();
  if (v === 'urgent') return 'Urgent';
  if (v === 'high') return 'High';
  return 'Normal';
}

function epochMsToISODate(ms) {
  if (!ms) return '';
  const n = typeof ms === 'string' ? parseInt(ms, 10) : ms;
  if (!isFinite(n) || n <= 0) return '';
  return new Date(n).toISOString().slice(0, 10);
}

async function importClickUpTaskById(taskId) {
  const cfg = await window.api.readConfig();
  const cu = (cfg && cfg.clickup) || {};
  if (!cu.token) throw new Error('Configure ClickUp token in settings (⚙) first');
  const res = await window.api.clickupTask(cu.token, taskId);
  if (!res.ok) throw new Error(res.error || 'ClickUp fetch failed');
  const t = res.task;
  // Workspace check: the task's team_id must match the configured team_id,
  // otherwise the start API will silently accept calls and never start a
  // visible timer in the UI. This is the #1 cause of "synced but stays 0:00".
  if (cu.teamId && t.team_id && String(t.team_id) !== String(cu.teamId)) {
    throw new Error(`Task is in workspace ${t.team_id}, but TasQ Tab is connected to workspace ${cu.teamId}. Open ⚙ Settings → Detect → pick the right workspace, or import a task from the connected workspace.`);
  }
  // ClickUp time_estimate is in milliseconds. Convert to hours.
  const estHours = t.time_estimate ? Math.round((t.time_estimate / 3600000) * 10) / 10 : 0;
  const trackedSec = t.time_spent ? Math.round(t.time_spent / 1000) : 0;
  const newTask = {
    id: 'task_' + genId(),
    title: t.name,
    client: '',
    client_timezone: 'UTC',
    priority: clickupPriorityToTasq(t.priority),
    status: clickupStatusToTasq(t.status),
    total_estimate_hours: estHours,
    start_date: epochMsToISODate(t.start_date),
    due_date: epochMsToISODate(t.due_date),
    timer_seconds: trackedSec,
    clickup_task_id: t.id,
    clickup_url: t.url,
    clickup_team_id: t.team_id || null,
    subtasks: (t.subtasks || []).map((s, i) => ({
      id: 'sub_' + genId(),
      phase: `P${i + 1}`,
      title: s.name,
      estimate_hours: s.time_estimate ? Math.round((s.time_estimate / 3600000) * 10) / 10 : 0,
      due_date: epochMsToISODate(s.due_date) || epochMsToISODate(t.due_date),
      status: clickupStatusToTasq(s.status),
      timer_seconds: s.time_spent ? Math.round(s.time_spent / 1000) : 0,
      clickup_task_id: s.id
    }))
  };
  // If ClickUp gave us no subtasks, leave the array empty — TasQ Tab handles 0-sub tasks.
  state.data.tasks.push(newTask);
  await saveToDisk();
  render();
  return newTask;
}

async function importFromURL(url) {
  url = String(url || '').trim();
  if (!url) throw new Error('URL is empty');
  if (!/^https?:\/\//i.test(url)) throw new Error('URL must start with http:// or https://');

  const cuId = extractClickUpTaskId(url);
  if (cuId) {
    const t = await importClickUpTaskById(cuId);
    return { type: 'clickup', tasks: [t] };
  }

  // Fallback: fetch as text and run through the markdown parser.
  const res = await window.api.fetchUrl(url);
  if (!res.ok) throw new Error(res.error || 'Fetch failed');
  const tasks = await importMarkdownText(res.text, url);
  return { type: 'markdown', tasks };
}

// ---- Modal helpers ----
function openModal(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove('hidden');
  el.setAttribute('aria-hidden', 'false');
  // Auto-focus the first interactive element
  const first = el.querySelector('input, select, button');
  if (first) try { first.focus(); } catch {}
}
function closeModal(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.add('hidden');
  el.setAttribute('aria-hidden', 'true');
}
function setModalStatus(id, msg, kind) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = msg || '';
  el.classList.remove('ok', 'error');
  if (kind) el.classList.add(kind);
}

// ---- Settings (ClickUp) ----
async function openSettingsModal() {
  // Pre-fill from saved config
  const cfg = await window.api.readConfig();
  const cu = (cfg && cfg.clickup) || {};
  document.getElementById('clickup-token').value = cu.token || '';
  const sel = document.getElementById('clickup-team-select');
  sel.innerHTML = '';
  if (cu.teamId) {
    const opt = document.createElement('option');
    opt.value = cu.teamId;
    opt.textContent = cu.teamName ? `${cu.teamName} (${cu.teamId})` : cu.teamId;
    opt.selected = true;
    sel.appendChild(opt);
  } else {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '— paste token + click Detect —';
    sel.appendChild(opt);
  }
  setModalStatus('settings-status', '');
  openModal('settings-modal');
}

async function detectTeams() {
  const token = document.getElementById('clickup-token').value.trim();
  if (!token) { setModalStatus('settings-status', 'Paste your token first', 'error'); return; }
  setModalStatus('settings-status', 'Contacting ClickUp…');
  const res = await window.api.clickupTeams(token);
  if (!res.ok) { setModalStatus('settings-status', res.error || 'Detect failed', 'error'); return; }
  const sel = document.getElementById('clickup-team-select');
  sel.innerHTML = '';
  if (!res.teams.length) {
    setModalStatus('settings-status', 'No teams visible to this token', 'error');
    return;
  }
  for (const t of res.teams) {
    const opt = document.createElement('option');
    opt.value = t.id;
    opt.textContent = `${t.name} (${t.id})`;
    sel.appendChild(opt);
  }
  setModalStatus('settings-status', `Found ${res.teams.length} team${res.teams.length !== 1 ? 's' : ''}`, 'ok');
}

async function saveSettings() {
  const token = document.getElementById('clickup-token').value.trim();
  const sel = document.getElementById('clickup-team-select');
  const teamId = sel.value;
  const teamName = sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].textContent : '';
  if (!token) { setModalStatus('settings-status', 'Token is required', 'error'); return; }
  if (!teamId) { setModalStatus('settings-status', 'Pick a team', 'error'); return; }
  await window.api.writeConfig({ clickup: { token, teamId, teamName } });
  setModalStatus('settings-status', 'Saved', 'ok');
  showToast('ClickUp connected');
  await reloadClickUpConfig();
  setTimeout(() => closeModal('settings-modal'), 600);
}

// ---- Per-task ClickUp link ----
let currentLinkingTaskId = null;

function openLinkModal(taskId) {
  const t = findTask(taskId);
  if (!t) return;
  currentLinkingTaskId = taskId;
  document.getElementById('link-task-name').textContent = `Task: ${t.title}`;
  document.getElementById('link-input').value = t.clickup_task_id || '';
  document.getElementById('link-unlink-btn').style.display = t.clickup_task_id ? '' : 'none';
  setModalStatus('link-status', '');
  openModal('link-modal');
}

async function saveLinkModal() {
  const id = currentLinkingTaskId;
  if (!id) return;
  const t = findTask(id);
  if (!t) return;
  const raw = document.getElementById('link-input').value.trim();
  if (!raw) { setModalStatus('link-status', 'Paste a URL or ID', 'error'); return; }
  const cuId = extractClickUpTaskId(raw) || (/^[a-z0-9]+$/i.test(raw) ? raw : null);
  if (!cuId) { setModalStatus('link-status', 'Could not extract a ClickUp task ID from that input', 'error'); return; }

  // If ClickUp is configured, verify the task exists in the right workspace.
  const cu = state.clickupConfig;
  if (cu && cu.token) {
    setModalStatus('link-status', 'Verifying with ClickUp…');
    const res = await window.api.clickupTask(cu.token, cuId);
    if (!res.ok) {
      setModalStatus('link-status', `ClickUp: ${res.error || 'task not found'}`, 'error');
      return;
    }
    if (cu.teamId && res.task.team_id && String(res.task.team_id) !== String(cu.teamId)) {
      setModalStatus('link-status', `That task is in workspace ${res.task.team_id}, but TasQ Tab is connected to ${cu.teamId}. Switch workspace in ⚙ Settings first.`, 'error');
      return;
    }
    t.clickup_task_id = cuId;
    t.clickup_url = res.task.url;
    t.clickup_team_id = res.task.team_id;
  } else {
    // No config yet — save the ID anyway, verification happens at sync time.
    t.clickup_task_id = cuId;
  }
  await saveToDisk();
  render();
  showToast(`Linked "${t.title.slice(0, 40)}" to ClickUp ${cuId.slice(0, 8)}…`);
  closeModal('link-modal');
}

async function unlinkTask() {
  const id = currentLinkingTaskId;
  if (!id) return;
  const t = findTask(id);
  if (!t) return;
  delete t.clickup_task_id;
  delete t.clickup_url;
  delete t.clickup_team_id;
  await saveToDisk();
  render();
  showToast('Unlinked from ClickUp');
  closeModal('link-modal');
}

// ---- Diagnose ClickUp realtime (settings modal) ----
async function diagnoseClickUpRealtime() {
  const cfg = state.clickupConfig;
  if (!cfg || !cfg.token || !cfg.teamId) {
    setModalStatus('settings-status', 'Save your token + workspace first', 'error');
    return;
  }
  const linked = state.data.tasks.find(t => t.clickup_task_id && !t.deleted_at);
  if (!linked) {
    setModalStatus('settings-status', 'Link at least one task first (🔗 on a task card)', 'error');
    return;
  }
  setModalStatus('settings-status', `Probing scheduling/v1 endpoint on "${linked.title}"…`);
  const res = await window.api.clickupDiagnoseRealtime(cfg.token, cfg.teamId, linked.clickup_task_id);
  console.log('[ClickUp] diagnose response:', res);

  // Build a compact human summary
  const lines = [];
  const t1 = res.tests && res.tests[0];
  if (t1) {
    if (t1.ok) {
      lines.push(`✓ scheduling/v1 start accepted PAT auth (status ${t1.status}).`);
      lines.push(`  Working body shape: ${JSON.stringify(t1.bodyShape)}`);
      lines.push(`  → realtime endpoint usable; switch coming next build.`);
    } else if (t1.attempts && t1.attempts.length) {
      const codes = [...new Set(t1.attempts.map(a => a.status).filter(Boolean))].join(', ');
      lines.push(`✗ scheduling/v1 start: PAT not accepted (status ${codes || '?'}).`);
      lines.push(`  → That endpoint needs browser session cookies. We stay on v2.`);
    } else {
      lines.push(`✗ scheduling/v1 start: ${t1.error || 'unknown'}`);
    }
  }
  const t3 = res.tests && res.tests[2];
  if (t3) {
    if (t3.ok && t3.body && t3.body.data) {
      lines.push(`v2 /current shows running entry: task ${t3.body.data.task && t3.body.data.task.id || '?'}.`);
    } else {
      lines.push(`v2 /current shows no running entry.`);
    }
  }
  lines.push('Full response logged to DevTools console.');
  setModalStatus('settings-status', lines.join('\n'), res.tests[0] && res.tests[0].ok ? 'ok' : 'error');
}

// ---- Test ClickUp logging (settings modal) ----
async function testClickUpLogging() {
  const cfg = state.clickupConfig;
  if (!cfg || !cfg.token || !cfg.teamId) {
    setModalStatus('settings-status', 'Save your token + workspace first', 'error');
    return;
  }
  const linked = state.data.tasks.find(t => t.clickup_task_id && !t.deleted_at);
  if (!linked) {
    setModalStatus('settings-status', 'Link at least one task to ClickUp first (🔗 on a task card)', 'error');
    return;
  }
  setModalStatus('settings-status', `Logging a 1-minute test entry on "${linked.title}"…`);
  const now = Date.now();
  const res = await window.api.clickupCreateEntry(cfg.token, cfg.teamId, {
    taskId: linked.clickup_task_id,
    startMs: now - 60000,
    durationMs: 60000,
    description: 'TasQ Tab — test entry'
  });
  console.log('[ClickUp] test logging response:', res);
  if (res.ok) {
    const entryId = res.data && res.data.data && res.data.data.id ? String(res.data.data.id).slice(0, 8) : '';
    setModalStatus('settings-status', `Success ✓ Entry ${entryId} created on "${linked.title}". Open the task in ClickUp → Time tracked tab to confirm.`, 'ok');
  } else {
    setModalStatus('settings-status', `Failed: ${res.error || 'unknown'}\nFull response in DevTools console.`, 'error');
  }
}

// ---- Google Calendar ----
// Flow: user pastes Google OAuth Desktop client id/secret → Connect button
// opens browser → user signs in → we receive tokens via 127.0.0.1 loopback →
// access_token + refresh_token saved to config.json under `gcal`.
// Polling refreshes events every 5 minutes (and on demand via ↻ button).

let gcalPollInterval = null;

async function ensureGcalAccessToken() {
  const cfg = await window.api.readConfig();
  const gc = cfg && cfg.gcal;
  if (!gc || !gc.refreshToken || !gc.clientId || !gc.clientSecret) return null;
  const now = Date.now();
  // If access token is still valid for >60s, reuse it.
  if (gc.accessToken && gc.expiresAt && gc.expiresAt > now + 60000) {
    return gc.accessToken;
  }
  const res = await window.api.gcalRefresh(gc.clientId, gc.clientSecret, gc.refreshToken);
  if (!res.ok) {
    console.error('[gcal] refresh failed:', res.error);
    return null;
  }
  const accessToken = res.tokens.access_token;
  const expiresAt = now + (res.tokens.expires_in || 3600) * 1000;
  await window.api.writeConfig({ gcal: { ...gc, accessToken, expiresAt } });
  return accessToken;
}

function fmtEventTime(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short', hour: 'numeric', minute: '2-digit', hour12: true
  }).format(d);
}

// ---- ICS parser (RFC 5545, single-event focus) ----
// Minimal, dependency-free. Handles:
//   - line unfolding (lines starting with space/tab continue prior line)
//   - VEVENT extraction
//   - UID, SUMMARY, LOCATION, DESCRIPTION (with \n \, \; \\ unescaping)
//   - DTSTART / DTEND with TZID parameter and VALUE=DATE (all-day)
//   - RRULE detection (NOT expansion — first occurrence only, flagged recurring)
// Drops events outside the next 24h window (matching gcal:listEvents).
function unescapeIcsText(s) {
  if (!s) return '';
  return s
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}

function icsDateToISO(value, tzid) {
  // value forms:
  //   20260601T140000Z    -> UTC instant
  //   20260601T140000     -> floating or TZID-qualified
  //   20260601            -> all-day (date-only)
  if (!value) return null;
  const v = value.trim();
  if (/^\d{8}$/.test(v)) {
    // Date-only -> return as YYYY-MM-DD; caller decides {date} vs {dateTime}
    return `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`;
  }
  const m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!m) return null;
  const [, y, mo, d, hh, mm, ss, z] = m;
  if (z === 'Z') {
    return new Date(Date.UTC(+y, +mo - 1, +d, +hh, +mm, +ss)).toISOString();
  }
  // TZID-qualified or floating. Resolve TZID via existing TZ_ABBR map; if it
  // looks like an IANA name (contains '/'), use it directly via Intl. If
  // unresolvable, treat as UTC.
  let ianaTz = null;
  if (tzid) {
    if (tzid.includes('/')) ianaTz = tzid;
    else ianaTz = abbrToIANA(tzid);
  }
  if (!ianaTz) {
    // Treat as UTC — wrong in absolute terms but predictable; user can re-import with TZID.
    return new Date(Date.UTC(+y, +mo - 1, +d, +hh, +mm, +ss)).toISOString();
  }
  // Build a UTC instant such that, when formatted in ianaTz, it shows the
  // wall-clock time the .ics intended. Probe with Intl.DateTimeFormat and
  // adjust by the resulting offset.
  const targetMs = Date.UTC(+y, +mo - 1, +d, +hh, +mm, +ss);
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: ianaTz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
  const parts = fmt.formatToParts(new Date(targetMs));
  const get = (t) => +(parts.find(p => p.type === t) || {}).value || 0;
  const localMs = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  const offset = localMs - targetMs;
  return new Date(targetMs - offset).toISOString();
}

function parseIcs(text) {
  if (!text || typeof text !== 'string') return { events: [] };

  // 1. Unfold lines (RFC 5545 §3.1)
  const raw = text.replace(/\r\n/g, '\n').split('\n');
  const lines = [];
  for (const line of raw) {
    if (/^[ \t]/.test(line) && lines.length) {
      lines[lines.length - 1] += line.slice(1);
    } else {
      lines.push(line);
    }
  }

  // 2. Walk VEVENT blocks
  const events = [];
  let cur = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === 'BEGIN:VEVENT') {
      cur = {};
      continue;
    }
    if (trimmed === 'END:VEVENT') {
      if (cur) events.push(cur);
      cur = null;
      continue;
    }
    if (!cur) continue;

    // Split "PROP[;PARAMS]:VALUE"
    const colonIdx = line.indexOf(':');
    if (colonIdx < 0) continue;
    const head = line.slice(0, colonIdx);
    const value = line.slice(colonIdx + 1);
    const [propRaw, ...paramParts] = head.split(';');
    const prop = (propRaw || '').toUpperCase();
    const params = {};
    for (const p of paramParts) {
      const eq = p.indexOf('=');
      if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1);
    }

    if (prop === 'UID') cur.uid = value.trim();
    else if (prop === 'SUMMARY') cur.summary = unescapeIcsText(value);
    else if (prop === 'LOCATION') cur.location = unescapeIcsText(value);
    else if (prop === 'DESCRIPTION') cur.description = unescapeIcsText(value);
    else if (prop === 'RRULE') cur._rrule = value.trim();
    else if (prop === 'DTSTART') {
      cur._startRaw = value.trim();
      cur._startTzid = params.TZID || null;
      cur._startIsDate = params.VALUE === 'DATE' || /^\d{8}$/.test(value.trim());
    } else if (prop === 'DTEND') {
      cur._endRaw = value.trim();
      cur._endTzid = params.TZID || null;
      cur._endIsDate = params.VALUE === 'DATE' || /^\d{8}$/.test(value.trim());
    }
  }

  // 3. Normalize -> Google Calendar API shape. Imported events show ALL future
  // events (no horizon cap) — the user explicitly chose what to import.
  const now = Date.now();
  const normalized = [];
  for (const ev of events) {
    if (!ev._startRaw) continue;

    let start, end, startMs;
    if (ev._startIsDate) {
      const dateStr = icsDateToISO(ev._startRaw, null);
      if (!dateStr) continue;
      start = { date: dateStr };
      // For all-day events, treat start-of-day UTC as the reference for filtering.
      startMs = new Date(dateStr + 'T00:00:00Z').getTime();
      if (ev._endRaw) {
        const endDate = icsDateToISO(ev._endRaw, null);
        if (endDate) end = { date: endDate };
      }
    } else {
      const iso = icsDateToISO(ev._startRaw, ev._startTzid);
      if (!iso) continue;
      start = { dateTime: iso };
      startMs = new Date(iso).getTime();
      if (ev._endRaw) {
        const endIso = icsDateToISO(ev._endRaw, ev._endTzid);
        if (endIso) end = { dateTime: endIso };
      }
    }

    // Drop past events only — no upper horizon.
    if (!isFinite(startMs) || startMs < now) continue;

    normalized.push({
      uid: ev.uid || genId(),
      summary: ev.summary || '(no title)',
      start,
      end: end || start,
      location: ev.location || '',
      description: ev.description || '',
      recurring: !!ev._rrule,
      source: 'imported'
    });
  }

  return { events: normalized };
}

// Format the bottom detail line for an event (line 3 of the 3-line view).
// Picks the most useful info, in priority order: location > sourceFile (imports)
// > attendee summary (oauth) > description excerpt > nothing.
function fmtEventDetail(e) {
  if (e.location) return '@ ' + e.location;
  if (e.source === 'imported' && e.sourceFile) return 'from ' + e.sourceFile;
  if (e.attendees && e.attendees.length) {
    const names = e.attendees.slice(0, 3).map(a => a.displayName || a.email).filter(Boolean).join(', ');
    if (names) return 'with ' + names + (e.attendees.length > 3 ? ` +${e.attendees.length - 3}` : '');
  }
  if (e.description) return String(e.description).replace(/\s+/g, ' ').slice(0, 80);
  return '';
}

function renderCalendarPanel() {
  const list = document.getElementById('gcal-list');
  if (!list) return;

  // Merge OAuth + imported events. Tag both with `source` so renderer can branch.
  const oauthEvents = (state.lastGcalEvents || []).map(e => ({ ...e, source: 'oauth' }));
  const importedEvents = (state.importedEvents || []).map(e => ({ ...e, source: 'imported' }));
  const merged = oauthEvents.concat(importedEvents);

  if (!merged.length) {
    list.innerHTML = '<div class="gcal-empty">No upcoming events.</div>';
    updateGcalScrollIndicator();
    return;
  }

  // Sort chronologically ascending (earliest first).
  const startMsOf = (e) => {
    const s = e.start && (e.start.dateTime || e.start.date);
    return s ? new Date(s).getTime() : 0;
  };
  merged.sort((a, b) => startMsOf(a) - startMsOf(b));

  // OAuth events are capped to 8 by the API itself (gcalListEvents maxResults=8).
  // Imported events show ALL upcoming — list is scrollable via CSS max-height.
  const now = Date.now();
  list.innerHTML = '';
  for (const e of merged) {
    const startRaw = e.start && (e.start.dateTime || e.start.date);
    const endRaw   = e.end   && (e.end.dateTime   || e.end.date);
    const startMs = startRaw ? new Date(startRaw).getTime() : 0;
    const endMs   = endRaw   ? new Date(endRaw).getTime()   : 0;
    const isHappeningNow = startMs <= now && endMs > now;
    const isAllDay = !!(e.start && e.start.date && !e.start.dateTime);
    const timeBase = isAllDay ? 'all-day' : fmtEventTime(startRaw);
    const timeLabel = e.source === 'imported' ? `📎 ${timeBase}` : timeBase;
    const detailLine = fmtEventDetail(e);

    const row = document.createElement('div');
    row.className = 'gcal-item' + (isHappeningNow ? ' now' : '') + (e.source === 'imported' ? ' gcal-item-imported' : '');

    const tipParts = [e.summary || '(no title)'];
    if (e.location) tipParts.push('@ ' + e.location);
    if (e.attendees && e.attendees.length) {
      const names = e.attendees.slice(0, 5).map(a => a.displayName || a.email).filter(Boolean).join(', ');
      if (names) tipParts.push('with ' + names + (e.attendees.length > 5 ? ` +${e.attendees.length - 5}` : ''));
    }
    if (e.description) tipParts.push('— ' + String(e.description).slice(0, 200));
    if (e.source === 'imported' && e.sourceFile) tipParts.push('From: ' + e.sourceFile);
    if (e.source === 'oauth') tipParts.push('Click to open in Google Calendar');
    row.title = tipParts.join('\n');

    const recurringTag = e.recurring
      ? ' <span class="gcal-recurring-tag" title="Recurring event — only the first occurrence is shown in v1">↻</span>'
      : '';
    const deleteBtn = e.source === 'imported'
      ? `<button class="gcal-delete-btn" data-imported-uid="${escapeHtml(e.uid)}" title="Remove this imported event">×</button>`
      : '';

    row.innerHTML = `
      <div class="gcal-time-row">${escapeHtml(timeLabel)}${recurringTag}</div>
      <div class="gcal-summary">${escapeHtml(e.summary || '(no title)')}</div>
      <div class="gcal-detail">${escapeHtml(detailLine)}</div>
      ${deleteBtn}
    `;

    if (e.source === 'oauth' && e.htmlLink) {
      row.addEventListener('click', () => {
        window.api.openExternal(e.htmlLink).catch(() => {});
      });
    }

    if (e.source === 'imported') {
      const btn = row.querySelector('.gcal-delete-btn');
      if (btn) {
        btn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          state.importedEvents = state.importedEvents.filter(x => x.uid !== e.uid);
          await window.api.writeImportedEvents({ events: state.importedEvents });
          renderCalendarPanel();
        });
      }
    }

    list.appendChild(row);
  }

  updateGcalScrollIndicator();
}

// Shows/hides the scroll-down arrow attached to the calendar panel based on
// whether there's more content below the current scroll position.
function updateGcalScrollIndicator() {
  const list = document.getElementById('gcal-list');
  const arrow = document.getElementById('gcal-scroll-arrow');
  if (!list || !arrow) return;
  // Defer to next frame so layout is settled.
  requestAnimationFrame(() => {
    const scrollable = list.scrollHeight > list.clientHeight + 2;
    const atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 4;
    arrow.classList.toggle('visible', scrollable && !atBottom);
  });
}

// Backwards-compat shim — the only existing call site is loadGcalEvents.
// Keeping the name avoids touching more code paths than necessary; the shim
// just funnels OAuth events into state and delegates to renderCalendarPanel.
function renderGcalEvents(events) {
  state.lastGcalEvents = events || [];
  renderCalendarPanel();
}

async function loadGcalEvents(manual) {
  const refreshBtn = document.getElementById('gcal-refresh-btn');
  const statusEl = document.getElementById('gcal-status');
  const accessToken = await ensureGcalAccessToken();
  if (!accessToken) {
    if (statusEl) statusEl.textContent = 'Not connected';
    return;
  }
  if (refreshBtn) refreshBtn.classList.add('spinning');
  if (statusEl) statusEl.textContent = 'Refreshing…';
  try {
    const res = await window.api.gcalListEvents(accessToken, 24);
    if (!res.ok) {
      if (statusEl) statusEl.textContent = 'Error';
      if (manual) showToast(`Calendar: ${res.error || 'fetch failed'}`, true);
      console.error('[gcal] listEvents:', res);
      return;
    }
    renderGcalEvents(res.events);
    if (statusEl) {
      const stamp = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date());
      statusEl.textContent = `Updated ${stamp}`;
    }
  } finally {
    if (refreshBtn) refreshBtn.classList.remove('spinning');
  }
}

async function connectGoogleCalendar() {
  const clientId = document.getElementById('gcal-client-id').value.trim();
  const clientSecret = document.getElementById('gcal-client-secret').value.trim();
  if (!clientId || !clientSecret) {
    setModalStatus('gcal-settings-status', 'Paste both client ID and secret', 'error');
    return;
  }
  setModalStatus('gcal-settings-status', 'Opening browser — sign in with Google…');
  const res = await window.api.gcalStartAuth(clientId, clientSecret);
  if (!res.ok) {
    setModalStatus('gcal-settings-status', `Auth failed: ${res.error || 'unknown'}`, 'error');
    return;
  }
  const tokens = res.tokens || {};
  if (!tokens.refresh_token) {
    setModalStatus('gcal-settings-status', 'No refresh token returned. Try revoking access at myaccount.google.com → Third-party apps and reconnect.', 'error');
    return;
  }
  const expiresAt = Date.now() + (tokens.expires_in || 3600) * 1000;
  await window.api.writeConfig({
    gcal: {
      clientId, clientSecret,
      refreshToken: tokens.refresh_token,
      accessToken: tokens.access_token,
      expiresAt
    }
  });
  setModalStatus('gcal-settings-status', '✓ Connected. Loading events…', 'ok');
  await loadGcalEvents(true);
  startGcalPolling();
  showToast('Google Calendar connected');
}

async function disconnectGoogleCalendar() {
  if (!confirm('Disconnect Google Calendar? You can reconnect anytime.')) return;
  await window.api.writeConfig({ gcal: null });
  document.getElementById('gcal-client-id').value = '';
  document.getElementById('gcal-client-secret').value = '';
  setModalStatus('gcal-settings-status', 'Disconnected', 'ok');
  state.lastGcalEvents = [];
  renderCalendarPanel(); // imported events (if any) still show
  const statusEl = document.getElementById('gcal-status');
  if (statusEl) statusEl.textContent = 'Not connected';
  stopGcalPolling();
}

function startGcalPolling() {
  if (gcalPollInterval) clearInterval(gcalPollInterval);
  gcalPollInterval = setInterval(() => loadGcalEvents(false), 5 * 60 * 1000);
}
function stopGcalPolling() {
  if (gcalPollInterval) { clearInterval(gcalPollInterval); gcalPollInterval = null; }
}

async function initGoogleCalendar() {
  const cfg = await window.api.readConfig();
  const gc = cfg && cfg.gcal;
  if (!gc || !gc.refreshToken) {
    // No OAuth — render anyway so any imported events still show.
    renderCalendarPanel();
    return;
  }
  // Pre-fill fields in case user opens settings later
  document.getElementById('gcal-client-id').value = gc.clientId || '';
  document.getElementById('gcal-client-secret').value = gc.clientSecret || '';
  await loadGcalEvents(false);
  startGcalPolling();
}

// ---- Gmail (read-only inbox tile) ----
let gmailPollInterval = null;

async function ensureGmailAccessToken() {
  const cfg = await window.api.readConfig();
  const gm = cfg && cfg.gmail;
  if (!gm || !gm.refreshToken || !gm.clientId || !gm.clientSecret) return null;
  const now = Date.now();
  if (gm.accessToken && gm.expiresAt && gm.expiresAt > now + 60000) {
    return gm.accessToken;
  }
  const res = await window.api.gmailRefresh(gm.clientId, gm.clientSecret, gm.refreshToken);
  if (!res.ok) {
    console.error('[gmail] refresh failed:', res.error);
    return null;
  }
  const accessToken = res.tokens.access_token;
  const expiresAt = now + (res.tokens.expires_in || 3600) * 1000;
  await window.api.writeConfig({ gmail: { ...gm, accessToken, expiresAt } });
  return accessToken;
}

function parseSender(fromHeader) {
  // Headers come as 'Name <email@x.com>' — extract the friendly part.
  if (!fromHeader) return '';
  const m = String(fromHeader).match(/^(.*?)\s*<.+>$/);
  if (m && m[1]) return m[1].trim().replace(/^"|"$/g, '');
  // No name part — return the email
  return String(fromHeader).trim();
}

function renderGmailMessages(messages) {
  const list = document.getElementById('gmail-list');
  if (!list) return;
  if (!messages || !messages.length) {
    list.innerHTML = '<div class="gmail-empty">📭 Inbox zero (no unread).</div>';
    return;
  }
  list.innerHTML = '';
  for (const m of messages.slice(0, 3)) {
    const row = document.createElement('div');
    row.className = 'gmail-item' + (m.unread ? ' unread' : '');
    const from = parseSender(m.from);
    row.innerHTML = `
      <div class="gmail-from">${escapeHtml(from)}</div>
      <div class="gmail-subject">${escapeHtml(m.subject || '(no subject)')}</div>
      <div class="gmail-snippet">${escapeHtml(m.snippet)}</div>
    `;
    row.title = [from, m.subject, m.snippet].filter(Boolean).join('\n') + '\n\nClick to open in Gmail';
    if (m.webUrl) {
      row.addEventListener('click', () => {
        window.api.openExternal(m.webUrl).catch(() => {});
      });
    }
    list.appendChild(row);
  }
}

async function loadGmailMessages(manual) {
  const refreshBtn = document.getElementById('gmail-refresh-btn');
  const statusEl = document.getElementById('gmail-status');
  const listEl = document.getElementById('gmail-list');

  const accessToken = await ensureGmailAccessToken();
  if (!accessToken) {
    if (statusEl) statusEl.textContent = 'Not connected';
    if (listEl) listEl.innerHTML = '<div class="gmail-empty">Open ⚙ Settings → 📧 Gmail to connect.</div>';
    if (manual) showToast('Gmail: not connected — open ⚙ Settings', true);
    return;
  }
  if (refreshBtn) refreshBtn.classList.add('spinning');
  if (statusEl) statusEl.textContent = 'Loading…';
  try {
    const res = await window.api.gmailListMessages(accessToken, 'in:inbox is:unread', 3);
    console.log('[gmail] listMessages response:', res);
    if (!res.ok) {
      const errText = `${res.error || 'fetch failed'}${res.status ? ' (HTTP ' + res.status + ')' : ''}`;
      if (statusEl) statusEl.textContent = 'Error';
      if (listEl) listEl.innerHTML =
        `<div class="gmail-empty">⚠ Gmail API error: ${escapeHtml(errText)}<br><br>` +
        `Most common fix: enable <strong>Gmail API</strong> in your Google Cloud project ` +
        `(APIs &amp; Services → Library → search "Gmail API" → Enable).<br>` +
        `If you already enabled it, click ⚙ → 📧 Gmail → Disconnect → reconnect.</div>`;
      showToast(`Gmail: ${errText}`, true);
      return;
    }
    const messages = res.messages || [];
    renderGmailMessages(messages);
    if (statusEl) {
      const stamp = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date());
      statusEl.textContent = messages.length
        ? `${messages.length} unread · ${stamp}`
        : `Inbox zero · ${stamp}`;
    }
  } catch (err) {
    console.error('[gmail] load error:', err);
    if (statusEl) statusEl.textContent = 'Error';
    showToast(`Gmail load error: ${err.message || err}`, true);
  } finally {
    if (refreshBtn) refreshBtn.classList.remove('spinning');
  }
}

async function connectGmail() {
  const clientId = document.getElementById('gmail-client-id').value.trim();
  const clientSecret = document.getElementById('gmail-client-secret').value.trim();
  if (!clientId || !clientSecret) {
    setModalStatus('gmail-settings-status', 'Paste both client ID and secret', 'error');
    return;
  }
  setModalStatus('gmail-settings-status', 'Opening browser — sign in with Google…');
  const res = await window.api.gmailStartAuth(clientId, clientSecret);
  if (!res.ok) {
    setModalStatus('gmail-settings-status', `Auth failed: ${res.error || 'unknown'}`, 'error');
    return;
  }
  const tokens = res.tokens || {};
  if (!tokens.refresh_token) {
    setModalStatus('gmail-settings-status', 'No refresh token returned. Revoke access at myaccount.google.com and reconnect.', 'error');
    return;
  }
  const expiresAt = Date.now() + (tokens.expires_in || 3600) * 1000;
  await window.api.writeConfig({
    gmail: {
      clientId, clientSecret,
      refreshToken: tokens.refresh_token,
      accessToken: tokens.access_token,
      expiresAt
    }
  });
  setModalStatus('gmail-settings-status', '✓ Connected. Loading inbox…', 'ok');
  await loadGmailMessages(true);
  startGmailPolling();
  showToast('Gmail connected');
}

async function disconnectGmail() {
  if (!confirm('Disconnect Gmail? You can reconnect anytime.')) return;
  await window.api.writeConfig({ gmail: null });
  document.getElementById('gmail-client-id').value = '';
  document.getElementById('gmail-client-secret').value = '';
  setModalStatus('gmail-settings-status', 'Disconnected', 'ok');
  const list = document.getElementById('gmail-list');
  if (list) list.innerHTML = '<div class="gmail-empty">Configure Gmail in ⚙ Settings to see recent inbox.</div>';
  const statusEl = document.getElementById('gmail-status');
  if (statusEl) statusEl.textContent = 'Not connected';
  stopGmailPolling();
}

function startGmailPolling() {
  if (gmailPollInterval) clearInterval(gmailPollInterval);
  // Gmail refresh every 2 minutes — quota is generous and inbox can change often.
  gmailPollInterval = setInterval(() => loadGmailMessages(false), 2 * 60 * 1000);
}
function stopGmailPolling() {
  if (gmailPollInterval) { clearInterval(gmailPollInterval); gmailPollInterval = null; }
}

async function initGmail() {
  const cfg = await window.api.readConfig();
  const gm = cfg && cfg.gmail;
  if (!gm || !gm.refreshToken) return;
  document.getElementById('gmail-client-id').value = gm.clientId || '';
  document.getElementById('gmail-client-secret').value = gm.clientSecret || '';
  await loadGmailMessages(false);
  startGmailPolling();
}

// ---- In-app sync log (so user doesn't need DevTools) ----
const syncLog = [];
const SYNC_LOG_MAX = 20;
function logSync(entry) {
  syncLog.push({ at: new Date().toISOString(), ...entry });
  while (syncLog.length > SYNC_LOG_MAX) syncLog.shift();
}
function showSyncLog() {
  const out = document.getElementById('sync-log-output');
  if (!out) return;
  if (!syncLog.length) {
    out.textContent = '(no sync attempts yet — click ▶ on a linked subtask)';
    const wrapper = document.getElementById('sync-log-wrapper');
  if (wrapper) wrapper.style.display = '';
    return;
  }
  const lines = syncLog.slice().reverse().map((e) => {
    const time = e.at.slice(11, 19);
    const head = `[${time}] ${e.kind}${e.ok ? ' ✓' : ' ✗'} ${e.via ? '(' + e.via + ')' : ''}`;
    const detail = JSON.stringify({ url: e.url, body: e.body, status: e.status, error: e.error, response: e.response }, null, 2);
    return head + '\n' + detail;
  });
  out.textContent = lines.join('\n\n');
  const wrapper = document.getElementById('sync-log-wrapper');
  if (wrapper) wrapper.style.display = '';
}

async function showRecentClickUpEntries() {
  const out = document.getElementById('sync-log-output');
  if (!out) return;
  const cfg = state.clickupConfig;
  if (!cfg || !cfg.token || !cfg.teamId) {
    out.textContent = '(ClickUp not configured)';
    const wrapper = document.getElementById('sync-log-wrapper');
  if (wrapper) wrapper.style.display = '';
    return;
  }
  out.textContent = 'Fetching last 24h of time entries from ClickUp…';
  const wrapper = document.getElementById('sync-log-wrapper');
  if (wrapper) wrapper.style.display = '';
  const res = await window.api.clickupRecentEntries(cfg.token, cfg.teamId, 1);
  if (!res.ok) {
    out.textContent = `Error fetching recent entries: ${res.error || 'unknown'}`;
    return;
  }
  const entries = res.entries || [];
  if (!entries.length) {
    out.textContent = 'No time entries in the last 24 hours.';
    return;
  }
  // Build a compact, readable list
  const lines = entries.slice(0, 20).map((e) => {
    const start = new Date(parseInt(e.start, 10));
    const durSec = Math.round(parseInt(e.duration, 10) / 1000);
    const durStr = formatShortDuration(durSec * 1000);
    const time = start.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    const task = e.task && e.task.name ? e.task.name.slice(0, 50) : '(unknown task)';
    const desc = e.description ? `"${e.description}"` : '(no description)';
    const src = e.source || 'unknown';
    const sourceTag =
      src === 'api_automatic' ? '✓ TasQ Tab start/stop' :
      src === 'api'           ? '✓ TasQ Tab manual log' :
      src === 'clickup_automatic' ? '⚪ ClickUp UI' :
      `· ${src}`;
    return `[${time}] ${durStr.padEnd(8)} ${sourceTag}\n  task: ${task}\n  desc: ${desc}`;
  });
  out.textContent = `${entries.length} entries in last 24h (showing ${lines.length}):\n\n` + lines.join('\n\n');
}

// ---- Lock toggle ----
let isLocked = false;

function applyLockState() {
  const btn = document.getElementById('lock-btn');
  const header = document.querySelector('header');
  if (!btn) return;
  if (isLocked) {
    btn.textContent = '🔒';
    btn.title = 'Unlock widget';
    btn.classList.add('locked');
    if (header) header.classList.remove('drag-region');
    document.body.classList.add('locked');
  } else {
    btn.textContent = '🔓';
    btn.title = 'Lock widget position & size';
    btn.classList.remove('locked');
    if (header) header.classList.add('drag-region');
    document.body.classList.remove('locked');
  }
  if (window.api.setLocked) {
    window.api.setLocked(isLocked).catch(() => {});
  }
}

async function toggleLock() {
  isLocked = !isLocked;
  applyLockState();
  try { await window.api.writeConfig({ locked: isLocked }); } catch {}
  showToast(isLocked ? '🔒 Widget locked' : '🔓 Widget unlocked', false);
}

async function loadLockState() {
  try {
    const cfg = await window.api.readConfig();
    isLocked = !!(cfg && cfg.locked);
    applyLockState();
  } catch {}
}

async function disconnectClickUp() {
  if (!confirm('Disconnect ClickUp? Your linked tasks keep their clickup_task_id but sync stops.')) return;
  await window.api.writeConfig({ clickup: null });
  document.getElementById('clickup-token').value = '';
  document.getElementById('clickup-team-select').innerHTML = '<option value="">— paste token + click Detect —</option>';
  setModalStatus('settings-status', 'Disconnected', 'ok');
  showToast('ClickUp disconnected');
  state.clickupConfig = null;
  state.clickupSync = { active: false, taskId: null };
  clickupRunningTaskId = null;
  stopClickUpPolling();
  updateClickUpStatusPill();
}

// ---- Clocks panel ----
const DEFAULT_CLOCKS = ['Asia/Manila', 'America/New_York', 'Asia/Singapore', 'Asia/Tokyo'];
const COMMON_TIMEZONES = [
  'Asia/Manila', 'Asia/Singapore', 'Asia/Hong_Kong', 'Asia/Tokyo', 'Asia/Seoul',
  'Asia/Kolkata', 'Asia/Dubai', 'Australia/Sydney', 'Pacific/Auckland',
  'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'Europe/Athens', 'Europe/Moscow',
  'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles',
  'America/Toronto', 'America/Sao_Paulo', 'America/Anchorage', 'Pacific/Honolulu',
  'Africa/Cairo', 'Africa/Johannesburg', 'UTC'
];

const clocksState = {
  selected: [...DEFAULT_CLOCKS],
  saved: [...DEFAULT_CLOCKS],
  dirty: false,
  tickInterval: null
};

function buildTimezoneOptionsList() {
  let zones = [];
  try { zones = Intl.supportedValuesOf('timeZone'); } catch {}
  if (!zones.length) zones = [...COMMON_TIMEZONES];
  const commonInZones = COMMON_TIMEZONES.filter(z => zones.includes(z));
  const others = zones.filter(z => !COMMON_TIMEZONES.includes(z)).sort();
  return [...commonInZones, ...others];
}

function tzShortLabel(tz) {
  if (!tz) return '—';
  // Try IANA → short abbreviation via Intl
  try {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' });
    const parts = fmt.formatToParts(new Date());
    const tzPart = parts.find(p => p.type === 'timeZoneName');
    if (tzPart && /^[A-Z]{2,5}$/.test(tzPart.value)) return tzPart.value;
  } catch {}
  // Fallback: last segment of IANA path, e.g. "America/New_York" → "New York"
  const parts = tz.split('/');
  return parts[parts.length - 1].replace(/_/g, ' ');
}

function tzGmtOffset(tz) {
  if (!tz) return '';
  try {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'shortOffset' });
    const parts = fmt.formatToParts(new Date());
    const off = parts.find(p => p.type === 'timeZoneName');
    if (off) {
      // shortOffset gives "GMT+8", "GMT-4", "GMT+5:30", or "GMT" for UTC. Normalize "GMT" → "GMT+0".
      return off.value === 'GMT' ? 'GMT+0' : off.value;
    }
  } catch {}
  return '';
}

// Cached zone list — rebuilt once per session.
let _tzZonesCache = null;
function getTzZones() {
  if (_tzZonesCache) return _tzZonesCache;
  _tzZonesCache = buildTimezoneOptionsList();
  return _tzZonesCache;
}

function formatTzLabel(z) {
  const off = tzGmtOffset(z);
  const human = z.replace(/_/g, ' ');
  return off ? `${human} (${off})` : human;
}

function buildClocksPanel() {
  const zones = getTzZones();
  const slots = document.querySelectorAll('.clock-slot');

  slots.forEach((slot, i) => {
    const select = slot.querySelector('.clock-tz');
    select.innerHTML = '';
    for (const z of zones) {
      const opt = document.createElement('option');
      opt.value = z;
      opt.textContent = formatTzLabel(z);
      opt.dataset.real = '1';
      if (z === clocksState.selected[i]) opt.selected = true;
      select.appendChild(opt);
    }
    select.value = clocksState.selected[i];
    select.addEventListener('change', () => {
      clocksState.selected[i] = select.value;
      tickClocks();
      markClocksDirty(true);
    });
    // Prevent click from bubbling to the drag-region.
    select.addEventListener('click', (e) => e.stopPropagation());
  });

  const saveBtn = document.getElementById('clocks-save');
  saveBtn.addEventListener('click', async () => {
    try {
      await window.api.writeConfig({ clocks: [...clocksState.selected] });
      clocksState.saved = [...clocksState.selected];
      markClocksDirty(false);
      showToast('Clocks saved');
    } catch (err) {
      console.error('save clocks failed:', err);
      showToast('Could not save clocks', true);
    }
  });

  setupTzFilter();
}

// Shared filter input above the clocks grid. Hides non-matching <option>
// tags across all four selects via opt.hidden. When nothing matches, a
// synthetic disabled "No matches" option is appended to each select and the
// filter input gets a red tint via `.no-matches` class.
function setupTzFilter() {
  const input = document.getElementById('tz-filter');
  if (!input || input.dataset.wired === '1') return;
  input.dataset.wired = '1';

  input.addEventListener('input', () => applyTzFilter(input.value));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && input.value) {
      e.preventDefault();
      input.value = '';
      applyTzFilter('');
    }
  });
}

function applyTzFilter(rawQuery) {
  const input = document.getElementById('tz-filter');
  const q = String(rawQuery || '').trim().toLowerCase();
  const selects = document.querySelectorAll('.clock-tz');

  let anyMatch = false;
  selects.forEach((select) => {
    let perSelectMatch = false;
    // Walk only original options (skip any synthetic "No matches" we appended).
    for (const opt of select.options) {
      if (!opt.dataset.real) continue;
      const matches = !q ||
        opt.textContent.toLowerCase().includes(q) ||
        opt.value.toLowerCase().includes(q);
      opt.hidden = !matches;
      if (matches) { perSelectMatch = true; anyMatch = true; }
    }
    // Remove any prior synthetic "No matches" before re-evaluating.
    const stale = select.querySelector('option.tz-no-matches');
    if (stale) stale.remove();
    if (!perSelectMatch) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No matches';
      opt.disabled = true;
      opt.className = 'tz-no-matches';
      select.appendChild(opt);
    }
  });

  if (input) input.classList.toggle('no-matches', q !== '' && !anyMatch);
}

function markClocksDirty(d) {
  clocksState.dirty = d;
  const btn = document.getElementById('clocks-save');
  if (btn) btn.classList.toggle('dirty', d);
}

function tickClocks() {
  const now = new Date();
  const slots = document.querySelectorAll('.clock-slot');
  slots.forEach((slot, i) => {
    const tz = clocksState.selected[i];
    const timeEl = slot.querySelector('.clock-time');
    const labelEl = slot.querySelector('.clock-label');
    try {
      const fmt = new Intl.DateTimeFormat('en-GB', {
        timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false
      });
      timeEl.textContent = fmt.format(now);
      const abbr = tzShortLabel(tz);
      const off = tzGmtOffset(tz);
      labelEl.textContent = off ? `${abbr} · ${off}` : abbr;
    } catch {
      timeEl.textContent = '--:--';
      labelEl.textContent = '—';
    }
  });
}

async function loadCollapsedPanels() {
  try {
    const cfg = await window.api.readConfig();
    const ids = (cfg && Array.isArray(cfg.collapsedPanels)) ? cfg.collapsedPanels : [];
    for (const id of ids) {
      const section = document.getElementById(id);
      if (!section) continue;
      section.classList.add('collapsed');
      const btn = section.querySelector('.panel-collapse-btn');
      if (btn) btn.textContent = '+';
    }
  } catch (e) {
    console.error('load collapsed panels failed:', e);
  }
}

async function saveCollapsedPanels() {
  try {
    const ids = [];
    document.querySelectorAll('section.collapsed').forEach((s) => {
      if (s.id) ids.push(s.id);
    });
    await window.api.writeConfig({ collapsedPanels: ids });
  } catch (e) {
    console.error('save collapsed panels failed:', e);
  }
}

async function loadClocksFromConfig() {
  try {
    const cfg = await window.api.readConfig();
    if (cfg && Array.isArray(cfg.clocks) && cfg.clocks.length === 4) {
      clocksState.selected = [...cfg.clocks];
      clocksState.saved = [...cfg.clocks];
    }
  } catch (e) {
    console.error('load clocks failed:', e);
  }
}

// ---- Window embedding panel ----
const embedState = {
  active: false,
  lastTitle: '',
  resizeObserver: null
};

function getEmbedAreaDeviceRect() {
  const el = document.getElementById('embed-area');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  return {
    x: Math.max(0, Math.round(r.left * dpr)),
    y: Math.max(0, Math.round(r.top * dpr)),
    w: Math.max(1, Math.round(r.width * dpr)),
    h: Math.max(1, Math.round(r.height * dpr))
  };
}

function setEmbedStatus(msg, kind) {
  const el = document.getElementById('embed-status');
  if (!el) return;
  el.textContent = msg || '';
  el.classList.remove('ok', 'error');
  if (kind) el.classList.add(kind);
}

async function embedFindAndAttach() {
  const input = document.getElementById('embed-input');
  const title = (input && input.value || '').trim();
  if (!title) {
    setEmbedStatus('Type a window title fragment first', 'error');
    return;
  }
  setEmbedStatus('Searching…');
  const find = await window.api.embedFind(title);
  if (!find.ok) {
    setEmbedStatus(find.error || 'No matching window', 'error');
    return;
  }
  embedState.lastTitle = title;
  // Persist remembered search title for next launch
  try { await window.api.writeConfig({ embedTitle: title }); } catch {}

  const rect = getEmbedAreaDeviceRect();
  if (!rect) { setEmbedStatus('Embed area not ready', 'error'); return; }
  const att = await window.api.embedAttach({
    childHwnd: find.hwnd,
    title: find.title,
    x: rect.x, y: rect.y, w: rect.w, h: rect.h
  });
  if (!att.ok) {
    setEmbedStatus(att.error || 'Embed failed', 'error');
    return;
  }
  embedState.active = true;
  document.getElementById('embed-area').classList.add('active');
  document.getElementById('embed-detach').disabled = false;
  document.getElementById('embed-find').disabled = true;
  setEmbedStatus(`Embedded: ${find.title}`, 'ok');
  startEmbedTracking();
  startEmbedFocusLoop();
}

async function embedDetach() {
  const res = await window.api.embedDetach();
  embedState.active = false;
  stopEmbedTracking();
  stopEmbedFocusLoop();
  document.getElementById('embed-area').classList.remove('active');
  document.getElementById('embed-detach').disabled = true;
  document.getElementById('embed-find').disabled = false;
  if (res.ok) setEmbedStatus('Detached', 'ok');
  else setEmbedStatus(res.error || 'Detach failed', 'error');
}

// Periodic refocus of the embedded child window. Reparenting an Electron app
// (Hubstaff, etc.) breaks its input routing — the first click works but
// subsequent clicks die because focus drifts back to the parent and the child
// stops getting WM_MOUSEACTIVATE. We re-assert focus every 2s while embedded
// AND while our own window has focus (so we don't steal focus from other apps).
let embedFocusInterval = null;
function startEmbedFocusLoop() {
  if (embedFocusInterval) return;
  // Immediate first focus, then periodic
  if (window.api.embedFocus) window.api.embedFocus().catch(() => {});
  embedFocusInterval = setInterval(() => {
    if (!embedState.active) { stopEmbedFocusLoop(); return; }
    if (document.hasFocus()) {
      window.api.embedFocus().catch(() => {});
    }
  }, 2000);
}
function stopEmbedFocusLoop() {
  if (embedFocusInterval) {
    clearInterval(embedFocusInterval);
    embedFocusInterval = null;
  }
}

let embedMoveScheduled = false;
function scheduleEmbedReposition() {
  if (!embedState.active || embedMoveScheduled) return;
  embedMoveScheduled = true;
  requestAnimationFrame(async () => {
    embedMoveScheduled = false;
    const rect = getEmbedAreaDeviceRect();
    if (!rect) return;
    try { await window.api.embedMove(rect); } catch {}
  });
}

function startEmbedTracking() {
  if (embedState.resizeObserver) return;
  const area = document.getElementById('embed-area');
  if (!area) return;
  embedState.resizeObserver = new ResizeObserver(scheduleEmbedReposition);
  embedState.resizeObserver.observe(area);
  window.addEventListener('resize', scheduleEmbedReposition);
}

function stopEmbedTracking() {
  if (embedState.resizeObserver) {
    embedState.resizeObserver.disconnect();
    embedState.resizeObserver = null;
  }
  window.removeEventListener('resize', scheduleEmbedReposition);
}

async function loadEmbedConfig() {
  try {
    const cfg = await window.api.readConfig();
    if (cfg && typeof cfg.embedTitle === 'string') {
      const input = document.getElementById('embed-input');
      if (input) input.value = cfg.embedTitle;
    }
    if (cfg && typeof cfg.embedHeight === 'number' && cfg.embedHeight >= 60) {
      const area = document.getElementById('embed-area');
      if (area) area.style.height = cfg.embedHeight + 'px';
    }
  } catch {}
}

let embedHeightSaveTimer = null;
function scheduleSaveEmbedHeight() {
  if (embedHeightSaveTimer) clearTimeout(embedHeightSaveTimer);
  embedHeightSaveTimer = setTimeout(async () => {
    const area = document.getElementById('embed-area');
    if (!area) return;
    const height = Math.round(area.getBoundingClientRect().height);
    if (height < 40) return;
    try { await window.api.writeConfig({ embedHeight: height }); } catch {}
  }, 500);
}

// Always-on observer for the embed area: persists user's resized height and
// repositions the embedded child window when present.
function setupEmbedAreaObserver() {
  const area = document.getElementById('embed-area');
  if (!area) return;
  const obs = new ResizeObserver(() => {
    scheduleSaveEmbedHeight();
    if (embedState.active) scheduleEmbedReposition();
  });
  obs.observe(area);
}

// Custom drag-to-resize for the note area. Native CSS `resize: vertical`
// is 1:1 with the cursor — too twitchy. This applies 0.75× of the cursor
// delta on either the top or bottom handle.
//
// Top handle: dragging UP grows the area (cursor stays with the top edge
// since the flex layout above is `flex: 1` and absorbs the change).
// Bottom handle: dragging DOWN grows the area (standard resize behavior).
const NOTEPAD_RESIZE_FACTOR = 0.75;
function setupNotepadResizeHandle() {
  const top = document.getElementById('embed-resize-handle-top');
  const bottom = document.getElementById('embed-resize-handle');
  const area = document.getElementById('embed-area');
  if (!area) return;

  const MIN_H = 60;
  const MAX_H = () => Math.floor(window.innerHeight * 0.8);

  function attach(handle, direction) {
    if (!handle) return;
    let dragging = false;
    let startY = 0;
    let startHeight = 0;

    const onMove = (e) => {
      if (!dragging) return;
      // direction = +1 for bottom handle (drag down = grow)
      //           = -1 for top handle    (drag up   = grow)
      const rawDelta = (e.clientY - startY) * direction;
      const delta = rawDelta * NOTEPAD_RESIZE_FACTOR;
      let h = Math.round(startHeight + delta);
      h = Math.max(MIN_H, Math.min(MAX_H(), h));
      area.style.height = h + 'px';
      e.preventDefault();
    };

    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      handle.classList.remove('dragging');
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };

    handle.addEventListener('mousedown', (e) => {
      if (document.body.classList.contains('locked')) return;
      dragging = true;
      startY = e.clientY;
      startHeight = area.getBoundingClientRect().height;
      handle.classList.add('dragging');
      // Prevent text selection while dragging.
      document.body.style.userSelect = 'none';
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
      e.preventDefault();
    });
  }

  attach(bottom, +1);
  attach(top, -1);
}

// ---- Built-in notepad ----
let notesSaveTimer = null;
function scheduleSaveNotes() {
  if (notesSaveTimer) clearTimeout(notesSaveTimer);
  notesSaveTimer = setTimeout(async () => {
    const ta = document.getElementById('embed-notepad');
    if (!ta) return;
    try { await window.api.writeConfig({ notes: ta.value }); } catch {}
  }, 500);
}

async function loadNotes() {
  try {
    const cfg = await window.api.readConfig();
    const ta = document.getElementById('embed-notepad');
    if (ta && cfg && typeof cfg.notes === 'string') {
      ta.value = cfg.notes;
    }
  } catch {}
}

function setupNotepad() {
  const ta = document.getElementById('embed-notepad');
  if (!ta) return;
  ta.addEventListener('input', scheduleSaveNotes);
  // Make sure the parent embed-area's mousedown doesn't bubble up to drag
  ta.addEventListener('mousedown', (e) => e.stopPropagation());
}

let toastTimer = null;
function showToast(msg, isError = false) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.className = 'toast' + (isError ? ' error' : '');
  el.textContent = msg;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 2400);
}

// ---- Init ----
window.addEventListener('DOMContentLoaded', async () => {
  document.getElementById('hide-btn').addEventListener('click', () => {
    window.api.hideWindow();
  });

  document.getElementById('minimize-btn').addEventListener('click', () => {
    window.api.minimizeWindow();
  });

  // Panel collapse buttons (Calendar + Gmail). Click toggles the `collapsed`
  // class on the parent section, hiding everything below the header. State is
  // persisted to config.collapsedPanels.
  await loadCollapsedPanels();
  document.querySelectorAll('.panel-collapse-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-collapse-target');
      const section = document.getElementById(targetId);
      if (!section) return;
      const willCollapse = !section.classList.contains('collapsed');
      section.classList.toggle('collapsed', willCollapse);
      btn.textContent = willCollapse ? '+' : '−';
      btn.title = (willCollapse ? 'Expand ' : 'Collapse ') + section.querySelector('.gcal-title, .gmail-title')?.textContent?.replace(/^[^A-Za-z]+/, '') + ' panel';
      saveCollapsedPanels();
    });
  });

  document.getElementById('jq-btn').addEventListener('click', () => {
    window.api.openExternal('https://jeffreyquemuel.cloud/qorex');
  });

  await loadClocksFromConfig();
  buildClocksPanel();
  tickClocks();
  clocksState.tickInterval = setInterval(tickClocks, 1000);

  await loadEmbedConfig();
  setupEmbedAreaObserver();
  setupNotepadResizeHandle();
  setupNotepad();
  await loadNotes();
  document.getElementById('embed-find').addEventListener('click', embedFindAndAttach);
  document.getElementById('embed-detach').addEventListener('click', embedDetach);
  document.getElementById('embed-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') embedFindAndAttach();
  });

  // Load ClickUp config and refresh status pill
  await reloadClickUpConfig();

  // Task-sync visibility hook: pause to slow tier when hidden, resume to fast
  // tier on visible + immediate one-shot tick so a returning user sees fresh data.
  document.addEventListener('visibilitychange', () => {
    if (!taskSyncInterval) return; // only matters if polling is active
    if (document.visibilityState === 'visible') {
      setTaskSyncRate(TASK_SYNC_VISIBLE_MS);
      tickTaskSync().catch((e) => console.error('[ClickUp] visibility tick failed:', e));
    } else {
      setTaskSyncRate(TASK_SYNC_HIDDEN_MS);
    }
  });

  const importBtn = document.getElementById('import-btn');
  const fileInput = document.getElementById('md-file-input');
  importBtn.addEventListener('click', () => {
    setModalStatus('import-status', '');
    document.getElementById('import-url').value = '';
    // Reset the manual form to collapsed state each time the modal opens.
    const manualForm = document.getElementById('manual-form');
    const manualBtn = document.getElementById('import-manual-btn');
    if (manualForm) manualForm.classList.add('hidden');
    if (manualBtn) manualBtn.classList.remove('hidden');
    openModal('import-modal');
  });
  fileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) importMarkdownFile(file);
  });

  // Import modal — file path
  document.getElementById('import-file-btn').addEventListener('click', () => {
    fileInput.value = '';
    fileInput.click();
  });

  // Import modal — URL path
  const importUrlBtn = document.getElementById('import-url-btn');
  const importUrlInput = document.getElementById('import-url');
  async function doUrlImport() {
    const url = importUrlInput.value.trim();
    if (!url) { setModalStatus('import-status', 'Paste a URL first', 'error'); return; }
    setModalStatus('import-status', 'Importing…');
    try {
      const result = await importFromURL(url);
      const subCount = result.tasks.reduce((n, t) => n + (t.subtasks ? t.subtasks.length : 0), 0);
      const label = result.type === 'clickup' ? 'ClickUp task' : 'task';
      showToast(`Imported ${result.tasks.length} ${label}${result.tasks.length !== 1 ? 's' : ''}${subCount ? ` (${subCount} subtasks)` : ''}`);
      closeModal('import-modal');
    } catch (err) {
      setModalStatus('import-status', err.message || String(err), 'error');
    }
  }
  importUrlBtn.addEventListener('click', doUrlImport);
  importUrlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doUrlImport(); });

  // Import modal — manual entry path
  setupManualTaskForm();

  // Settings (ClickUp) wiring
  document.getElementById('settings-btn').addEventListener('click', openSettingsModal);
  document.getElementById('clickup-detect-btn').addEventListener('click', detectTeams);
  document.getElementById('clickup-save-btn').addEventListener('click', saveSettings);
  document.getElementById('clickup-disconnect-btn').addEventListener('click', disconnectClickUp);
  document.getElementById('clickup-test-btn').addEventListener('click', testClickUpLogging);
  document.getElementById('clickup-diag-btn').addEventListener('click', diagnoseClickUpRealtime);

  const cuRefreshBtn = document.getElementById('cu-refresh-btn');
  if (cuRefreshBtn) {
    cuRefreshBtn.addEventListener('click', () => {
      refreshFromClickUp().catch((e) => {
        console.error('[ClickUp] refresh failed:', e);
        showToast(`ClickUp refresh failed: ${e.message || e}`, true);
      });
    });
  }
  document.getElementById('clickup-apps-link').addEventListener('click', (e) => {
    e.preventDefault();
    window.api.openExternal('https://app.clickup.com/settings/apps');
  });

  // Lock button
  document.getElementById('lock-btn').addEventListener('click', toggleLock);
  await loadLockState();

  // Link modal wiring
  document.getElementById('link-save-btn').addEventListener('click', saveLinkModal);
  document.getElementById('link-unlink-btn').addEventListener('click', unlinkTask);
  document.getElementById('link-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') saveLinkModal();
  });

  // Google Calendar wiring
  document.getElementById('gcal-connect-btn').addEventListener('click', connectGoogleCalendar);
  document.getElementById('gcal-disconnect-btn').addEventListener('click', disconnectGoogleCalendar);
  document.getElementById('gcal-refresh-btn').addEventListener('click', () => loadGcalEvents(true));
  document.getElementById('gcal-console-link').addEventListener('click', (e) => {
    e.preventDefault();
    window.api.openExternal('https://console.cloud.google.com/apis/credentials');
  });

  // Calendar list scroll arrow — visibility updates on scroll/resize.
  const gcalList = document.getElementById('gcal-list');
  const gcalArrow = document.getElementById('gcal-scroll-arrow');
  if (gcalList && gcalArrow) {
    gcalList.addEventListener('scroll', updateGcalScrollIndicator);
    window.addEventListener('resize', updateGcalScrollIndicator);
    gcalArrow.addEventListener('click', () => {
      // Smooth-scroll the list by ~80% of its visible height so the user
      // sees more events on each click.
      const step = Math.max(60, Math.floor(gcalList.clientHeight * 0.8));
      gcalList.scrollBy({ top: step, behavior: 'smooth' });
    });
  }

  // .ics import wiring — must run before initGoogleCalendar so the first
  // render call already has state.importedEvents populated.
  const icsBtn = document.getElementById('gcal-import-btn');
  const icsInput = document.getElementById('ics-file-input');
  if (icsBtn && icsInput) {
    icsBtn.addEventListener('click', () => {
      icsInput.value = '';
      icsInput.click();
    });
    icsInput.addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = parseIcs(text);
        if (!parsed.events.length) {
          showToast('No upcoming events in this file', true);
          e.target.value = '';
          return;
        }
        // Merge by UID — same UID = update in place, not append
        const byUid = new Map((state.importedEvents || []).map(ev => [ev.uid, ev]));
        for (const ev of parsed.events) {
          ev.source = 'imported';
          ev.sourceFile = file.name;
          byUid.set(ev.uid, ev);
        }
        state.importedEvents = Array.from(byUid.values());
        await window.api.writeImportedEvents({ events: state.importedEvents });
        const n = parsed.events.length;
        const total = state.importedEvents.length;
        showToast(`Imported ${n} event${n !== 1 ? 's' : ''} from ${file.name} · ${total} imported total`, false);
        renderCalendarPanel();
      } catch (err) {
        console.error('[ics] import failed:', err);
        showToast(`ICS import failed: ${err.message || err}`, true);
      }
      e.target.value = '';
    });
  }

  // Boot-load imported events, prune anything in the past, persist if pruned.
  try {
    const imp = await window.api.readImportedEvents();
    const raw = (imp && Array.isArray(imp.events)) ? imp.events : [];
    const now = Date.now();
    const kept = raw.filter(ev => {
      const s = ev.start && (ev.start.dateTime || ev.start.date);
      if (!s) return false;
      // For date-only events, treat as start-of-day UTC
      const ms = s.includes('T') ? new Date(s).getTime() : new Date(s + 'T00:00:00Z').getTime();
      return isFinite(ms) && ms > now;
    });
    state.importedEvents = kept;
    if (kept.length !== raw.length) {
      await window.api.writeImportedEvents({ events: kept });
    }
  } catch (e) {
    console.error('[ics] boot-load failed:', e);
    state.importedEvents = [];
  }

  initGoogleCalendar();

  // Gmail wiring
  document.getElementById('gmail-connect-btn').addEventListener('click', connectGmail);
  document.getElementById('gmail-disconnect-btn').addEventListener('click', disconnectGmail);
  document.getElementById('gmail-refresh-btn').addEventListener('click', () => loadGmailMessages(true));
  initGmail();

  // In-app sync log diagnostic
  document.getElementById('show-sync-log-btn').addEventListener('click', showSyncLog);
  document.getElementById('show-recent-entries-btn').addEventListener('click', showRecentClickUpEntries);
  document.getElementById('copy-sync-log-btn').addEventListener('click', async () => {
    const out = document.getElementById('sync-log-output');
    const btn = document.getElementById('copy-sync-log-btn');
    if (!out || !btn) return;
    const text = out.textContent || '';
    if (!text.trim()) { btn.textContent = '(empty)'; setTimeout(() => { btn.textContent = 'Copy'; }, 1200); return; }
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = '✓ Copied';
    } catch (e) {
      // Fallback: select + execCommand (older Electron)
      try {
        const range = document.createRange();
        range.selectNodeContents(out);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('copy');
        sel.removeAllRanges();
        btn.textContent = '✓ Copied';
      } catch (e2) {
        btn.textContent = '✗ Failed';
      }
    }
    setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
  });

  // Generic close handlers (× button + click on backdrop + Esc)
  document.querySelectorAll('.modal-close').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-close');
      if (id) closeModal(id);
    });
  });
  document.querySelectorAll('.modal').forEach((modal) => {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeModal(modal.id);
    });
  });
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    document.querySelectorAll('.modal:not(.hidden)').forEach((m) => closeModal(m.id));
  });

  const archiveBtn = document.getElementById('archive-btn');
  archiveBtn.addEventListener('click', () => {
    if (state.viewMode === 'archive') {
      state.viewMode = 'main';
      archiveBtn.classList.remove('active');
    } else {
      state.viewMode = 'archive';
      archiveBtn.classList.add('active');
    }
    render();
  });

  loadFromDisk();

  state.tickInterval = setInterval(tick, 1000);

  state.saveInterval = setInterval(() => {
    if (state.activeTimer || state.pendingSave) {
      saveToDisk();
    }
  }, 10000);

  window.api.onTasksChanged(() => {
    // External change to file (e.g., Phase 2 web app wrote new tasks)
    loadFromDisk();
  });

  window.addEventListener('beforeunload', () => {
    if (state.activeTimer) {
      const { taskId, subtaskId, sessionStartedAt } = state.activeTimer;
      const sub = findSubtask(taskId, subtaskId);
      const parent = findTask(taskId);
      const cuId = (sub && sub.clickup_task_id) || (parent && parent.clickup_task_id) || null;
      const sessionElapsedMs = Date.now() - sessionStartedAt;
      commitActiveTimer();
      saveToDisk();
      // Best-effort fire-and-forget: log the in-flight session to ClickUp
      // using the full session duration (sessionStartedAt, not the mutable
      // startedAt cursor).
      const cfg = state.clickupConfig;
      if (cuId && cfg && cfg.token && cfg.teamId && sessionElapsedMs >= 5000) {
        try {
          window.api.clickupCreateEntry(cfg.token, cfg.teamId, {
            taskId: cuId, startMs: sessionStartedAt, durationMs: sessionElapsedMs, description: 'TasQ Tab'
          });
        } catch {}
      }
    }
  });
});
