# Prompt — TZ Picker: Native `<select>` + External Search Filter

**Carved:** 2026-05-26
**From:** [brainstorm.md](./brainstorm.md) — chosen path: **Layer 2** (native `<select>` for each clock + one shared search input that filters `<option>` tags across all four)

---

## Builder Type

**Forge variant:** Code
**Why:** Pure delete-and-restore in the existing Electron app. No new repo, no new deps. Mostly deletion of the custom popup machinery added in the prior round.

---

## Goal (Definition of Done)

After install, each clock slot uses a native HTML `<select>` dropdown for timezone selection — the OS draws it at the platform's preferred font/size/line-height (the look Jeffrey originally approved). A single search input sits above the clocks grid, full width. Typing in it instantly hides any `<option>` across all four selects that doesn't match. When no timezone matches the query, each select shows a single disabled `<option>` reading "No matches" and the filter input gets a faint red border. Clearing the input restores all options. Picking an option from any clock's dropdown updates that clock immediately (same as the original behavior). The 💾 save button still persists selections to `config.json`. The entire custom popup machinery (`tzPickerState`, `openTzPicker`, `renderTzList`, `commitTzPick`, `.tz-picker` / `.tz-list` / `.tz-item` CSS, etc.) is removed from the codebase.

The build is complete when:
- `npm start` boots without errors
- Clicking any clock opens a native OS dropdown (same look as 1.16.x and earlier)
- Typing "manila" in the filter narrows all four selects to options containing "manila"
- Typing nonsense narrows to "No matches" + filter input shows red tint
- Clearing the filter restores all options
- Save button still works, config persists across restart

---

## The Prompt

You are editing the existing Electron desktop widget **TasQ Tab**. Vanilla JavaScript, strict CSP, no new dependencies. Match existing style.

### Files you will modify

1. **`index.html`** — restore `<select class="clock-tz">` × 4; add `<input id="tz-filter">`; restructure clocks-panel into column flex; delete the `<div id="tz-picker">` block at the bottom of `<body>`.
2. **`renderer.js`** — delete the custom popup machinery; restore the original `buildClocksPanel()` (selects + options); wire up the new tz-filter input.
3. **`style.css`** — delete `.tz-picker` family; restore `.clock-tz` styling for native `<select>`; add `.tz-filter` styles; add a `.clocks-row` wrapper rule if used.

### File-by-file specification

#### 1. `index.html`

**Find** the current clocks-panel section:

```html
<section id="clocks-panel" class="clocks-panel">
  <div class="clocks-grid">
    <div class="clock-slot" data-slot="0">
      <div class="clock-time">--:--</div>
      <div class="clock-label">—</div>
      <button class="clock-tz no-drag" type="button" data-slot="0" title="Click to change timezone">Pick…</button>
    </div>
    <!-- ... 3 more slots ... -->
  </div>
  <button id="clocks-save" class="clocks-save no-drag" title="Save clocks">💾</button>
</section>
```

**Replace with:**

```html
<section id="clocks-panel" class="clocks-panel">
  <input id="tz-filter" class="tz-filter no-drag" type="text" placeholder="Filter timezones — city or region" />
  <div class="clocks-row">
    <div class="clocks-grid">
      <div class="clock-slot" data-slot="0">
        <div class="clock-time">--:--</div>
        <div class="clock-label">—</div>
        <select class="clock-tz no-drag" data-slot="0" title="Pick timezone"></select>
      </div>
      <div class="clock-slot" data-slot="1">
        <div class="clock-time">--:--</div>
        <div class="clock-label">—</div>
        <select class="clock-tz no-drag" data-slot="1" title="Pick timezone"></select>
      </div>
      <div class="clock-slot" data-slot="2">
        <div class="clock-time">--:--</div>
        <div class="clock-label">—</div>
        <select class="clock-tz no-drag" data-slot="2" title="Pick timezone"></select>
      </div>
      <div class="clock-slot" data-slot="3">
        <div class="clock-time">--:--</div>
        <div class="clock-label">—</div>
        <select class="clock-tz no-drag" data-slot="3" title="Pick timezone"></select>
      </div>
    </div>
    <button id="clocks-save" class="clocks-save no-drag" title="Save clocks">💾</button>
  </div>
</section>
```

**Delete** the entire `<div id="tz-picker">` block elsewhere in the body (the shared timezone picker popup).

#### 2. `renderer.js`

##### 2a. Delete entirely (all custom-popup machinery)

Remove these functions and the supporting state:

- `tzPickerState` (the object at module scope)
- `setupTzPicker()`
- `openTzPicker(slotIndex)`
- `closeTzPicker()`
- `renderTzList(query, preserveFilter)`
- `commitTzPick(zone)`

Also remove the call to `setupTzPicker()` inside `buildClocksPanel()`.

The helpers `getTzZones()`, `formatTzLabel(z)`, `tzGmtOffset(tz)`, `tzShortLabel(tz)`, `buildTimezoneOptionsList()` all stay — they're still used by the new code.

##### 2b. Restore native `buildClocksPanel()`

Replace the current `buildClocksPanel()` with this:

```js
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
```

##### 2c. Add `setupTzFilter()`

Add this new function (place it near the other clock helpers):

```js
function setupTzFilter() {
  const input = document.getElementById('tz-filter');
  if (!input || input.dataset.wired === '1') return;
  input.dataset.wired = '1';

  input.addEventListener('input', () => applyTzFilter(input.value));
  // Esc clears the filter quickly.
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
    let firstVisible = null;
    let perSelectMatch = false;
    // Walk all real options (skip any synthetic "No matches" we may have added).
    const realOptions = Array.from(select.querySelectorAll('option[data-real="1"]'));
    // First-time call: tag every option so re-runs are cheap.
    if (!realOptions.length) {
      for (const opt of select.options) opt.dataset.real = '1';
    }
    for (const opt of select.options) {
      if (!opt.dataset.real) continue;
      const matches = !q ||
        opt.textContent.toLowerCase().includes(q) ||
        opt.value.toLowerCase().includes(q);
      opt.hidden = !matches;
      if (matches) {
        perSelectMatch = true;
        anyMatch = true;
        if (!firstVisible) firstVisible = opt;
      }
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
```

Notes:
- Uses `opt.hidden = true/false` to hide non-matching options. Chromium's native select respects this — options vanish from the dropdown list when opened.
- Tags every original option with `data-real="1"` on first run so synthetic `tz-no-matches` options can be distinguished from real ones.
- Esc on a focused filter input clears it.

##### 2d. No changes to `tickClocks`, `loadClocksFromConfig`, `markClocksDirty`

These all work as-is — they operate on `clocksState.selected[i]` and the DOM `clock-time` / `clock-label` elements, both unchanged.

#### 3. `style.css`

##### 3a. Delete (entire blocks)

Remove these blocks completely:

- `.tz-picker { ... }` and `.tz-picker.hidden { display: none; }`
- `.tz-picker::after { ... }` (the corner indicator)
- `.tz-search { ... }` and `.tz-search:focus { ... }`
- `.tz-list { ... }`
- `.tz-item { ... }` and `.tz-item:hover`, `.tz-item.highlighted`, `.tz-item.current`
- `.tz-empty { ... }`

##### 3b. Restore native `<select>` styling for `.clock-tz`

The current `.clock-tz` rule was set up for a `<button>`. The select needs nearly the same look but without text-align center (the OS-native select arrow eats one side). Final rule:

```css
.clock-tz {
  appearance: none;
  -webkit-appearance: none;
  -moz-appearance: none;
  font-family: inherit;
  background-color: rgba(0, 0, 0, 0.35);
  border: 1px solid var(--border-strong);
  color: var(--text-dim);
  font-size: 9px;
  padding: 2px 4px;
  width: 100%;
  cursor: pointer;
  border-radius: 3px;
}
.clock-tz:hover { border-color: var(--gold); color: var(--text); }
.clock-tz option { background: #1a1a2e; color: var(--text); font-size: 11px; }
```

##### 3c. Restructure clocks-panel for column flex + add filter

Change `.clocks-panel` from `flex-row` to `flex-column` so the filter input sits above the grid:

```css
.clocks-panel {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
  background: rgba(0, 0, 0, 0.28);
  flex-shrink: 0;
}

.clocks-row {
  display: flex;
  align-items: stretch;
  gap: 6px;
}

.tz-filter {
  font-family: inherit;
  font-size: 11px;
  padding: 5px 8px;
  background: rgba(0, 0, 0, 0.4);
  border: 1px solid var(--border-strong);
  color: var(--text);
  border-radius: 4px;
  outline: none;
  width: 100%;
}
.tz-filter:focus { border-color: var(--gold); }
.tz-filter::placeholder { color: var(--text-faint); }
.tz-filter.no-matches {
  border-color: var(--status-blocked);
  color: var(--status-blocked);
}
```

`.clocks-grid`, `.clock-slot`, `.clock-time`, `.clock-label`, `.clocks-save` rules stay unchanged.

---

## Dependencies

- **APIs:** None new.
- **Libraries / packages:** None new.
- **Secrets / accounts:** None.
- **Environment:** No changes. Node 18+, Electron 33.x.

---

## Output Artifact Spec

### Modified files

- [index.html](../index.html) — clocks-panel restructured (~30 lines changed; `<button class="clock-tz">` × 4 → `<select class="clock-tz">` × 4; new `<input id="tz-filter">`; new `<div class="clocks-row">` wrapper; entire `<div id="tz-picker">` block deleted)
- [renderer.js](../renderer.js) — net −~250 lines (delete `tzPickerState`, `setupTzPicker`, `openTzPicker`, `closeTzPicker`, `renderTzList`, `commitTzPick`) + ~60 lines added (restored `buildClocksPanel`, new `setupTzFilter` + `applyTzFilter`)
- [style.css](../style.css) — net −~120 lines (delete `.tz-picker` family) + ~30 lines added (`.tz-filter`, `.clocks-row`, restored `.clock-tz option` styling)

### No new files

This is purely a revert + small additive feature. No new artifacts.

---

## Validation Criteria

- [ ] **Boot clean:** `npm start` → no console errors; clocks panel renders with one row of filter input above the four-clock grid.
- [ ] **Native dropdown:** clicking any clock's TZ select opens the OS-native dropdown (Chromium-rendered on Windows). Font and line-height match other OS dropdowns. Same visual quality as TasQ Tab 1.16 and earlier.
- [ ] **Instant filter — match found:** typing "manila" → all four selects, when opened, show only options containing "manila" (case-insensitive).
- [ ] **Instant filter — no match:** typing random characters like "zzzzz" → each select shows only a single disabled "No matches" option. Filter input border turns faint red (`--status-blocked` color).
- [ ] **Clearing the filter:** deleting all text in the filter restores the full option list across all selects. Red border clears.
- [ ] **Esc clears the filter:** pressing Esc while focused on the filter clears the text and resets options.
- [ ] **Selection still works:** picking a different timezone from any select updates that clock's time/label immediately (visible in real-time).
- [ ] **Save still works:** clicking 💾 persists current selections; restarting the app restores them.
- [ ] **Persistence across reload:** widget reload (Ctrl+R / tray Reload) preserves the four selected timezones.
- [ ] **No leftover code:** grep for `tzPickerState`, `openTzPicker`, `renderTzList`, `commitTzPick`, `setupTzPicker`, `closeTzPicker`, `.tz-picker`, `.tz-list`, `.tz-item` returns no matches in any modified file.
- [ ] **No leftover DOM:** index.html has no `<div id="tz-picker">` element.
- [ ] **Visual match to 1.16:** open the picker dropdown side-by-side with a pre-1.17 screenshot — visually indistinguishable.

---

## Open Assumptions (Forge to confirm)

1. **`<option hidden>` works in Chromium 130+ (Electron 33).** Standard HTML5; Chromium has supported this for years. Smoke test: filter by "manila", open dropdown, confirm only matching options visible. If hidden doesn't work (very unlikely), fall back to rebuilding `<select>` options on each filter change.
2. **`getTzZones()` is still in renderer.js.** Confirmed in the file from the prior `buildClocksPanel`. Reuse without modification.
3. **`formatTzLabel(z)` is still in renderer.js.** Confirmed. Returns "Asia/Manila (GMT+8)" style.
4. **`clocksState.selected[i]` is the source of truth.** Existing code reads/writes this; native `<select>` change handler writes back to it. No change.
5. **Removing the `<div id="tz-picker">` from the body is safe.** No code other than the deleted functions references it. Grep `getElementById('tz-picker')` to confirm.
6. **The `appearance: none` on `.clock-tz` is OK** — it removes the WebKit/Mozilla dropdown arrow chrome from the trigger but does NOT prevent the OS-native dropdown from appearing when clicked. Verified Chromium behavior.
7. **The `.no-drag` class on the filter input is correct.** TasQ Tab uses `-webkit-app-region: drag` on the panel; inputs need `no-drag` to be clickable. Existing inputs (embed-input, clickup-token, etc.) all have this.

---

*The rune is carved. The cyan is set. Forge will see the marks.*
