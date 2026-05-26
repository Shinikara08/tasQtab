# Prompt — TasQ Tab ICS Import (v1)

**Carved:** 2026-05-26
**From:** [brainstorm.md](./brainstorm.md) — chosen path: **Layer 4** (regex parser, inline, single-event focus, RRULE deferred, reuse TZ map, merge into existing `#gcal-list`)

---

## Builder Type

**Forge variant:** Code
**Why:** Direct in-place edits to an existing Electron app. No new repo, no scaffolding, no framework. Vanilla JS + IPC.

---

## Goal (Definition of Done)

A user clicks a new `📥` button in the Calendar panel header, picks a `.ics` file, and within one second sees the file's upcoming events appear inside `#gcal-list` — merged chronologically with existing OAuth events, distinguished by a small `📎` leading the time. Imported events persist across app restart via a new `imported_events.json` data file. Each imported event has a 🗑 button that removes it (and only it). RRULE-bearing events show their first occurrence with a `↻ recurring · showing first only` indicator. Past events are silently dropped on import.

The build is complete when:
- `npm start` boots the widget normally
- Manual test with a real Google Calendar `.ics` export shows the imported event in the panel
- Re-opening the app shows the same imported event still there
- Per-event delete removes only that event
- All-day events render with `all-day` label, matching existing OAuth behavior

---

## The Prompt

You are editing an existing Electron desktop widget called **TasQ Tab**. The codebase is vanilla JavaScript with strict CSP (`default-src 'self'`). No frameworks, no new dependencies. Match the existing code style: 2-space indent, single quotes, semicolons, no arrow-function-only blocks where the file uses `function`.

### Files you will modify

1. **`index.html`** — Add new `.ics` import button + hidden file input.
2. **`renderer.js`** — Add `.ics` parser, import handler, persistence, merged render, per-event delete.
3. **`style.css`** — Add styles for `.gcal-item-imported` and its delete button.
4. **`main.js`** — Add two IPC handlers for reading/writing `imported_events.json`.
5. **`preload.js`** — Expose `readImportedEvents` and `writeImportedEvents` on `window.api`.

### File-by-file specification

#### 1. `index.html`

In the calendar header at lines 64-71, add an import button **immediately before** the existing `gcal-refresh-btn`:

```html
<button id="gcal-import-btn" class="gcal-icon-btn no-drag" title="Import .ics file (calendar invite)">📥</button>
```

Then, near the existing hidden `md-file-input` at line 109, add a second hidden input:

```html
<input type="file" id="ics-file-input" accept=".ics,text/calendar" style="display:none" />
```

Do not change anything else in `index.html`.

#### 2. `main.js`

Locate `ensureDataPaths()` near the top of the file. Inside it, add a new data path alongside the existing two:

```js
let IMPORTED_EVENTS_PATH = null;
// inside ensureDataPaths(): set IMPORTED_EVENTS_PATH = path.join(<sameDir>, 'imported_events.json')
// In packaged mode, seed an empty file if not present, same pattern as tasks.json.
```

Add two IPC handlers after the existing `tasks:read` / `tasks:write` handlers (around line 287):

```js
ipcMain.handle('importedEvents:read', async () => {
  return readJSONSafe(IMPORTED_EVENTS_PATH, { events: [] });
});

ipcMain.handle('importedEvents:write', async (_event, data) => {
  return writeJSONSafe(IMPORTED_EVENTS_PATH, data);
});
```

Use the existing `readJSONSafe` / `writeJSONSafe` helpers — do not introduce new I/O patterns.

#### 3. `preload.js`

Add two methods to the existing `contextBridge.exposeInMainWorld('api', {...})` block:

```js
readImportedEvents: () => ipcRenderer.invoke('importedEvents:read'),
writeImportedEvents: (data) => ipcRenderer.invoke('importedEvents:write', data),
```

#### 4. `renderer.js`

Add the following sections to `renderer.js`. Place them in this order, near the existing `renderGcalEvents` function at line 1966.

##### 4a. Imported events state

Add to the top-level `state` object (around line 67):

```js
importedEvents: []   // array of normalized event objects, see schema below
```

##### 4b. Schema (normalized event)

Every event in `state.importedEvents` and every event passed to the merged render must conform to this shape so OAuth events and imported events can be rendered by one function:

```js
// {
//   uid: string,             // .ics UID, or generated if missing
//   summary: string,         // event title
//   start: { dateTime?: string, date?: string },  // matches Google Calendar API shape
//   end:   { dateTime?: string, date?: string },
//   location?: string,
//   description?: string,
//   recurring?: boolean,     // true if .ics had RRULE (we still only show first instance in v1)
//   source: 'oauth' | 'imported',
//   sourceFile?: string      // only on imported events — original filename for the tooltip
// }
```

When normalizing OAuth events from `gcalListEvents`, wrap them at render time with `source: 'oauth'`. Do not store them in `state.importedEvents`.

##### 4c. `.ics` parser

Write a function `parseIcs(text)` that returns `{ events: [...] }`. Requirements:

- **Line unfolding:** lines beginning with a space or tab continue the previous line (RFC 5545 §3.1). Implement this before tokenizing.
- **VEVENT blocks:** extract each block between `BEGIN:VEVENT` and `END:VEVENT`.
- **Properties to extract:** `UID`, `SUMMARY`, `DTSTART`, `DTEND`, `LOCATION`, `DESCRIPTION`, `RRULE`.
- **TZID parameter:** for `DTSTART;TZID=America/New_York:20260601T140000`, capture the TZID and convert to ISO 8601 with timezone. If the TZID is an IANA name, pass it through. If it's an abbreviation, resolve via the existing `TZ_ABBR` map at [renderer.js:1220-1241](../renderer.js#L1220-L1241). If unresolvable, treat as UTC.
- **All-day events:** when `DTSTART;VALUE=DATE:20260601` (no time), produce `start: { date: '2026-06-01' }` — matching Google Calendar API shape so `renderGcalEvents`'s existing all-day branch at line 1981-1983 works unchanged.
- **Timed events:** when `DTSTART:20260601T140000Z` or with TZID, produce `start: { dateTime: '<ISO 8601 string>' }`.
- **Escape sequences in text fields:** unescape `\,`, `\;`, `\n`, `\\` per RFC 5545 §3.3.11 in `SUMMARY`, `LOCATION`, `DESCRIPTION`.
- **UID fallback:** if no `UID`, generate one with the existing `genId()` helper at [renderer.js:1207](../renderer.js#L1207).
- **Drop past events:** any event whose `start` is before `Date.now()` is excluded from the parse result.
- **Drop events past the 24h window:** any event whose `start` is more than 24 hours from now is excluded (matches OAuth window in `gcalListEvents` at [main.js:925-944](../main.js#L925-L944)).
- **RRULE:** if present, set `recurring: true` on the event. Do **not** expand the recurrence. Only the first occurrence (the `DTSTART` itself) is kept.

The parser must not use any external library. Pure regex + string manipulation. Place the parser as a block immediately above `renderGcalEvents`.

##### 4d. Import handler

Wire up the button. Add this near the existing import button wiring (search for `import-btn` in renderer.js):

```js
document.getElementById('gcal-import-btn').addEventListener('click', () => {
  document.getElementById('ics-file-input').click();
});

document.getElementById('ics-file-input').addEventListener('change', async (e) => {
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
    const byUid = new Map(state.importedEvents.map(ev => [ev.uid, ev]));
    for (const ev of parsed.events) {
      ev.source = 'imported';
      ev.sourceFile = file.name;
      byUid.set(ev.uid, ev);
    }
    state.importedEvents = Array.from(byUid.values());
    await window.api.writeImportedEvents({ events: state.importedEvents });
    showToast(`Imported ${parsed.events.length} event${parsed.events.length !== 1 ? 's' : ''} from ${file.name}`, false);
    // Re-render the calendar panel
    renderCalendarPanel();
  } catch (err) {
    console.error('[ics] import failed:', err);
    showToast(`ICS import failed: ${err.message || err}`, true);
  }
  e.target.value = '';
});
```

Use the existing `showToast(message, isError)` helper — do not invent new UI for messages.

##### 4e. Load on startup

Inside the existing `loadFromDisk()` or `init()` function (whichever runs at boot), add a call to load imported events into state:

```js
const imp = await window.api.readImportedEvents();
state.importedEvents = (imp && Array.isArray(imp.events)) ? imp.events : [];
// Prune past events on load — keeps the file from growing forever
const now = Date.now();
state.importedEvents = state.importedEvents.filter(ev => {
  const s = (ev.start && (ev.start.dateTime || ev.start.date));
  return s && new Date(s).getTime() > now;
});
```

If pruning changed the count, persist the pruned list back.

##### 4f. Merged render

Refactor `renderGcalEvents(events)` (existing line 1966) so it accepts only OAuth events but internally merges with `state.importedEvents` for display. The simplest path: rename the existing function to `renderCalendarPanel()`, drop the parameter, and have it:

1. Read the most recently fetched OAuth events from a new state field `state.lastGcalEvents` (set inside `loadGcalEvents` at line 2027 before calling render).
2. Tag OAuth events with `source: 'oauth'` and imported events with `source: 'imported'`.
3. Concatenate, sort by `start.dateTime || start.date` ascending.
4. Slice to the first 5 (matching existing behavior).
5. Render each row. For `source: 'imported'`, prepend `📎 ` to the time label. Add class `gcal-item-imported` to the row. Append a `<button class="gcal-delete-btn" data-imported-uid="${uid}" title="Remove this imported event">×</button>` to the row.
6. For events with `recurring: true`, append a small inline tag after the summary: `<span class="gcal-recurring-tag" title="Recurring event — only the first occurrence is shown in v1">↻</span>`.
7. For OAuth events, keep the existing click-to-open-htmlLink behavior. For imported events, no click-to-open (no URL available).
8. After insertion, wire up the delete buttons: clicking removes by `uid` from `state.importedEvents`, persists via `writeImportedEvents`, re-renders.

Update every existing call site of `renderGcalEvents(...)` to `renderCalendarPanel()`.

For the tooltip on imported events, include the source filename:

```js
const tipParts = [ev.summary || '(no title)'];
if (ev.location) tipParts.push('@ ' + ev.location);
if (ev.description) tipParts.push('— ' + String(ev.description).slice(0, 200));
if (ev.source === 'imported' && ev.sourceFile) tipParts.push('From: ' + ev.sourceFile);
row.title = tipParts.join('\n');
```

#### 5. `style.css`

Add new rules at the end of the file. Match the existing color palette (purple accents, dark background — inspect existing `.gcal-item` rule for tone). Suggested values, but pick consistent with existing styles:

```css
.gcal-item-imported {
  position: relative;
}

.gcal-item-imported .gcal-time::before {
  content: '';  /* the 📎 is already in the time string via renderer */
}

.gcal-delete-btn {
  position: absolute;
  top: 4px;
  right: 4px;
  background: transparent;
  border: none;
  color: inherit;
  opacity: 0.4;
  cursor: pointer;
  font-size: 12px;
  padding: 2px 4px;
  line-height: 1;
}

.gcal-delete-btn:hover {
  opacity: 1;
  color: #ff6b6b;
}

.gcal-recurring-tag {
  display: inline-block;
  margin-left: 4px;
  font-size: 10px;
  opacity: 0.6;
  cursor: help;
}
```

Do not introduce new color variables. Reuse what's there.

---

## Dependencies

- **APIs:** None new. Existing Electron `ipcRenderer` / `ipcMain` only.
- **Libraries / packages:** None new. Vanilla JS, no `ical.js`, no `node-ical`, no parser libraries.
- **Secrets / accounts:** None.
- **Environment:** Node 18+ (existing requirement). Electron 33.x (existing). Windows packaging via `electron-builder` (existing).

---

## Output Artifact Spec

### Modified files

- [c:\Users\qshin\Desktop\TASQER\index.html](../index.html) — +2 lines (button + hidden input)
- [c:\Users\qshin\Desktop\TASQER\renderer.js](../renderer.js) — +~180 lines (parser + handler + refactored render + load-on-boot)
- [c:\Users\qshin\Desktop\TASQER\style.css](../style.css) — +~25 lines
- [c:\Users\qshin\Desktop\TASQER\main.js](../main.js) — +~12 lines (path + 2 IPC handlers)
- [c:\Users\qshin\Desktop\TASQER\preload.js](../preload.js) — +2 lines

### New file (runtime, not committed)

- `imported_events.json` — created on first import.
  - Dev mode: `<project>/imported_events.json` (alongside `tasks.json`)
  - Packaged mode: `<userData>/imported_events.json` (mirroring existing pattern)
  - Shape: `{ "events": [ <normalized event object>, ... ] }`

### Sample `imported_events.json`

```json
{
  "events": [
    {
      "uid": "abc123@google.com",
      "summary": "Sync with Boughtnex team",
      "start": { "dateTime": "2026-05-27T14:00:00.000Z" },
      "end":   { "dateTime": "2026-05-27T15:00:00.000Z" },
      "location": "Google Meet",
      "description": "Weekly sync — agenda in the doc",
      "recurring": false,
      "source": "imported",
      "sourceFile": "invite.ics"
    }
  ]
}
```

---

## Validation Criteria

- [ ] **Boot:** `npm start` launches widget; no console errors; calendar panel renders existing OAuth events as before.
- [ ] **Button visible:** `📥` button appears next to `↻` in calendar panel header.
- [ ] **File picker:** clicking `📥` opens the OS file picker filtered to `.ics`.
- [ ] **Single-event import:** importing a Google Calendar `.ics` export of a single future event shows that event in the panel within 1s, marked with leading `📎`.
- [ ] **Persistence:** restart the app; the imported event still shows.
- [ ] **Per-event delete:** clicking the `×` on an imported row removes only that row; refreshing keeps it removed; `imported_events.json` reflects the deletion.
- [ ] **All-day event:** importing an all-day event shows label `all-day` (matching OAuth all-day behavior).
- [ ] **Recurring event:** importing an `.ics` with `RRULE` shows the first occurrence with `↻` tag; hovering the tag shows the explanation.
- [ ] **Past events:** importing an `.ics` containing only past events shows toast `No upcoming events in this file`; nothing is added.
- [ ] **Duplicate import:** importing the same `.ics` twice does not duplicate the row (UID-based dedupe).
- [ ] **Tooltip:** hovering an imported row shows summary + location + `From: <filename>`.
- [ ] **No dependency change:** `package.json` is identical; `package-lock.json` unchanged.
- [ ] **Build still works:** `npm run build` (electron-builder) completes successfully.

---

## Open Assumptions (Forge to confirm)

1. **`showToast(message, isError)` exists** — Storm's scan saw `showToast` used throughout `renderer.js`. Confirm by grepping; if signature differs, adapt.
2. **`gcal-icon-btn` class exists in CSS** — used by existing `gcal-refresh-btn`. Reuse it for `gcal-import-btn`.
3. **`renderGcalEvents` is only called from inside `renderer.js`** — refactoring it to `renderCalendarPanel()` is safe. Confirm via grep; if any external call exists, leave the old name as an alias.
4. **`loadFromDisk()` or `init()` boot order** — boot-load of `state.importedEvents` must run **before** the first `renderCalendarPanel()` call. Verify the existing boot sequence and slot the call in correctly.
5. **Calendar panel only shows 24h window** — the existing OAuth fetch is hardcoded to 24h. v1 mirrors this for imported events. If user reports they want a longer window, that's v2.
6. **The `📎` glyph renders cleanly in the existing font stack** — if Electron's system font on Windows shows it as a tofu box, fall back to `📌` or a CSS-rendered SVG. Visual smoke test required.

---

*The rune is carved. The cyan is set. Forge will see the marks.*
