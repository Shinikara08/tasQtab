# Brainstorm — TZ Picker: Native vs. Custom

**Date:** 2026-05-26
**Origin:** Jeffrey: "the font is too big for cell size. The very first version that has a timezone looks good. Now it messed up but only the selection for timezone. Other than that, all are good." Eleven iterations on font-size / padding / line-height of the custom popup have not converged.

---

## Problem

The custom-HTML timezone picker (added in the searchable-combobox round) does not match the visual quality of the original native `<select>`. Native `<select>` is rendered by the operating system — Windows draws the dropdown at the OS's preferred font, with correct line-height, with subpixel rendering tuned for that font on that DPI. CSS in a CSP-strict Electron renderer cannot match that. Every iteration on font-size / padding / line-height closes one gap and opens another.

Other than this one widget, the app is in good shape. The custom popup is the only place we're fighting the OS for rendering.

## Hypothesis

Revert the picker's *rendering* to native — but keep the *search* capability bolted on as a sibling input. Browser draws the dropdown (looks like the version Jeffrey liked). A search box above filters the `<option>` list (preserves the feature we added searchability for). One small chunk of code; no more CSS pixel battles.

---

## Four Angles

### Layer 1 — The Obvious
Keep iterating font-size, line-height, padding. Try 9px. Try 12px. Try `vh`-based units. Maybe it converges this time.

- **blue:** Familiar path. Every value we try is reversible.
- **pink:** We've tried this for 11 rounds. No convergence. The architectural gap is real — CSS in a CSP-strict Electron renderer cannot perfectly match OS-drawn dropdowns at sub-pixel level. The current approach is a tar pit.

### Layer 2 — The Shortcut
**Revert to native `<select>`** for each clock + add a single search input above the clocks row. User types in the search → JS filters the `<option>` tags across all four selects (hides non-matching). User opens any clock's dropdown → sees only filtered options, picks one.

- **blue:** Best of both worlds. Native rendering = the look Jeffrey already approved. External search = the feature we built the custom popup for. ~30 lines of code total. We've already done similar filtering on the task import side.
- **pink:** Search input lives outside the dropdown rather than inside (small UX delta from typical "search inside the dropdown" pattern). One shared search filters ALL four clocks at once — fine for finding a TZ, but if user wants different filters per clock they can't. Probably not a real need.

### Layer 3 — The Outside-the-Box
**Pure typeahead input — no dropdown at all.** Each clock-slot becomes an autocomplete input. User types "manila" → autocomplete dropdown suggests "Asia/Manila (GMT+8)". Press enter or click to set. No grid, no `<select>`.

- **blue:** Most modern UX. Single interaction model.
- **pink:** Custom dropdown rendering needed for the autocomplete suggestions — same OS-vs-CSS rendering fight returns. Doesn't actually solve the problem we're fixing.

### Layer 4 — The Jeffrey-Specific Play
**Pure native `<select>` with browser-built-in typeahead. No external search input.** User clicks the select, types `as` while focused → browser jumps to first option starting with "as" (Asia/...). IANA names are alphabetical, typeahead works naturally.

- **blue:** Zero CSS to manage. Pure OS rendering. Looks like the version Jeffrey said "looks good." Ships in 15 minutes.
- **pink:** Loses the explicit search bar Jeffrey asked for in the original ask. Typeahead is silent (no visible "I'm filtering" feedback). If Jeffrey wanted visible filtered results across all clocks at once, this doesn't do that.

---

## ICE Scorecard

```
IDEA: L1 — Keep iterating CSS values
Impact:     3/10 — even if it lands eventually, it stays fragile
Confidence: 3/10 — eleven rounds is the evidence
Ease:       5/10 — easy per round, hard in total
ICE Score:  3.7
Verdict:    Park it (tar pit)

IDEA: L2 — Native <select> + external search filter
Impact:     9/10 — fixes the rendering AND preserves search
Confidence: 9/10 — both pieces are simple, well-trodden
Ease:       8/10 — ~30 lines, mostly removing the custom popup
ICE Score:  8.7
Verdict:    Build now

IDEA: L3 — Typeahead autocomplete only
Impact:     6/10 — fixes rendering for a different paradigm
Confidence: 5/10 — custom autocomplete UI brings back the same fight
Ease:       4/10 — more code than L2 or L4
ICE Score:  5.0
Verdict:    Park it (re-introduces the problem we're escaping)

IDEA: L4 — Pure native <select>, browser typeahead
Impact:     7/10 — fixes rendering fully but loses visible search
Confidence: 10/10 — guaranteed to work, it's just the original
Ease:       10/10 — delete the custom popup, restore <select>
ICE Score:  9.0
Verdict:    Build now if Jeffrey accepts losing the visible search bar
```

---

## Chosen Path

**Layer 2 — Native `<select>` + external search filter.**

ICE 8.7 is slightly below L4 (9.0), but L2 preserves the searchable feature Jeffrey explicitly asked for in the original "add searchbar for timezone selection" round. L4 would be a regression on that ask. L2 wins on net.

Implementation:
- Revert each `.clock-tz` button → `<select class="clock-tz">` (rebuild the options from `getTzZones()` like the original code did)
- Add one `<input id="tz-filter">` in the clocks-panel area (above the grid)
- JS: input listener filters the `<option>` elements in all four selects — hides those that don't match
- Delete the entire `.tz-picker` / `.tz-list` / `.tz-item` CSS and the `openTzPicker` / `renderTzList` / `setupTzPicker` / `commitTzPick` JS machinery
- The `formatTzLabel`, `getTzZones`, `tzGmtOffset` helpers stay — they're still useful for the `<option>` text content

## Suggested Builder Type

**Code (Forge → Claude Code).** Pure delete-and-restore in the existing Electron app. Rune confirms.

## Files in Scope

- `index.html` — restore `<select class="clock-tz">` × 4, add `<input id="tz-filter">` somewhere in the clocks-panel header
- `renderer.js` — remove the entire custom popup machinery (`openTzPicker`, `renderTzList`, `setupTzPicker`, `commitTzPick`, `closeTzPicker`, `tzPickerState`); restore the original `buildClocksPanel()` that populates each `<select>` with `<option>` tags; wire up the new tz-filter input
- `style.css` — delete `.tz-picker`, `.tz-list`, `.tz-item`, `.tz-search`, `.tz-empty`, `taskCardFlash`-not-related styles, plus the `::after` corner indicator; restore the original `.clock-tz` styles for native `<select>`

## Open Questions for Rune

1. **Where does the search input live?** Inside the clocks-panel header (left of the grid, taking up a small slot), above the grid (extra row), or as a dropdown/popover that only appears when needed? Storm leans `above the grid as a thin row` — minimal visual change to the panel.
2. **Search behavior:** instant filter as user types (every keystroke filters), or filter only on Enter? Storm leans `instant`.
3. **Empty filter UX:** when no `<option>` matches the filter, what happens? Hide all and show a message? Or just no items in the dropdown? Storm leans `no items + greyed-out search input to signal nothing matches`.
4. **Keep the search box visible always or hide it by default?** Storm leans `always visible — small, faint`. The clocks-panel is dense already; another row adds maybe 24px.
5. **One shared search filter for all four clocks, or per-clock?** Storm leans `shared` — typical use is "find this TZ" not "find different TZs for each clock."
6. **Existing dropdown clear pattern reuse:** existing CSS handles "Configure X" empty states gracefully. Reuse that styling?

## Out of Scope (v2 candidates)

- Per-clock filter (only relevant if Jeffrey wants different searches per slot)
- Recent/favorite timezones list
- Smart suggestions (your current TZ first, then common ones)

---

*Sealed by Storm. Ready for Rune.*
