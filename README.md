# TasQ Tab

Personal task widget for Windows. Electron desktop app that sits always-on-top in the corner of your monitor and bridges ClickUp, Google Calendar, Gmail, world clocks, and a local notes drawer into one 380x600px tile.

Built for solo operators who live in ClickUp and want a glance-surface instead of switching between four browser tabs all day.

---

## Features

- **ClickUp realtime task sync.** Tasks you add or update in app.clickup.com appear in TasQ Tab within ~15 seconds without manual refresh. Parent task deletions and subtask deletions both propagate. Restoring a task in ClickUp un-archives it locally.
- **ClickUp time tracking.** Built-in timer logs back to ClickUp's scheduling/v1 endpoint, so entries appear in real-time in the ClickUp web UI (not as after-the-fact manual logs).
- **Manual task creation.** Inline form in the import modal for adding a task without leaving the widget — title, client, due date, multiple subtasks via `+ Add subtask`.
- **Calendar integration.** Google Calendar OAuth for one account, plus drop-`.ics`-file sideloading for invites from other accounts. Three-line event cards. Scroll indicator. Per-event delete.
- **Gmail recent inbox.** Read-only OAuth integration with the ~5 most recent inbox items.
- **World clocks.** Four configurable timezone slots with a searchable filter that hides non-matching options in the native dropdowns.
- **Custom resize controls.** 50% throttled window resize sensitivity. 75% throttled custom drag handles on the notepad area (top and bottom edges).
- **Always-on-top widget.** Locked-position option. System tray integration. Auto-launch on Windows startup.

---

## Install

Run the latest installer from `dist/` (or the GitHub Releases page when one exists):

```
dist/TasQ-Tab-Setup-1.39.0.exe
```

NSIS-built, per-user, no admin needed. Existing users: install over the top — your `tasks.json` and `config.json` are preserved (they live in `%APPDATA%/TasqTab/`).

---

## Develop

```bash
npm install
npm start
```

Build a fresh installer:

```bash
npm run build
```

Output lands in `dist/`. The build is unsigned by default (no codesigning certificate configured); add one to `package.json > build > win` if you want signed installers.

### Configure integrations

Open the widget, click the ⚙ gear, and paste:

- A ClickUp Personal API Token (Settings → Apps in app.clickup.com)
- A Google Cloud OAuth Desktop client ID + secret for Calendar (and a separate one for Gmail, or reuse the same)

OAuth uses loopback redirects on ports 8421 (Calendar) and 8422 (Gmail). No public URL needed.

---

## Architecture

Vanilla JavaScript. No framework. Strict CSP. Zero npm dependencies beyond Electron itself — a deliberate constraint to keep the widget small and self-contained.

Key files:

- `main.js` — Electron main process: IPC handlers for ClickUp, Calendar, Gmail, Win32 window embedding, file I/O
- `preload.js` — context bridge exposing IPC to the renderer
- `renderer.js` — all UI logic: task rendering, timers, calendar parsing, polling, sync
- `index.html` + `style.css` — the widget chrome

Build pipeline: `electron-builder` with NSIS target. See `package.json > build`.

---

## Development log

This repo includes the full Storm-Rune-Forge-Echo pipeline documentation for the four named sub-projects that shaped the realtime ClickUp sync arc:

- [`ics_import/`](./ics_import/) — Calendar `.ics` import. v1.17.
- [`clickup_realtime_sync/`](./clickup_realtime_sync/) — Delta-polling realtime task sync. v1.25-1.29.
- [`tz_picker_native/`](./tz_picker_native/) — Architectural revert of the timezone picker from custom HTML to native `<select>`. v1.37.
- [`subtask_delete_sync/`](./subtask_delete_sync/) — Orphan subtask cleanup. v1.39.

Each folder contains a brainstorm, a prompt, a build log, and a summary. Read them in order if you want to follow the design reasoning.

Full release history is in [`subtask_delete_sync/github_release.md`](./subtask_delete_sync/github_release.md).

---

## License

MIT — see [LICENSE](./LICENSE). Use it, modify it, ship it, just keep the copyright notice.

---

## Stack

- Electron 33.x
- Vanilla JavaScript (no framework)
- Strict CSP
- ClickUp REST API v2 + `frontdoor-prod-ap-southeast-2-2.clickup.com/scheduling/v1` for realtime time-entry tracking
- Google Calendar API + Gmail API (read-only) via Desktop OAuth
- Native HTML `<select>` with `option.hidden` filter for the timezone picker
- NSIS one-click installer via `electron-builder`
- Win32 `embed-helper.exe` for docking native child windows inside the embed panel
