// Smoke test for parseIcs() — extracts the parser from renderer.js and runs
// it against ics_import/sample.ics with placeholder timestamps replaced to be
// 2 hours in the future so events survive the 24h filter.
//
// Run: node ics_import/smoke_test.js

const fs = require('fs');
const path = require('path');

const rendererPath = path.join(__dirname, '..', 'renderer.js');
const samplePath = path.join(__dirname, 'sample.ics');

const rendererSrc = fs.readFileSync(rendererPath, 'utf-8');

// Extract the TZ_ABBR map, abbrToIANA, genId, unescapeIcsText, icsDateToISO, parseIcs.
// Eval them in this scope so we can call parseIcs directly.
const blockExtract = (startMarker, endMarker) => {
  const start = rendererSrc.indexOf(startMarker);
  if (start < 0) throw new Error(`marker not found: ${startMarker}`);
  const end = endMarker ? rendererSrc.indexOf(endMarker, start) : rendererSrc.length;
  return rendererSrc.slice(start, end);
};

// Pull in helpers + parser. The parseIcs body ends at `function renderCalendarPanel`.
const helpers = blockExtract('const TZ_ABBR = {', '// ---- ICS parser');
const parser  = blockExtract('// ---- ICS parser', 'function renderCalendarPanel');

// Provide a genId() stub since the real one lives elsewhere in renderer.js
const stubs = `
function genId() {
  return 'stub_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}
`;

eval(stubs + helpers + parser);

// Build placeholder timestamps
const now = new Date();
const future = new Date(now.getTime() + 2 * 60 * 60 * 1000); // +2h
const recurFuture = new Date(now.getTime() + 4 * 60 * 60 * 1000); // +4h
const allDayDate = new Date(now.getTime() + 20 * 60 * 60 * 1000); // tomorrow UTC (safely past midnight)

// Format a Date as Manila local wall-clock time (since the sample .ics uses
// TZID=Asia/Manila). If we wrote UTC into a TZID-Manila field, the parser
// would correctly interpret it as a different absolute time — usually one in
// the past.
const fmtManilaLocal = (d) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(d);
  const get = (t) => (parts.find(p => p.type === t) || {}).value || '00';
  return `${get('year')}${get('month')}${get('day')}T${get('hour')}${get('minute')}${get('second')}`;
};
const fmt = fmtManilaLocal;
const fmtDate = (d) => {
  // All-day events use UTC date (no timezone in spec when VALUE=DATE)
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}${m}${day}`;
};

let raw = fs.readFileSync(samplePath, 'utf-8');
raw = raw
  .replace('FUTURE_START_PLACEHOLDER', fmt(future))
  .replace('FUTURE_END_PLACEHOLDER', fmt(new Date(future.getTime() + 60 * 60 * 1000)))
  .replace('RECUR_START_PLACEHOLDER', fmt(recurFuture))
  .replace('RECUR_END_PLACEHOLDER', fmt(new Date(recurFuture.getTime() + 30 * 60 * 1000)))
  .replace(/ALLDAY_DATE_PLACEHOLDER/g, fmtDate(allDayDate));

console.log('--- raw .ics input ---');
console.log(raw);
console.log('--- end raw ---\n');

const result = parseIcs(raw);

console.log('--- parseIcs smoke test ---');
console.log('Now (UTC):', now.toISOString());
console.log('Events returned:', result.events.length);
console.log('Events:', JSON.stringify(result.events, null, 2));

// Expectations:
//   - past event (2020) dropped
//   - 3 events kept: future timed, all-day, recurring
//   - recurring event has recurring:true
//   - all-day event has start.date, not start.dateTime

const assertions = [];
assertions.push(['drops past event', !result.events.find(e => e.uid === 'smoketest-past-002@boughtnex.com')]);
assertions.push(['keeps future timed event', !!result.events.find(e => e.uid === 'smoketest-future-001@boughtnex.com' && e.start.dateTime)]);
assertions.push(['keeps all-day event with start.date', !!result.events.find(e => e.uid === 'smoketest-allday-003@boughtnex.com' && e.start.date && !e.start.dateTime)]);
assertions.push(['flags recurring event', !!result.events.find(e => e.uid === 'smoketest-recurring-004@boughtnex.com' && e.recurring === true)]);
assertions.push(['unescapes \\n and \\, in description', !!result.events.find(e => /Weekly sync, /i.test(e.description) && e.description.includes('\n'))]);
assertions.push(['all events tagged source:imported', result.events.every(e => e.source === 'imported')]);

let pass = 0, fail = 0;
for (const [name, ok] of assertions) {
  console.log(`  ${ok ? '✓' : '✗'} ${name}`);
  if (ok) pass++; else fail++;
}
console.log(`\nResult: ${pass}/${pass + fail} assertions passed`);
process.exit(fail === 0 ? 0 : 1);
