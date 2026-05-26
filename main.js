const { app, BrowserWindow, Tray, Menu, ipcMain, screen, nativeImage, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { execFile } = require('child_process');

// Required for native window embedding to render correctly. Chromium's GPU
// compositor paints over native child windows; software compositing respects
// the z-order of OS-level child HWNDs (Hubstaff, Notepad, etc.). This must be
// called before app.whenReady().
app.disableHardwareAcceleration();

// Single-instance lock: if the user accidentally double-launches (e.g. from
// the installer's Finish button + Start Menu shortcut), the second instance
// quits immediately and focuses the first instead of two windows fighting.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  process.exit(0);
}
app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  }
});

const isDev = !app.isPackaged;

// Data paths. In dev we use the project directory so editing tasks.json on
// disk is part of the workflow. When installed we use the user's per-user
// AppData so the installer never has to write inside Program Files.
let TASKS_PATH = null;
let CONFIG_PATH = null;
let IMPORTED_EVENTS_PATH = null;
const LOGO_PATH = path.join(__dirname, 'assets', 'logo.png');
const ICON_PATH = path.join(__dirname, 'assets', 'tray-icon.png');

function ensureDataPaths() {
  if (isDev) {
    TASKS_PATH = path.join(__dirname, 'tasks.json');
    CONFIG_PATH = path.join(__dirname, 'config.json');
    IMPORTED_EVENTS_PATH = path.join(__dirname, 'imported_events.json');
    return;
  }
  const userData = app.getPath('userData');
  try { fs.mkdirSync(userData, { recursive: true }); } catch {}
  TASKS_PATH = path.join(userData, 'tasks.json');
  CONFIG_PATH = path.join(userData, 'config.json');
  IMPORTED_EVENTS_PATH = path.join(userData, 'imported_events.json');
  if (!fs.existsSync(TASKS_PATH)) {
    try {
      fs.writeFileSync(TASKS_PATH, JSON.stringify({ tasks: [] }, null, 2), 'utf-8');
    } catch (e) {
      console.error('failed to seed tasks.json:', e);
    }
  }
  if (!fs.existsSync(IMPORTED_EVENTS_PATH)) {
    try {
      fs.writeFileSync(IMPORTED_EVENTS_PATH, JSON.stringify({ events: [] }, null, 2), 'utf-8');
    } catch (e) {
      console.error('failed to seed imported_events.json:', e);
    }
  }
}

const WINDOW_WIDTH = 380;
const WINDOW_HEIGHT = 600;

let mainWindow = null;
let tray = null;
let fileWatcher = null;
let writeDebounce = null;
let suppressNextWatch = false;

function readJSONSafe(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf-8');
    return JSON.parse(raw);
  } catch (err) {
    console.error(`Failed to read ${file}:`, err);
    return fallback;
  }
}

function writeJSONSafe(file, data) {
  try {
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8');
    return true;
  } catch (err) {
    console.error(`Failed to write ${file}:`, err);
    return false;
  }
}

function loadConfig() {
  const display = screen.getPrimaryDisplay();
  const { width, height } = display.workAreaSize;
  const defaults = {
    x: width - WINDOW_WIDTH - 20,
    y: height - WINDOW_HEIGHT - 20,
    width: WINDOW_WIDTH,
    height: WINDOW_HEIGHT,
    alwaysOnTop: true,
    clocks: ['Asia/Manila', 'America/New_York', 'Asia/Singapore', 'Asia/Tokyo']
  };
  return { ...defaults, ...readJSONSafe(CONFIG_PATH, {}) };
}

function saveConfig(cfg) {
  writeJSONSafe(CONFIG_PATH, cfg);
}

let currentConfig = null;

function createWindow() {
  currentConfig = loadConfig();

  mainWindow = new BrowserWindow({
    width: currentConfig.width || WINDOW_WIDTH,
    height: currentConfig.height || WINDOW_HEIGHT,
    minWidth: 320,
    minHeight: 320,
    x: currentConfig.x,
    y: currentConfig.y,
    title: 'TasQ Tab',
    icon: fs.existsSync(LOGO_PATH) ? LOGO_PATH : (fs.existsSync(ICON_PATH) ? ICON_PATH : undefined),
    frame: false,
    // NOTE: transparent must stay false. Win32 SetParent for embedding child
    // windows (Hubstaff, Notepad, etc.) doesn't work correctly under a layered
    // (transparent) parent — the child renders beneath the layered surface
    // (grey haze) and can't receive mouse input.
    transparent: false,
    resizable: true,
    skipTaskbar: false,
    alwaysOnTop: currentConfig.alwaysOnTop,
    backgroundColor: '#14142a',
    hasShadow: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.loadFile('index.html');

  // Apply lock state from config (if previously locked).
  if (currentConfig.locked) {
    try {
      mainWindow.setMovable(false);
      mainWindow.setResizable(false);
    } catch (e) { console.error('apply lock failed:', e); }
  }

  let resizeDebounce = null;

  mainWindow.on('move', () => {
    if (!mainWindow) return;
    const [x, y] = mainWindow.getPosition();
    currentConfig.x = x;
    currentConfig.y = y;
    if (writeDebounce) clearTimeout(writeDebounce);
    writeDebounce = setTimeout(() => saveConfig(currentConfig), 500);
  });

  // Resize sensitivity throttle: apply only 50% of the OS-proposed delta on
  // each resize tick. Effect: dragging the edge 20px resizes the window 10px.
  // Compensates position too when resizing from top/left edges so the opposite
  // edge stays anchored. Min/max bounds are still enforced by the BrowserWindow's
  // minWidth / minHeight.
  const RESIZE_FACTOR = 0.5;
  mainWindow.on('will-resize', (event, newBounds) => {
    if (!mainWindow) return;
    const [curW, curH] = mainWindow.getSize();
    const [curX, curY] = mainWindow.getPosition();

    const dw = newBounds.width - curW;
    const dh = newBounds.height - curH;

    // If no actual size change, let it through.
    if (dw === 0 && dh === 0) return;

    const newW = Math.max(320, Math.round(curW + dw * RESIZE_FACTOR));
    const newH = Math.max(320, Math.round(curH + dh * RESIZE_FACTOR));

    // Detect which edges are being dragged: if x moved, left edge is dragging;
    // if y moved, top edge is dragging. Compensate so the opposite edge stays put.
    let newX = curX;
    let newY = curY;
    const xMoved = newBounds.x !== curX;
    const yMoved = newBounds.y !== curY;
    if (xMoved) newX = curX + (curW - newW);
    if (yMoved) newY = curY + (curH - newH);

    event.preventDefault();
    mainWindow.setBounds({ x: newX, y: newY, width: newW, height: newH });
  });

  mainWindow.on('resize', () => {
    if (!mainWindow) return;
    const [w, h] = mainWindow.getSize();
    currentConfig.width = w;
    currentConfig.height = h;
    if (resizeDebounce) clearTimeout(resizeDebounce);
    resizeDebounce = setTimeout(() => saveConfig(currentConfig), 500);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function startFileWatcher() {
  if (fileWatcher) return;
  if (!fs.existsSync(TASKS_PATH)) return;

  let debounceTimer = null;
  fileWatcher = fs.watch(TASKS_PATH, (eventType) => {
    if (eventType !== 'change') return;
    if (suppressNextWatch) {
      suppressNextWatch = false;
      return;
    }
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('tasks-file-changed');
      }
    }, 150);
  });
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    {
      label: mainWindow && mainWindow.isVisible() ? 'Hide Widget' : 'Show Widget',
      click: () => {
        if (!mainWindow) return;
        if (mainWindow.isVisible()) mainWindow.hide();
        else mainWindow.show();
        if (tray) tray.setContextMenu(buildTrayMenu());
      }
    },
    {
      label: 'Always on Top',
      type: 'checkbox',
      checked: currentConfig ? currentConfig.alwaysOnTop : true,
      click: (item) => {
        if (!mainWindow || !currentConfig) return;
        currentConfig.alwaysOnTop = item.checked;
        mainWindow.setAlwaysOnTop(item.checked);
        saveConfig(currentConfig);
      }
    },
    {
      label: 'Reload Tasks',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('tasks-file-changed');
        }
      }
    },
    {
      label: 'Open DevTools (debug)',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.openDevTools({ mode: 'detach' });
        }
      }
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        app.isQuitting = true;
        app.quit();
      }
    }
  ]);
}

function createTray() {
  let icon;
  // Prefer the new logo for the tray; fall back to the legacy gold-T tray icon
  if (fs.existsSync(LOGO_PATH)) {
    icon = nativeImage.createFromPath(LOGO_PATH);
    if (!icon.isEmpty()) {
      // Tray icons render at 16/32px on Windows — downscale a copy.
      const small = icon.resize({ width: 32, height: 32, quality: 'best' });
      if (!small.isEmpty()) icon = small;
    }
  }
  if (!icon || icon.isEmpty()) {
    if (fs.existsSync(ICON_PATH)) {
      icon = nativeImage.createFromPath(ICON_PATH);
    }
  }
  if (!icon || icon.isEmpty()) {
    icon = nativeImage.createFromDataURL(
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAAXNSR0IArs4c6QAAAGtJREFUOE9jZKAQMFKonwGfASwMDAz/CRnAyMjIQNAAUgCpAaTYQNAFhAxAtoCgAfgUEzQAlxsIGoBLM1EGYNNI0hSCBhBjMS4DcLqB0CwidOIzgKAGfPaTZAA5FpDsfaJsIDsa8XmDpLwAAGvmFhtmYUipAAAAAElFTkSuQmCC'
    );
  }

  tray = new Tray(icon);
  tray.setToolTip('TasQ Tab');
  tray.setContextMenu(buildTrayMenu());

  tray.on('click', () => {
    if (!mainWindow) return;
    if (mainWindow.isVisible()) mainWindow.hide();
    else mainWindow.show();
    tray.setContextMenu(buildTrayMenu());
  });
}

ipcMain.handle('tasks:read', async () => {
  return readJSONSafe(TASKS_PATH, { tasks: [] });
});

ipcMain.handle('tasks:write', async (_event, data) => {
  suppressNextWatch = true;
  const ok = writeJSONSafe(TASKS_PATH, data);
  setTimeout(() => { suppressNextWatch = false; }, 500);
  return ok;
});

ipcMain.handle('importedEvents:read', async () => {
  return readJSONSafe(IMPORTED_EVENTS_PATH, { events: [] });
});

ipcMain.handle('importedEvents:write', async (_event, data) => {
  return writeJSONSafe(IMPORTED_EVENTS_PATH, data);
});

ipcMain.handle('window:hide', () => {
  if (mainWindow) mainWindow.hide();
});

ipcMain.handle('window:minimize', () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.handle('window:setLocked', async (_e, locked) => {
  if (!mainWindow) return { ok: false };
  try {
    mainWindow.setMovable(!locked);
    mainWindow.setResizable(!locked);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('config:read', async () => {
  return currentConfig || loadConfig();
});

ipcMain.handle('config:write', async (_event, patch) => {
  if (!currentConfig) currentConfig = loadConfig();
  Object.assign(currentConfig, patch || {});
  saveConfig(currentConfig);
  return currentConfig;
});

ipcMain.handle('shell:open', async (_event, url) => {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
  await shell.openExternal(url);
  return true;
});

// ---- Win32 window-embedding (via assets/embed-helper.exe) ----
// In a packaged build, the helper sits inside app.asar — but you can't
// execute a binary that lives inside an asar archive. The build config
// asar-unpacks it to app.asar.unpacked, so fix up the path here.
const HELPER_PATH = path.join(__dirname, 'assets', 'embed-helper.exe')
  .replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);
let currentEmbed = null; // { childHwnd, origStyle, origParent, title }

function runHelper(args) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(HELPER_PATH)) {
      reject(new Error('embed-helper.exe not found at ' + HELPER_PATH));
      return;
    }
    execFile(HELPER_PATH, args, { windowsHide: true, timeout: 8000 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error((stderr || err.message || String(err)).trim()));
        return;
      }
      resolve(String(stdout || '').trim());
    });
  });
}

function ourWindowHwndStr() {
  if (!mainWindow) return null;
  try {
    const buf = mainWindow.getNativeWindowHandle();
    // Windows HWND is pointer-sized. On x64 read as BigInt; on ia32 as uint32.
    if (buf.length >= 8) return buf.readBigUInt64LE(0).toString();
    return buf.readUInt32LE(0).toString();
  } catch (e) {
    console.error('hwnd read failed:', e);
    return null;
  }
}

ipcMain.handle('embed:find', async (_e, titleSubstring) => {
  if (typeof titleSubstring !== 'string' || !titleSubstring.trim()) {
    return { ok: false, error: 'empty search' };
  }
  try {
    const out = await runHelper(['find', titleSubstring.trim()]);
    if (out === 'NONE' || !out) return { ok: false, error: 'no matching window' };
    const [hwnd, ...rest] = out.split('\t');
    return { ok: true, hwnd, title: rest.join('\t') };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('embed:attach', async (_e, payload) => {
  const { childHwnd, x, y, w, h, title } = payload || {};
  if (!childHwnd) return { ok: false, error: 'no child hwnd' };
  const parent = ourWindowHwndStr();
  if (!parent) return { ok: false, error: 'cannot resolve our hwnd' };
  if (currentEmbed) return { ok: false, error: 'already embedding — detach first' };
  try {
    const out = await runHelper(['attach', String(childHwnd), parent,
      String(Math.round(x)), String(Math.round(y)),
      String(Math.round(w)), String(Math.round(h))]);
    const [origStyle, origParent] = out.split('\t');
    currentEmbed = { childHwnd: String(childHwnd), origStyle, origParent, title: title || '' };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('embed:move', async (_e, payload) => {
  if (!currentEmbed) return { ok: false, error: 'not embedded' };
  const { x, y, w, h } = payload || {};
  try {
    await runHelper(['move', currentEmbed.childHwnd,
      String(Math.round(x)), String(Math.round(y)),
      String(Math.round(w)), String(Math.round(h))]);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('embed:focus', async () => {
  if (!currentEmbed) return { ok: false, error: 'not embedded' };
  try {
    await runHelper(['focus', currentEmbed.childHwnd]);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('embed:detach', async () => {
  if (!currentEmbed) return { ok: true };
  try {
    await runHelper(['detach', currentEmbed.childHwnd, currentEmbed.origStyle, currentEmbed.origParent]);
    currentEmbed = null;
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('embed:status', async () => {
  return currentEmbed ? { active: true, title: currentEmbed.title } : { active: false };
});

// ---- ClickUp REST API client ----
const CLICKUP_BASE = 'https://api.clickup.com/api/v2';

async function clickupFetch(token, urlPath, options = {}) {
  if (!token) throw new Error('No ClickUp token configured');
  const res = await fetch(CLICKUP_BASE + urlPath, {
    ...options,
    headers: {
      'Authorization': token,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) {
    const msg = (body && body.err) || (body && body.ECODE) || `HTTP ${res.status}`;
    const err = new Error(`ClickUp ${res.status}: ${msg}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  // ClickUp sometimes returns 200 with an `err` field in the body. Treat as failure.
  if (body && typeof body === 'object' && body.err) {
    const err = new Error(`ClickUp: ${body.err}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

ipcMain.handle('clickup:teams', async (_e, { token }) => {
  try {
    const data = await clickupFetch(token, '/team');
    const teams = (data && data.teams) ? data.teams.map(t => ({ id: t.id, name: t.name })) : [];
    return { ok: true, teams };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('clickup:start', async (_e, { token, teamId, taskId }) => {
  const request = {
    method: 'POST',
    url: `${CLICKUP_BASE}/team/${teamId}/time_entries/start`,
    headers: { Authorization: '<redacted PAT>', 'Content-Type': 'application/json' },
    body: { tid: taskId, description: 'TasQ Tab' }
  };
  try {
    const data = await clickupFetch(token, `/team/${teamId}/time_entries/start`, {
      method: 'POST',
      body: JSON.stringify({ tid: taskId, description: 'TasQ Tab' })
    });
    return { ok: true, data, request };
  } catch (e) {
    return { ok: false, error: e.message, status: e.status, request };
  }
});

ipcMain.handle('clickup:stop', async (_e, { token, teamId }) => {
  const request = {
    method: 'POST',
    url: `${CLICKUP_BASE}/team/${teamId}/time_entries/stop`,
    headers: { Authorization: '<redacted PAT>', 'Content-Type': 'application/json' },
    body: null
  };
  try {
    const data = await clickupFetch(token, `/team/${teamId}/time_entries/stop`, { method: 'POST' });
    return { ok: true, data, request };
  } catch (e) {
    // ClickUp returns 400/404 if no timer is running. Not a real error for us.
    if (e.status === 400 || e.status === 404) return { ok: true, note: 'no running timer', request, status: e.status };
    return { ok: false, error: e.message, status: e.status, request };
  }
});

ipcMain.handle('clickup:current', async (_e, { token, teamId }) => {
  try {
    const data = await clickupFetch(token, `/team/${teamId}/time_entries/current`);
    // Returns { data: { id, task: {id,name}, start, ... } } when running, else { data: null/{} }
    return { ok: true, data: (data && data.data) ? data.data : null };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// ClickUp's INTERNAL scheduling/v1 service — the same endpoint ClickUp's web
// app uses for live time tracking. Body shapes confirmed from real browser
// network capture:
//   start: { billable, tid, start_time, fromTimesheet }
//   stop:  {}
// Entries created via this endpoint get `source: "clickup_automatic"` and
// flow through ClickUp's websocket pipeline → realtime UI updates.
//
// PAT auth (Authorization: pk_xxx) IS accepted here — confirmed from a live
// 200 OK on POST /scheduling/v1/team/{teamId}/time_entries/start with PAT
// (response includes `source: clickup_automatic`). The earlier comment about
// PAT rejection (JWT_008) referred to the wrong region's frontdoor.
// Region note: frontdoor URLs are region-specific. The working region is
// ap-southeast-2-2 (Sydney). If ClickUp routes a workspace to a different
// region, this URL will need to change — fallback chain below tries v2.
const CLICKUP_SCHED_BASE = 'https://frontdoor-prod-ap-southeast-2-2.clickup.com/scheduling/v1';

ipcMain.handle('clickup:schedulingStart', async (_e, { token, teamId, taskId }) => {
  const url = `${CLICKUP_SCHED_BASE}/team/${teamId}/time_entries/start`;
  const body = {
    billable: false,
    tid: String(taskId),
    start_time: Date.now(),
    fromTimesheet: false
  };
  const headers = {
    'Authorization': token,
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/plain, */*',
    'Origin': 'https://app.clickup.com',
    'Referer': 'https://app.clickup.com/'
  };
  const request = { method: 'POST', url, headers: { ...headers, Authorization: '<redacted PAT>' }, body };
  try {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await res.text();
    let parsed;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    const errMsg = parsed && (parsed.err || parsed.error || parsed.ECODE);
    if (!res.ok || errMsg) {
      return { ok: false, status: res.status, error: errMsg || `HTTP ${res.status}`, body: parsed, request };
    }
    return { ok: true, status: res.status, data: parsed, request };
  } catch (e) {
    return { ok: false, error: e.message, request };
  }
});

ipcMain.handle('clickup:schedulingStop', async (_e, { token, teamId }) => {
  const url = `${CLICKUP_SCHED_BASE}/team/${teamId}/time_entries/stop`;
  const headers = {
    'Authorization': token,
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/plain, */*',
    'Origin': 'https://app.clickup.com',
    'Referer': 'https://app.clickup.com/'
  };
  const request = { method: 'POST', url, headers: { ...headers, Authorization: '<redacted PAT>' }, body: {} };
  try {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({}) });
    const text = await res.text();
    let parsed;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    const errMsg = parsed && (parsed.err || parsed.error || parsed.ECODE);
    if (!res.ok || errMsg) {
      return { ok: false, status: res.status, error: errMsg || `HTTP ${res.status}`, body: parsed, request };
    }
    return { ok: true, status: res.status, data: parsed, request };
  } catch (e) {
    return { ok: false, error: e.message, request };
  }
});

ipcMain.handle('clickup:diagnoseRealtime', async (_e, { token, teamId, taskId }) => {
  const out = { tests: [] };
  // 1. scheduling/v1 start with the now-known correct body
  const url = `${CLICKUP_SCHED_BASE}/team/${teamId}/time_entries/start`;
  const body = { billable: false, tid: String(taskId), start_time: Date.now(), fromTimesheet: false };
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': token,
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/plain, */*',
        'Origin': 'https://app.clickup.com',
        'Referer': 'https://app.clickup.com/'
      },
      body: JSON.stringify(body)
    });
    const text = await res.text();
    let parsed; try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    out.tests.push({ name: 'scheduling/v1 start (PAT)', ok: res.ok, status: res.status, body: parsed });
  } catch (e) {
    out.tests.push({ name: 'scheduling/v1 start (PAT)', ok: false, error: e.message });
  }
  // 2. scheduling/v1 stop
  try {
    const stopUrl = `${CLICKUP_SCHED_BASE}/team/${teamId}/time_entries/stop`;
    const res = await fetch(stopUrl, {
      method: 'POST',
      headers: {
        'Authorization': token,
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/plain, */*',
        'Origin': 'https://app.clickup.com',
        'Referer': 'https://app.clickup.com/'
      },
      body: JSON.stringify({})
    });
    const text = await res.text();
    let parsed; try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    out.tests.push({ name: 'scheduling/v1 stop (PAT)', ok: res.ok, status: res.status, body: parsed });
  } catch (e) {
    out.tests.push({ name: 'scheduling/v1 stop (PAT)', ok: false, error: e.message });
  }
  // 3. v2 /current
  try {
    const cur = await clickupFetch(token, `/team/${teamId}/time_entries/current`);
    out.tests.push({ name: 'v2 /current (post-test)', ok: true, body: cur });
  } catch (e) {
    out.tests.push({ name: 'v2 /current (post-test)', ok: false, error: e.message });
  }
  return out;
});

// Create a completed time entry directly. More reliable than /start + /stop —
// ClickUp's start endpoint sometimes accepts requests without actually saving
// the entry. POST /time_entries with explicit start + duration is what the
// "add time manually" feature uses internally and always persists.
ipcMain.handle('clickup:createEntry', async (_e, { token, teamId, taskId, startMs, durationMs, description }) => {
  try {
    const body = {
      tid: String(taskId),
      start: Math.round(startMs),
      duration: Math.round(durationMs),
      billable: false,
      description: description || 'TasQ Tab'
    };
    const data = await clickupFetch(token, `/team/${teamId}/time_entries`, {
      method: 'POST',
      body: JSON.stringify(body)
    });
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: e.message, status: e.status };
  }
});

// Update a ClickUp task's status. ClickUp matches the status string against
// the workspace's defined statuses (case-insensitive). If your workspace
// uses non-default status names (e.g. "Done" instead of "Complete"), the
// API returns 400 and we surface the message.
ipcMain.handle('clickup:updateStatus', async (_e, { token, taskId, status }) => {
  try {
    const data = await clickupFetch(token, `/task/${taskId}`, {
      method: 'PUT',
      body: JSON.stringify({ status })
    });
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: e.message, status: e.status };
  }
});

// Fetch recent time entries so the user can verify what's actually been
// saved on ClickUp's server without leaving the widget.
ipcMain.handle('clickup:recentEntries', async (_e, { token, teamId, days }) => {
  try {
    const lookback = (days || 1) * 24 * 60 * 60 * 1000;
    const path = `/team/${teamId}/time_entries?start_date=${Date.now() - lookback}&end_date=${Date.now()}`;
    const data = await clickupFetch(token, path);
    return { ok: true, entries: (data && data.data) || [] };
  } catch (e) {
    return { ok: false, error: e.message, status: e.status };
  }
});

// Fetch the authenticated user (so we can filter tasks by assignee).
ipcMain.handle('clickup:user', async (_e, { token }) => {
  try {
    const data = await clickupFetch(token, '/user');
    const u = data && data.user;
    if (!u) return { ok: false, error: 'No user in response' };
    return { ok: true, user: { id: u.id, username: u.username, email: u.email } };
  } catch (e) {
    return { ok: false, error: e.message, status: e.status };
  }
});

// Fetch tasks across the workspace, filtered (e.g. by assignee).
// Default filters: not closed, include subtasks, paged through up to 5 pages
// to handle workspaces with many open tasks without hammering the API.
ipcMain.handle('clickup:filteredTasks', async (_e, { token, teamId, assigneeId, includeClosed, maxPages, dateUpdatedGt }) => {
  try {
    const pages = Math.max(1, Math.min(20, maxPages || 5));
    const all = [];
    for (let p = 0; p < pages; p++) {
      const params = new URLSearchParams({
        page: String(p),
        subtasks: 'true',
        include_closed: includeClosed ? 'true' : 'false',
        order_by: 'updated',
        reverse: 'true'
      });
      if (assigneeId) params.append('assignees[]', String(assigneeId));
      if (dateUpdatedGt) params.append('date_updated_gt', String(dateUpdatedGt));
      const data = await clickupFetch(token, `/team/${teamId}/task?` + params.toString());
      const items = (data && Array.isArray(data.tasks)) ? data.tasks : [];
      all.push(...items);
      // ClickUp returns up to 100 tasks per page. If we got less, we're done.
      if (items.length < 100) break;
    }
    return { ok: true, tasks: all };
  } catch (e) {
    return { ok: false, error: e.message, status: e.status };
  }
});

ipcMain.handle('clickup:task', async (_e, { token, taskId }) => {
  try {
    const data = await clickupFetch(token, `/task/${taskId}?include_subtasks=true`);
    return {
      ok: true,
      task: {
        id: data.id,
        name: data.name,
        url: data.url,
        team_id: data.team_id,
        status: data.status && data.status.status,
        priority: data.priority && data.priority.priority,
        due_date: data.due_date,
        start_date: data.start_date,
        time_estimate: data.time_estimate,
        time_spent: data.time_spent,
        subtasks: Array.isArray(data.subtasks) ? data.subtasks.map(s => ({
          id: s.id, name: s.name, status: s.status && s.status.status,
          time_estimate: s.time_estimate, time_spent: s.time_spent, due_date: s.due_date
        })) : []
      }
    };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ---- Google Calendar OAuth + API ----
// Uses a loopback redirect (http://127.0.0.1:<port>/cb) so we don't need any
// server side. User configures a Google Cloud OAuth Desktop client and pastes
// the client_id + client_secret. Refresh tokens are stored in config.json.
const GCAL_REDIRECT_PORT = 8421;
const GCAL_SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';

ipcMain.handle('gcal:startAuth', async (_e, { clientId, clientSecret }) => {
  if (!clientId || !clientSecret) {
    return { ok: false, error: 'Provide both client ID and client secret' };
  }
  return new Promise((resolve) => {
    const redirectUri = `http://127.0.0.1:${GCAL_REDIRECT_PORT}/cb`;
    const state = crypto.randomBytes(16).toString('hex');
    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?` + new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: GCAL_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      state
    }).toString();

    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; try { server.close(); } catch {} resolve(value); } };

    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url, `http://127.0.0.1:${GCAL_REDIRECT_PORT}`);
      if (u.pathname !== '/cb') { res.writeHead(404); res.end(); return; }
      const code = u.searchParams.get('code');
      const gotState = u.searchParams.get('state');
      const err = u.searchParams.get('error');
      if (err) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end(`<html><body style="font-family:sans-serif;padding:40px;text-align:center;"><h2>Authorization failed</h2><p>${err}</p><p>You can close this tab.</p></body></html>`);
        finish({ ok: false, error: err });
        return;
      }
      if (!code || gotState !== state) {
        res.writeHead(400); res.end('Invalid OAuth callback');
        finish({ ok: false, error: 'Invalid OAuth callback' });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body style="font-family:sans-serif;padding:40px;text-align:center;"><h2>✓ Connected to TasQ Tab</h2><p>You can close this tab and return to the widget.</p></body></html>');
      try {
        const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code, client_id: clientId, client_secret: clientSecret,
            redirect_uri: redirectUri, grant_type: 'authorization_code'
          }).toString()
        });
        const body = await tokenRes.json();
        if (body.error) { finish({ ok: false, error: body.error_description || body.error }); return; }
        finish({ ok: true, tokens: body });
      } catch (e) {
        finish({ ok: false, error: e.message });
      }
    });

    server.on('error', (e) => finish({ ok: false, error: 'localhost server: ' + e.message }));
    server.listen(GCAL_REDIRECT_PORT, '127.0.0.1', () => {
      shell.openExternal(authUrl).catch(() => {});
    });
    setTimeout(() => finish({ ok: false, error: 'OAuth timed out (3 min)' }), 3 * 60 * 1000);
  });
});

ipcMain.handle('gcal:refresh', async (_e, { clientId, clientSecret, refreshToken }) => {
  try {
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId, client_secret: clientSecret,
        refresh_token: refreshToken, grant_type: 'refresh_token'
      }).toString()
    });
    const body = await res.json();
    if (body.error) return { ok: false, error: body.error_description || body.error };
    return { ok: true, tokens: body };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ---- Gmail (read-only) ----
// Same OAuth pattern as Calendar but with gmail.readonly scope, separate
// redirect port so both flows can run simultaneously if needed.
const GMAIL_REDIRECT_PORT = 8422;
const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

ipcMain.handle('gmail:startAuth', async (_e, { clientId, clientSecret }) => {
  if (!clientId || !clientSecret) {
    return { ok: false, error: 'Provide both client ID and client secret' };
  }
  return new Promise((resolve) => {
    const redirectUri = `http://127.0.0.1:${GMAIL_REDIRECT_PORT}/cb`;
    const state = crypto.randomBytes(16).toString('hex');
    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?` + new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: GMAIL_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      state
    }).toString();

    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; try { server.close(); } catch {} resolve(value); } };

    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url, `http://127.0.0.1:${GMAIL_REDIRECT_PORT}`);
      if (u.pathname !== '/cb') { res.writeHead(404); res.end(); return; }
      const code = u.searchParams.get('code');
      const gotState = u.searchParams.get('state');
      const err = u.searchParams.get('error');
      if (err) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end(`<html><body style="font-family:sans-serif;padding:40px;text-align:center;"><h2>Gmail authorization failed</h2><p>${err}</p></body></html>`);
        finish({ ok: false, error: err });
        return;
      }
      if (!code || gotState !== state) {
        res.writeHead(400); res.end('Invalid OAuth callback');
        finish({ ok: false, error: 'Invalid OAuth callback' });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body style="font-family:sans-serif;padding:40px;text-align:center;"><h2>✓ Gmail connected to TasQ Tab</h2><p>You can close this tab.</p></body></html>');
      try {
        const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code, client_id: clientId, client_secret: clientSecret,
            redirect_uri: redirectUri, grant_type: 'authorization_code'
          }).toString()
        });
        const body = await tokenRes.json();
        if (body.error) { finish({ ok: false, error: body.error_description || body.error }); return; }
        finish({ ok: true, tokens: body });
      } catch (e) {
        finish({ ok: false, error: e.message });
      }
    });

    server.on('error', (e) => finish({ ok: false, error: 'localhost server: ' + e.message }));
    server.listen(GMAIL_REDIRECT_PORT, '127.0.0.1', () => {
      shell.openExternal(authUrl).catch(() => {});
    });
    setTimeout(() => finish({ ok: false, error: 'OAuth timed out (3 min)' }), 3 * 60 * 1000);
  });
});

ipcMain.handle('gmail:refresh', async (_e, { clientId, clientSecret, refreshToken }) => {
  try {
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId, client_secret: clientSecret,
        refresh_token: refreshToken, grant_type: 'refresh_token'
      }).toString()
    });
    const body = await res.json();
    if (body.error) return { ok: false, error: body.error_description || body.error };
    return { ok: true, tokens: body };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('gmail:listMessages', async (_e, { accessToken, query, maxResults }) => {
  try {
    const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?` + new URLSearchParams({
      q: query || 'in:inbox is:unread',
      maxResults: String(maxResults || 3)
    }).toString();
    const listRes = await fetch(listUrl, { headers: { 'Authorization': `Bearer ${accessToken}` } });
    if (!listRes.ok) {
      const text = await listRes.text().catch(() => '');
      return { ok: false, status: listRes.status, error: text || listRes.statusText };
    }
    const listData = await listRes.json();
    const ids = (listData.messages || []).slice(0, maxResults || 3).map(m => m.id);

    // Fetch metadata for each message in parallel.
    const messages = await Promise.all(ids.map(async (id) => {
      const mUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`;
      const mRes = await fetch(mUrl, { headers: { 'Authorization': `Bearer ${accessToken}` } });
      if (!mRes.ok) return null;
      const m = await mRes.json();
      const headers = (m.payload && m.payload.headers) || [];
      const get = (name) => {
        const h = headers.find(h => (h.name || '').toLowerCase() === name.toLowerCase());
        return h ? h.value : '';
      };
      return {
        id: m.id,
        threadId: m.threadId,
        snippet: m.snippet || '',
        from: get('From'),
        subject: get('Subject'),
        date: get('Date'),
        unread: (m.labelIds || []).includes('UNREAD'),
        webUrl: `https://mail.google.com/mail/u/0/#inbox/${m.threadId}`
      };
    }));
    return { ok: true, messages: messages.filter(Boolean) };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('gcal:listEvents', async (_e, { accessToken, hours }) => {
  try {
    const now = new Date();
    const end = new Date(Date.now() + (hours || 24) * 3600 * 1000);
    const url = `https://www.googleapis.com/calendar/v3/calendars/primary/events?` + new URLSearchParams({
      timeMin: now.toISOString(),
      timeMax: end.toISOString(),
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '8'
    }).toString();
    const res = await fetch(url, { headers: { 'Authorization': `Bearer ${accessToken}` } });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, status: res.status, error: text || res.statusText };
    }
    const data = await res.json();
    return { ok: true, events: data.items || [] };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Generic URL fetcher for importing .md from any HTTP source.
ipcMain.handle('url:fetch', async (_e, url) => {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    return { ok: false, error: 'URL must start with http:// or https://' };
  }
  try {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status} ${res.statusText}` };
    const text = await res.text();
    return { ok: true, text, contentType: res.headers.get('content-type') || '' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

app.whenReady().then(() => {
  if (process.platform === 'win32') {
    app.setAppUserModelId('com.boughtnex.tasqtab');
  }
  ensureDataPaths();
  createWindow();
  createTray();
  startFileWatcher();
});

app.on('window-all-closed', (e) => {
  e.preventDefault();
});

app.on('before-quit', async (event) => {
  if (fileWatcher) {
    fileWatcher.close();
    fileWatcher = null;
  }
  // If we have an embedded child, detach it so the user doesn't lose Hubstaff
  if (currentEmbed) {
    event.preventDefault();
    try {
      await runHelper(['detach', currentEmbed.childHwnd, currentEmbed.origStyle, currentEmbed.origParent]);
    } catch (e) {
      console.error('detach on quit failed:', e);
    }
    currentEmbed = null;
    app.quit();
  }
});
