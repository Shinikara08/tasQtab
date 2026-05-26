# Brainstorm — TasQ Tab ICS Import

**Date:** 2026-05-26
**Origin:** Hiru's scout report. Jeffrey wants `.ics` import in the calendar panel of TasQ Tab so he can sideload invites from accounts that aren't OAuth-connected (Boughtnex, personal, clients). Editable. Merged into one chronological list with the existing OAuth events. Recurring events: open question for v1.

---

## Problem

TasQ Tab's calendar panel currently shows one OAuth-connected Google account. Jeffrey receives meeting invites at *other* accounts. Those invites are invisible to the widget — he has to bounce between Gmail tabs and the widget, defeating the purpose of having an on-screen calendar marker. The widget is dense and meant to be the single surface; missing invites breaks that.

## Hypothesis

A file-drop `.ics` import bypasses multi-account OAuth complexity. Jeffrey forwards or exports the invite, drops the file in via a new button next to the existing 🔄 refresh, and the event joins the chronological list. One-time per invite. Editable. Forgettable.

---

## Four Angles

### Layer 1 — The Obvious
Bundle `ical.js` (or `node-ical`). Parse full RFC 5545. Expand RRULE client-side. Store in `imported_events.json`. Render with a badge.

- **blue:** Handles everything — recurring events, exceptions, timezones, all-day events. Battle-tested library. Future-proof.
- **pink:** ~80KB dep on a deliberately dependency-light, CSP-strict Electron widget. Parser footprint bigger than the feature it serves. Sets a precedent that breaks the widget's nature.

### Layer 2 — The Shortcut
40-line regex parser. Handle `VEVENT` + `UID` + `SUMMARY` + `DTSTART` + `DTEND` + `LOCATION` + `DESCRIPTION` + `TZID`. **Skip `RRULE` entirely in v1.** 90% of "forward this invite" `.ics` files are single events. If a recurring file shows up, expand only the first instance and flag it.

- **blue:** No deps. CSP-clean. Ships in hours. Reuses the existing TZ abbreviation map in `renderer.js`. Matches widget's nature. Trivial to debug.
- **pink:** Will need to handle line folding (RFC 5545 §3.1: lines beginning with whitespace continue the previous line). Outlook quirks. Escaped commas/semicolons in `SUMMARY`. `RRULE` punt creates v2 debt.

### Layer 3 — The Outside-the-Box
Don't import files. **Subscribe to a `webcal://` URL.** Jeffrey pastes the public iCal feed URL of his other Google Calendar; TasQ polls every 15 min; events stay current automatically. Live secondary calendar feed, not one-shot imports.

- **blue:** Solves the *real* problem (see my other calendar) instead of the surface problem (import a file). Live-updating. Set once, forget.
- **pink:** Requires Jeffrey to make the other calendar public (most won't / shouldn't for work calendars). Adds polling logic + network surface. Solves a different problem than the one asked. **Park as v2.**

### Layer 4 — The Jeffrey-Specific Play
Take Layer 2, tailor to TasQ Tab's existing patterns:

- New button at `index.html` line 69, `gcal-icon-btn` style, glyph `📥`, title `"Import .ics file"`
- Hidden `<input type="file" accept=".ics,text/calendar">` mirroring the existing `md-file-input` pattern at `index.html` line 109
- Parser inline in `renderer.js`, lives next to the markdown parser around line 1212 (same neighborhood, same coding style)
- Reuse TZ abbr map at `renderer.js` lines 1220-1241 — do not re-import a TZ library
- `imported_events.json` alongside `tasks.json`; new `window.api.readImportedEvents()` / `writeImportedEvents()` IPC pair in `main.js` + `preload.js`
- Merge into `#gcal-list` chronologically with existing OAuth events; visual marker = small `📎` glyph + faint left border (widget is dense, keep it subtle)
- Per-event 🗑 button on imported entries only
- Duplicate detection by `UID` — same `UID` = update in place, not append
- **`RRULE` = v2.** If found, show first instance, mark visibly

- **blue:** Ships in 2-3 hours. Zero new deps. Native to widget's voice. Solves the asked-for problem completely.
- **pink:** Doesn't solve the live-feed problem. Jeffrey will likely want Layer 3 (webcal subscription) as v2. Acknowledge so the road forward is visible.

---

## ICE Scorecard

```
IDEA: L1 — ical.js full parser
Impact:     8/10 — covers every edge case
Confidence: 9/10 — proven library
Ease:       5/10 — adds dep, CSP review, ~80KB
ICE Score:  7.3
Verdict:    Park it (overkill for the ask)

IDEA: L2 — Regex parser, single events
Impact:     7/10 — covers 90% of forward-the-invite flow
Confidence: 9/10 — known patterns, known files
Ease:       9/10 — inline, no deps
ICE Score:  8.3
Verdict:    Build now

IDEA: L3 — webcal:// subscription
Impact:     9/10 — actually solves "see my other calendar"
Confidence: 6/10 — requires public-calendar setup
Ease:       4/10 — polling, network, security surface
ICE Score:  6.3
Verdict:    Park as v2

IDEA: L4 — L2 + Jeffrey-stack tailoring
Impact:     8/10 — solves the ask + sets pattern
Confidence: 9/10 — reuses existing widget patterns
Ease:       9/10 — ~3hr build, zero deps
ICE Score:  8.7
Verdict:    Build now — this is the path
```

---

## Chosen Path

**Layer 4.** Regex parser, inline, single-event focus, `RRULE` deferred, reuse TZ map, merge into existing list with subtle marker. webcal subscription stays in the cathedral as v2.

## Suggested Builder Type

**Code (Forge → Claude Code).** Direct file edits to existing Electron app. No new repo, no n8n, no Next.js. Rune confirms.

## Files in Scope

- `index.html` — new import button next to refresh; hidden file input
- `renderer.js` — `.ics` parser + import handler + merge into `#gcal-list` + per-event delete
- `style.css` — `📎` glyph + faint left border for imported events
- `main.js` — IPC handlers for reading/writing `imported_events.json`
- `preload.js` — expose `readImportedEvents` / `writeImportedEvents` via `window.api`
- **New:** `imported_events.json` (data file, gitignored / app-data)

## Open Questions for Rune

1. **Recurring event UX copy** — when a v1 `.ics` has `RRULE`, what exactly does the marker say? `↻ recurring · showing first occurrence only` is honest. `↻ +N more in series` is dishonest unless we actually expand. Pick the honest one.
2. **Visual marker** — `📎` glyph + faint left border, OR italic title, OR small "from .ics" footer line. Pick one. Don't stack.
3. **Source labeling** — should imported events show *which file* / *which account* they came from? E.g., `from boughtnex_invites.ics`. Adds clarity, adds clutter. Storm leans yes-but-subtle: footer line in faint text.
4. **Clear-all** — single `🗑 clear all imported events` button somewhere (maybe in Settings?), or only per-event delete? Storm leans per-event-only for v1, settings clear-all in v2.
5. **Past events** — if the `.ics` includes events from last week, do we drop them on import, or show them? Storm leans drop-past — the panel is for upcoming events. But check the existing OAuth display logic to mirror its behavior.
6. **All-day events** — `.ics` uses `DTSTART;VALUE=DATE:20260526` (no time). How does the existing panel render all-day events from OAuth? Mirror that.

## Out of Scope (v2 candidates)

- `webcal://` URL subscription (Layer 3) — solves the live-feed problem
- `RRULE` expansion (full recurring event support)
- Multi-account OAuth (the "real" fix, but a much bigger build)
- Two-way sync (writing back to .ics or to a remote calendar)

---

*Sealed by Storm. Ready for Rune.*
