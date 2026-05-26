# Service post — outward-facing pitch

> Echo wrote this in honest voice. Hiru should review before publishing — the framing might want sharpening for the specific channel (LinkedIn, Upwork bio, discovery-call email, etc.).

---

## Short version (LinkedIn / Twitter)

I built a personal task widget for myself this month. It sits in the corner of my screen, syncs realtime with ClickUp (tasks I add in the web UI appear in the widget within 15 seconds), imports calendar invites, tracks time, and stays out of the way.

What started as "I want a smaller surface for my work" turned into a multi-week build covering realtime API sync, custom UI patterns, Electron desktop quirks, and a few hard lessons about when to fight the OS and when to revert to native widgets.

If you're a small team or solo operator who lives in ClickUp or another task tool and wants a glance-surface tailored to YOUR workflow — not a generic SaaS dashboard — this is the kind of thing I build.

---

## Medium version (proposal / discovery email)

**The problem I see a lot in solo-operator and small-team work:** your real "task list" lives in three places at once. ClickUp (or Asana, Notion, etc.). Your calendar. Your inbox. You spend more time switching between them than doing the actual work.

**What I built for myself:** a desktop widget called TasQ Tab. It's a single 380x600px tile, always-on-top, that surfaces:

- The handful of tasks I'm actually working on this week — pulled from ClickUp via their API, kept in sync within ~15 seconds of any change I make in the web UI
- The next four calendar events across multiple Google accounts (one OAuth-connected, others sideloaded as .ics invites)
- Last few unread emails
- Four world clocks (for working with clients across time zones)
- A scratch notepad
- A built-in time tracker that logs back to ClickUp's time-entries API

It's not a product I'm selling. It's a personal tool. But the **pattern** is reusable: take the 3-5 information surfaces a solo operator actually uses 50 times a day, put them in one always-visible tile, and remove every context switch in between.

**What I can build for clients in this shape:**

- A custom personal-productivity widget tailored to YOUR stack (ClickUp / Asana / Notion / Linear / your CRM / your booking system / etc.)
- Realtime two-way sync between your task tool and the widget — changes propagate within seconds in both directions
- Specific integrations: calendar (Google / Outlook / CalDAV), email summaries, custom dashboards, Slack / Teams notifications, time tracking
- Cross-timezone support if your team spans regions
- Custom shortcuts and keyboard flows for the specific actions you take 100 times a week

**How I work:**

A typical engagement is two weeks of build + a week of iteration based on actually using it. I price by project, not hourly. You get the source code and a Windows installer (Mac and Linux possible — Electron makes that mostly free). Maintenance is open — pay-by-the-fix or a retainer for ongoing changes.

**What you'd send me to start a conversation:**

- The three tools you switch between most often during a work day
- One thing that's annoying enough about that switching that you'd pay to remove it
- Your time-zone (because I live in PHT and prefer to know up front)

---

## Long version (portfolio page)

### TasQ Tab — Personal-Productivity Widget for Solo Operators

A custom Electron desktop widget, built over 22 minor version releases across several weeks. The brief was simple: I wanted a smaller surface for my own work that didn't require me to open ClickUp, Gmail, Google Calendar, and three timezone converters in separate browser tabs. The result is a 380x600px tile that sits always-on-top and surfaces everything I touch 50 times a day.

**Built features:**

- **ClickUp realtime sync.** Delta polling via the `date_updated_gt` query parameter (15-second cadence when widget is visible, 60s when minimized). Full reconciliation every 30 seconds to catch deletions. Detects new tasks created in the ClickUp web UI within ~15 seconds without manual refresh. Hard-deletes local copies when subtasks are deleted remotely. Restores tasks if they reappear (e.g., un-archived in ClickUp). Manual refresh button as override.
- **ClickUp time tracking integration.** Uses ClickUp's internal scheduling/v1 endpoint (the one their web app uses for live time-tracking) so entries appear realtime in ClickUp's UI, not as after-the-fact manual logs. Adaptive polling at 5s while tracking, 30s when idle.
- **Manual task creation.** Inline form for adding tasks without leaving the widget — title, client, due date, multiple subtasks via "+ Add subtask" controls.
- **Calendar integration.** Native Google Calendar OAuth + ICS file sideloading for invites from other accounts. Three-line event cards (time / title / location-or-source). Scroll arrow indicator. Per-event delete for imported events.
- **Multi-account email.** Read-only Gmail integration with OAuth, ~5 most recent inbox items.
- **World clocks.** Four configurable timezone slots with searchable picker. (Note: spent eleven iterations on a custom-HTML picker before reverting to the native `<select>` with an external filter. Lesson on respecting OS-rendered widgets earned.)
- **Custom resize controls.** 50% throttled window resize sensitivity. 75% throttled custom drag handles on the notepad area (top and bottom edges).
- **Always-on-top, locked-position option, system tray integration, auto-launch on Windows startup.**

**Stack:**

Vanilla JavaScript (no framework), Electron 33.x, NSIS installer, strict CSP. Zero npm dependencies beyond Electron itself (which I take as a point of pride — there's nothing to break when a transitive dependency rolls a breaking change).

**What I'd build for you:**

The widget pattern is portable. The integrations swap. If your stack is Asana + Outlook instead of ClickUp + Gmail, same shape, different connectors. If you want a Mac-native version, Electron compiles there cleanly. If you want a tighter widget with fewer surfaces, deletion is cheap.

The build process I follow uses a four-step internal pipeline (brainstorm → spec → build → archive) that produces honest documentation as a byproduct — you get a project folder with the brainstorm, the spec, the build log, and a summary for future-you. No fluff in the docs. No "we shipped four features successfully" when one of them got cut. Truth in the artifacts; truth in the invoice.

**Engagement model:**

Project-based pricing. Two-week sprint for the first working slice. One-week iteration after you've used it. Source code yours. Maintenance pay-by-the-fix or a small retainer.

---

*Echo's note for Hiru: the medium version is probably the right length for most channels. The short version reads well for LinkedIn. The long version is portfolio-page material. None of these are sales-y by design — that's the honest framing. Sharpen toward the specific channel and audience before publishing. Don't claim any project I haven't actually shipped.*
