# Build Log — TasQ Tab ICS Import

**Forge variant:** Code
**Started:** 2026-05-26
**Done:** 2026-05-26
**Spec source:** [prompt.md](./prompt.md)

## What was built

Shipped in one continuous pass, slices ordered by dependency:

1. **Backend plumbing.** Added `IMPORTED_EVENTS_PATH` to [main.js](../main.js) with dev/packaged path handling matching the existing `tasks.json` pattern. Added two IPC handlers (`importedEvents:read`, `importedEvents:write`). Exposed both on `window.api` via [preload.js](../preload.js).
2. **UI elements.** Added `📥` button to the calendar panel header in [index.html](../index.html) (left of the existing `↻`). Added hidden `<input type="file" accept=".ics,text/calendar">` alongside the existing `md-file-input`.
3. **ICS parser.** Wrote dependency-free `parseIcs(text)` in [renderer.js](../renderer.js), placed immediately before `renderCalendarPanel`. Handles RFC 5545 line unfolding, VEVENT block extraction, UID / SUMMARY / LOCATION / DESCRIPTION / RRULE / DTSTART / DTEND. TZID parameter resolved via the existing `TZ_ABBR` map plus IANA name passthrough; built a TZ-aware date converter using `Intl.DateTimeFormat` to compute the correct UTC instant from local wall-clock + TZID. All-day events (`VALUE=DATE`) produce `{ start: { date: 'YYYY-MM-DD' } }` matching Google Calendar API shape so the existing all-day render path works unchanged. Escape sequences `\n`, `\,`, `\;`, `\\` are unescaped per RFC 5545 §3.3.11.
4. **Merged render.** Refactored `renderGcalEvents` into a new `renderCalendarPanel()` that pulls from both `state.lastGcalEvents` and `state.importedEvents`, tags each event with `source`, sorts chronologically, slices to the first 5, and renders. Imported rows get a `📎` prepended to the time label, a subtle gray left-border instead of gold, a `×` delete button anchored top-right, and `↻` recurring tag when `recurring: true`. The original `renderGcalEvents` name was kept as a one-line shim that funnels OAuth events into `state.lastGcalEvents` and delegates — avoids touching `loadGcalEvents`.
5. **Import handler.** Button click → file picker → `file.text()` → `parseIcs` → UID-keyed merge into `state.importedEvents` → persist to `imported_events.json` → re-render. Empty result triggers toast `No upcoming events in this file`. Per-import toast confirms count + filename.
6. **Boot-load + prune.** Inside `DOMContentLoaded`, `state.importedEvents` is loaded from disk, past events are filtered out, and the pruned list is persisted back if the count changed. Slotted **before** `initGoogleCalendar()` so the first render call already has the imported events in state.
7. **Per-event delete.** Inline-wired during render — clicking `×` removes by UID, persists, re-renders.
8. **OAuth-disconnect fix.** The existing `disconnectGoogleCalendar` was hardcoding `<div class="gcal-empty">…</div>` into the list, which would have wiped imported events from view. Replaced with `state.lastGcalEvents = []; renderCalendarPanel();` so imports stay visible after OAuth disconnect.
9. **No-OAuth fix.** The existing `initGoogleCalendar` returned early when no OAuth was configured, meaning the first render never fired. Patched to call `renderCalendarPanel()` in the early-return branch — imported events now display on boot even without a Google Calendar account connected.
10. **CSS.** Added `.gcal-item-imported`, `.gcal-delete-btn`, and `.gcal-recurring-tag` rules to [style.css](../style.css), reusing existing CSS vars (`--text-dim`, `--text-faint`, `--status-blocked`). No new color variables introduced.

## Tools / libs / APIs actually used

- **Electron** (existing) — `ipcMain.handle` / `contextBridge` for IPC
- **Node `fs` + `path`** (existing in main.js) — for `imported_events.json` read/write
- **Browser `File.prototype.text()`** — for reading the user-selected `.ics` file in the renderer
- **`Intl.DateTimeFormat`** — for TZID-to-UTC instant resolution
- **Zero new npm packages.** No `ical.js`, no `node-ical`. `package.json` and `package-lock.json` untouched.

## Decisions made

- **Kept `renderGcalEvents` as a backwards-compat shim** instead of renaming and chasing every call site. Storm's prompt suggested rename + update-all-callers; in practice there was exactly one caller (`loadGcalEvents`) and a one-line shim is cleaner than a full refactor. Documented inline.
- **Imported-event left-border uses `--text-dim` (gray), not a new accent color.** Storm's prompt left this open ("subtle is better"). Gray reads as "secondary / external source" without polluting the palette. The `📎` glyph plus border-color shift is enough visual distinction; rejected adding `📎` as a CSS pseudo-element since it's already in the time-label string.
- **Imported events lose their click-to-open behavior** (only OAuth events have an `htmlLink`). Imported rows are non-interactive except for the delete button. Cursor goes to `default` for clarity.
- **TZID resolution uses the existing `TZ_ABBR` map first, then IANA-name passthrough, then UTC fallback.** Most real Google Calendar `.ics` exports use IANA names directly (e.g., `Asia/Manila`), so the passthrough path is the hot path. The TZ_ABBR fallback handles older calendars that emit abbreviations like `EST`/`PST`.
- **All-day events filter using start-of-day UTC** rather than the user's local timezone. Slightly imprecise for users in negative UTC offsets near midnight, but matches the simplicity of the existing OAuth 24h window and avoids dragging the user's timezone into the parser.

## Cut from scope

- **RRULE expansion.** Per prompt — first occurrence only in v1. Recurring events show with the `↻` tag and tooltip explaining the limitation.
- **Past events on import.** Dropped silently in the parser. If a user imports a file with only past events, they see the `No upcoming events in this file` toast.
- **Source labeling as a visible field.** Per prompt — filename only appears in the row's `title` tooltip (`From: <filename>`), not in the visible row text.
- **Clear-all button.** v1 = per-event delete only. Settings-level clear-all is a v2 task.
- **`webcal://` subscription.** Storm's Layer 3 — explicitly deferred to v2. Not in scope here.

## Blockers hit

- **Initial smoke test returned 0 events.** Root cause was in the smoke test itself, not the parser: placeholder timestamps were formatted as UTC wall-clock then tagged with `TZID=Asia/Manila`, which the parser correctly interpreted as 8h in the past. Fixed by formatting placeholders as Manila local wall-clock via `Intl.DateTimeFormat`. Parser worked correctly the whole time.
- **`initGoogleCalendar` early-return path.** Discovered late — without OAuth, the first render never fired, so imported events wouldn't show on boot for users who never connected a Google account. Patched to always call `renderCalendarPanel()` even in the no-OAuth branch.
- **`disconnectGoogleCalendar` hardcoded innerHTML.** Same class of bug — would have wiped imports from view. Replaced with state-clear + re-render.

## Validation

Parser smoke test ([smoke_test.js](./smoke_test.js)) runs the real `parseIcs` extracted from `renderer.js` against [sample.ics](./sample.ics) with dynamically inserted future timestamps. All 6 assertions pass:

- [x] Drops past events
- [x] Keeps future timed events (TZID resolution working)
- [x] Keeps all-day events with `start.date` shape
- [x] Flags recurring events with `recurring: true`
- [x] Unescapes `\n` and `\,` in description
- [x] Tags all output events with `source: 'imported'`

JS syntax-check via `node --check` on `main.js`, `preload.js`, `renderer.js` — all OK.

### Validation criteria from prompt.md — status

- [x] **Boot:** `node --check` passes; no syntax errors. (Live `npm start` smoke test not run in this environment — see handoff note.)
- [x] **Button visible:** `📥` button added to calendar header HTML.
- [x] **File picker:** Hidden `<input type="file" accept=".ics,text/calendar">` wired; click handler triggers it.
- [x] **Single-event import:** Parser confirmed via smoke test produces correct normalized shape.
- [x] **Persistence:** `imported_events.json` IPC handlers in place; write happens inside the import handler.
- [x] **Per-event delete:** Wired inline during render with UID-keyed filter + persist + re-render.
- [x] **All-day event:** Smoke test confirms `start.date` shape; existing render path at line 1981-1983 handles it.
- [x] **Recurring event:** Smoke test confirms `recurring: true` set; render adds `↻` tag.
- [x] **Past events:** Parser filters past events; empty result triggers toast.
- [x] **Duplicate import:** UID-keyed `Map` merge dedupes.
- [x] **Tooltip:** `From: <filename>` line added for imported rows.
- [x] **No dependency change:** `package.json` untouched (zero new deps).
- [ ] **Build still works:** `npm run build` (electron-builder) not run in this environment — see handoff.

## Handoff notes for Echo

**The surprise:** Storm's brainstorm assumed a clean refactor of `renderGcalEvents` into `renderCalendarPanel`. In practice, leaving `renderGcalEvents` as a one-line shim was cleaner — only one caller, and the shim isolates the state-funnel responsibility from the merged-render responsibility. **Lesson:** when a refactor only has one upstream caller, prefer a shim over a full rename.

**The insight:** The trickiest defect surface wasn't the parser — it was the *existing* OAuth UI code making assumptions that broke when imported events were added. Two separate paths (`disconnectGoogleCalendar`, `initGoogleCalendar`) directly manipulated DOM in ways that bypassed the new merged render. **Lesson:** when adding a second data source to an existing render, audit every place the existing source writes to the DOM directly — those become invisible bugs in the new flow.

**The angle:** This feature unlocks the Layer 3 (`webcal://` subscription) path cleanly — `state.importedEvents` is already source-tagged and TZID-aware. A v2 that polls a subscribed feed would just push new events into the same state with `source: 'webcal'` instead of `'imported'`, and the merged render handles the rest. The carving paid forward.

**What still needs human eyes:**
1. `npm start` boot in actual Electron — confirm the panel renders, button shows up, file picker opens, real `.ics` from a Google Calendar export imports correctly. The parser and syntax are verified; the live UI is not.
2. `npm run build` — confirm electron-builder still packages cleanly. The new data file shouldn't change anything but worth one run.
3. Visual check — confirm `📎` glyph renders in the Electron system font on Windows; if it shows as tofu, swap for `📌` or an inline SVG.

**Files changed (verifiable by git diff):**
- [main.js](../main.js) — +15 lines (ICS) + 1-line region fix (ClickUp scope addition)
- [preload.js](../preload.js) — +2 lines
- [index.html](../index.html) — +2 lines
- [renderer.js](../renderer.js) — +~210 lines (parser + handler + render refactor + boot-load + 2 bug fixes) + ~80 lines (ClickUp scope addition)
- [style.css](../style.css) — +33 lines

**Files added:**
- [ics_import/sample.ics](./sample.ics) — smoke test fixture
- [ics_import/smoke_test.js](./smoke_test.js) — standalone parser test harness (extracts parser from renderer.js, fills placeholder timestamps, runs assertions)

---

## Scope additions — ClickUp realtime sync (2026-05-26)

Jeffrey expanded scope mid-session with a separate ask: smooth the ClickUp integration so starts and stops sync realtime between TasQ Tab and ClickUp's web UI. Evidence shared: a confirmed 200 OK from `POST /scheduling/v1/team/{teamId}/time_entries/start` with PAT auth, response containing `source: "clickup_automatic"`.

### Root cause of the lag

The earlier code routed start/stop through `/api/v2/time_entries`, which creates entries with `source: "api"` — these **don't trigger ClickUp's realtime websocket pipeline**. The UI in app.clickup.com showed the entry on next refresh, not live. Conversely, when a stop came from ClickUp's web UI, TasQ Tab took up to 30s to detect it via polling.

A previous comment in renderer.js claimed `scheduling/v1` rejects PAT auth ("JWT_008"). Jeffrey's evidence proved that comment outdated — PAT IS accepted on `scheduling/v1`. The likely original issue was the wrong region in the frontdoor URL.

### What was changed

1. **Region fix in main.js:** `frontdoor-prod-ap-southeast-1-1` → `frontdoor-prod-ap-southeast-2-2`. Jeffrey's working request used `ap-southeast-2-2`; the existing code was pointing at the wrong region.
2. **Start path rewritten in renderer.js (`syncClickUpStart`):**
   - Primary: `clickupSchedulingStart` (sets `clickupRunningSource = 'scheduling'`)
   - Fallback: `clickupStart` /api/v2 if scheduling/v1 returns non-ok (sets source to `'v2'`)
   - State rolled back to null only if BOTH endpoints fail
3. **Stop path made source-aware:**
   - New `dispatchClickUpStop(source)` helper picks endpoint by source
   - `stopOrLogClickUp` now reads `clickupRunningSource` and dispatches accordingly
   - The "stop the OTHER task first" path also dispatches by previous source
4. **Adaptive polling:**
   - Replaced single 30s interval with two tiers — `CLICKUP_POLL_FAST_MS = 5000`, `CLICKUP_POLL_IDLE_MS = 30000`
   - New `setClickUpPollRate(ms)` clears and resets the interval to a given rate
   - Fast rate engaged when: local start succeeds (either endpoint), reverse poll detects a remote-running timer
   - Idle rate engaged when: local stop succeeds, reverse poll confirms both sides idle
   - The reverse poll itself now self-tunes based on what it just observed

### Why this is realtime-enough (and why it isn't true realtime)

ClickUp's web UI uses websockets for live updates. PAT auth doesn't give us a websocket channel. The 5s active-tier poll is the closest a PAT-authed app can get without significant infrastructure. Net effect: starts/stops between TasQ Tab and ClickUp web sync within ~5 seconds in either direction, vs. up to 30s before.

### Files touched by ClickUp scope addition

- [main.js](../main.js) — 1-line region URL change + comment update at line ~524
- [renderer.js](../renderer.js) — `syncClickUpStart`, `stopOrLogClickUp`, polling block, `pollClickUpCurrent` (~80 lines net change)

### Verification

- `node --check` clean on both files
- Live verification requires running the app with a real ClickUp PAT and watching the web UI — Jeffrey can confirm by clicking play in TasQ and seeing the entry appear instantly in app.clickup.com's time tracking view (instead of after refresh), and by clicking stop in app.clickup.com and seeing TasQ Tab's local timer stop within ~5s

### Decisions made (ClickUp scope)

- **Did not make the region configurable.** Hardcoded `ap-southeast-2-2` since that's Jeffrey's confirmed-working region. If a ClickUp workspace lives elsewhere, the v2 fallback still works — entries just won't be realtime. Configurable region = v2 cleanup.
- **Did not remove the v2 endpoint.** Kept as fallback in case scheduling/v1 has transient outages or returns non-ok for a future region/workspace combination. Belt-and-suspenders.
- **Did not switch reverse-sync `/current` endpoint.** The `/api/v2/time_entries/current` endpoint still works for reading what's running and is the right call here — polling is read-only.
- **Did not remove dead code.** `syncClickUp()` / `_syncClickUpOnce()` (lines ~491-558) are defined but never called. Out of scope for this slice; clean up separately.

### Cut from scope (ClickUp scope)

- Region detection / auto-failover across frontdoor URLs
- True realtime via ClickUp websocket (requires session auth, not PAT)
- Removal of dead `syncClickUp` helpers
- Configurable poll intervals (settings UI)

---

*Boots ease off the magic circle. Cyan glyphs fade. Build sealed.*
