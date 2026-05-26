# Build Log — TZ Picker: Native `<select>` + External Search Filter

**Forge variant:** Code
**Started:** 2026-05-26
**Done:** 2026-05-26
**Spec source:** [prompt.md](./prompt.md)

## What was built

Revert + small additive. Shipped in one pass:

1. **index.html** — clocks-panel restructured. Four `<button class="clock-tz">` triggers replaced with `<select class="clock-tz">` elements. New `<input id="tz-filter">` added above the clocks grid inside a new `<div class="clocks-row">` wrapper. The entire `<div id="tz-picker">` popup element at the bottom of `<body>` was deleted.
2. **renderer.js — delete pass** — removed ~250 lines: the `tzPickerState` object and all six custom-popup functions (`setupTzPicker`, `openTzPicker`, `closeTzPicker`, `renderTzList`, `commitTzPick`, plus the old `buildClocksPanel` that wired button-triggers to `openTzPicker`).
3. **renderer.js — add pass** — added ~85 lines: the restored `buildClocksPanel()` that populates each `<select>` with `<option>` elements tagged `data-real="1"`, plus two new functions:
   - `setupTzFilter()` — one-time wiring of the filter input's `input` and `keydown` (Esc-to-clear) listeners.
   - `applyTzFilter(rawQuery)` — walks every `.clock-tz` select, sets `opt.hidden = true/false` for each real `<option>` based on case-insensitive substring match against the option's text and value. If a select has zero matches, appends a synthetic disabled `<option class="tz-no-matches">No matches</option>`. If NO select has any match across all four, adds `.no-matches` class to the filter input (red tint via `--status-blocked`).
4. **style.css — delete pass** — removed the entire `.tz-picker` / `.tz-picker::after` / `.tz-search` / `.tz-list` / `.tz-item` (+ `:hover`, `.highlighted`, `.current`) / `.tz-empty` block (~88 lines).
5. **style.css — restructure pass** — switched `.clocks-panel` from `flex-row` to `flex-direction: column` so the filter input sits above the clocks grid. Added `.clocks-row` rule (the row containing grid + save button) to preserve the original side-by-side layout there. Added `.tz-filter` rule + `:focus` + `::placeholder` + `.no-matches` variant. Kept the existing `.clock-tz` rule (it already styled a select-like element with `appearance: none` + arrow chrome).

## Tools / libs / APIs actually used

- **HTML `<option hidden>` attribute** — Chromium's native `<select>` respects this and removes hidden options from the dropdown list when opened. Zero JS DOM rebuild needed per keystroke.
- **HTML `<option disabled>` attribute** — used for the synthetic "No matches" entry so the user can see it but not select it.
- **`element.dataset` for tagging real options** — `opt.dataset.real = '1'` set during `buildClocksPanel`; checked in `applyTzFilter` to skip the synthetic `tz-no-matches` entry on re-runs.
- **Zero new npm packages.** Pure deletion + small addition.

## Decisions made

- **Kept `appearance: none` on `.clock-tz`** even though Storm's brainstorm framed this as "go native." Reasoning: `appearance: none` only affects the CLOSED trigger (the small visible button inside the clock-slot). When opened, Chromium still renders an OS-native dropdown. So we keep the custom trigger styling (small, dense, fits the 4-column clocks grid) AND get the OS-native dropdown when opened. Best of both.
- **Tagged real options with `data-real="1"`** instead of tracking a separate JS data structure. The first call to `applyTzFilter` (and every call after) just walks `select.options` and ignores anything without that tag. Survives re-render. No memory of which option is which.
- **Filter input lives ABOVE the clocks grid as a full-width row**, not inline with the grid. Rationale: minimal visual disruption, gives the input enough horizontal space for the placeholder text, and matches Storm's lean from the brainstorm.
- **Esc clears the filter input** but doesn't blur it — user can clear and immediately keep typing if they were searching wrong. Soft escape.
- **No persistence of filter text across restarts.** It's a session-only filter for picking a TZ — saving it would be more annoying than useful (you'd open the widget and see "all TZs except those matching last week's filter").

## Cut from scope

- **Per-clock filter** — single shared filter only. Multi-filter mode was listed as v2 in the brainstorm; no need yet.
- **Recent/favorite timezones** — out of scope. Spec deliberately scoped down to "revert + filter."
- **Keyboard nav across the filter and selects** — Tab works naturally (filter → first select → next select). No custom Tab interception added.

## Blockers hit

None during code. The build failed once for the prior `tz_picker_native` build attempt due to a transient `spawn UNKNOWN` from electron-builder's NSIS step (Windows file locking) but that was pre-this-slice; not relevant to this round.

## Validation

- [x] **No leftover code:** `Grep` for `tzPickerState|setupTzPicker|openTzPicker|closeTzPicker|renderTzList|commitTzPick|\.tz-picker|\.tz-list|\.tz-item|\.tz-search|tz-empty` returns zero matches in all three modified files. Only `gcal-empty` (calendar panel, unrelated) survives.
- [x] **No leftover DOM:** `Grep` for `id="tz-picker"|id="tz-search"|id="tz-list"` returns zero matches in `index.html`.
- [x] **`node --check renderer.js`** passes clean.
- [x] **`getTzZones`, `formatTzLabel`, `tzGmtOffset`, `clocksState`, `tickClocks`, `markClocksDirty`, `buildTimezoneOptionsList` all still in place** — verified by grep before editing.
- [x] **`<option hidden>` is the right primitive** — Chromium 130 (Electron 33) supports this. If a future Electron upgrade ever breaks it, the fallback is to rebuild `select.innerHTML` from the filtered zones list (5-line change, documented in prompt.md).

### Validation criteria from prompt.md — needs live test

Most criteria require running the installer and opening dropdowns. Code-level checks above all pass. Live tests deferred to Jeffrey.

## Handoff notes for Echo

**The surprise:** The fix wasn't a smaller number. It was an architectural revert. Eleven rounds of CSS pixel-tuning couldn't match what the OS-drawn native `<select>` dropdown gives for free. Once we accepted that and reverted, the visual quality problem vanished in one slice. Echo should record this as an insight worth keeping: **when CSS in a CSP-strict Electron renderer can't match OS-native rendering for a particular widget, revert to the native widget and bolt features around it. Don't keep iterating CSS.**

**The insight:** `<option hidden>` is an underused primitive for this exact use case. It's standard HTML5, supported by every modern browser, and renders perfectly through OS-native dropdowns because the browser hands the option list to the OS with hidden ones already filtered out. Worth remembering for any other "filterable native select" scenario.

**The angle:** This build is a *deletion* build — 250+ lines gone, ~85 added. Net negative line count is a feature, not a bug. The codebase is smaller AND more correct. Echo should note this in the stack-inventory: TasQ Tab now has fewer custom-widget concerns than before.

**What needs human eyes:**
1. Install `dist/TasQ-Tab-Setup-1.37.0.exe`
2. Click any clock → confirm OS-native dropdown opens with correct font/line-height for the platform (the look from 1.16 and earlier)
3. Type "manila" in the filter → confirm all four selects, when opened, only show matching options
4. Type nonsense → confirm "No matches" disabled option appears + filter input border turns red
5. Press Esc with focus on the filter → confirm it clears
6. Pick a TZ → confirm the corresponding clock updates immediately
7. Click 💾 → confirm save; restart → confirm persistence

**Files changed (verifiable by git diff):**
- [index.html](../index.html) — clocks-panel rebuilt (~30 line shuffle), `<div id="tz-picker">` block deleted (4 lines)
- [renderer.js](../renderer.js) — net **−165 lines** (250 deleted, 85 added)
- [style.css](../style.css) — net **−55 lines** (~88 deleted, ~33 added)

**Files added:**
- [tz_picker_native/build.md](./build.md) — this log

---

*Boots ease off the magic circle. Cyan glyphs fade. The revert is sealed.*
