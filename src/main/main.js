'use strict';
/*
 * PSR - main process
 * Windows, tray, global hotkeys, capture sources, region selection, recording
 * file streaming + finalisation, floating control bar, drawing overlay,
 * screenshots, library + export (ffmpeg).
 */
const {
  app, BrowserWindow, ipcMain, desktopCapturer, screen, globalShortcut, Tray, Menu,
  nativeImage, shell, dialog, clipboard, session, Notification, powerSaveBlocker,
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const { Store } = require('./store');
const ff = require('./ffmpeg');
const { Library } = require('./library');
const hooks = require('./input-hooks');

const ROOT = path.join(__dirname, '..', '..');
const ASSETS = path.join(ROOT, 'assets');
const R = (f) => path.join(__dirname, '..', 'renderer', f);
const PRELOAD = path.join(__dirname, '..', 'preload', 'preload.js');

const argVal = (name) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : null;
};
const SELFTEST = process.argv.includes('--selftest');
const SELFTEST_OUT = argVal('selftest-out') || path.join(os.tmpdir(), 'freesr-selftest');
if (SELFTEST) {
  fs.mkdirSync(SELFTEST_OUT, { recursive: true });
  app.setPath('userData', path.join(SELFTEST_OUT, 'userdata'));
}

app.setAppUserModelId('com.freesr.app');
// Keep capture/compositing running at full speed while our window is hidden/occluded.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const OLD_NAME_TEMPLATE = 'FreeSR {date} {time}'; // default before the app was renamed to PSR

/** Default media folder. Keeps using the pre-rename "FreeSR" folder if that is where the files are. */
function mediaDir(base) {
  const dir = path.join(base, 'PSR');
  const old = path.join(base, 'FreeSR');
  return !fs.existsSync(dir) && fs.existsSync(old) ? old : dir;
}

function defaults() {
  return {
    outputDir: mediaDir(app.getPath('videos')),
    screenshotDir: mediaDir(app.getPath('pictures')),
    fileNameTemplate: 'PSR {date} {time}',
    theme: 'dark',
    capture: {
      mode: 'screen', sourceId: null, displayId: null, region: null,
      fps: 30, quality: 'high', format: 'mp4', resolution: 0, countdown: 3, autoStopMin: 0,
    },
    audio: {
      system: true, systemVolume: 100, mic: false, micDeviceId: 'default', micVolume: 100,
      noiseSuppression: true, echoCancellation: false,
    },
    webcam: {
      enabled: false, deviceId: '', position: 'bottom-right', shape: 'circle', size: 'medium', mirror: true, border: true,
    },
    effects: {
      cursorHighlight: false, clickRipples: true, keystrokes: false, smartZoom: false, zoomLevel: 1.8,
      background: 'none', watermark: '', watermarkPos: 'bottom-right',
    },
    behavior: {
      minimizeOnStart: true, hideUiFromCapture: true, restoreAfter: true, afterRecording: 'editor',
      closeToTray: true, notifications: true, copyScreenshot: true,
    },
    hotkeys: {
      toggleRecord: 'Alt+F9', togglePause: 'Alt+F10', toggleDraw: 'Alt+F11',
      screenshot: 'Alt+F12', regionScreenshot: 'Alt+Shift+F12',
    },
    gif: { fps: 15, width: 960 },
  };
}

let store = null;
let library = null;
let mainWin = null;
let tray = null;
let barWin = null;
let overlayWin = null;
let camWin = null;
let countdownWin = null;
let regionWin = null;
let frameWins = [];
let quitting = false;
let quitAfterSave = false;
let lastHotkeyFailures = [];
let shotBusy = false;
let exportJob = null;
let pendingDisplaySource = null;

const rec = {
  state: 'idle', info: null, elapsedBase: 0, since: 0, drawing: false, micMuted: false,
  psb: null, fxTimer: null, lastCursor: null, barAnchorBottom: true,
};

/* ------------------------------------------------------------------ helpers */
const pad = (n) => String(n).padStart(2, '0');
function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); return d; }
function getOutputDir() {
  try { return ensureDir(store.get().outputDir); } catch { return ensureDir(defaults().outputDir); }
}
function getScreenshotDir() {
  try { return ensureDir(store.get().screenshotDir); } catch { return ensureDir(defaults().screenshotDir); }
}
function sanitizeName(name) {
  return String(name || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 180);
}
function makeBaseName(template, fallbackPrefix = 'PSR') {
  const d = new Date();
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  const name = sanitizeName(String(template || '').replace(/\{date\}/g, date).replace(/\{time\}/g, time));
  return name || `${fallbackPrefix} ${date} ${time}`;
}
function uniquePath(dir, base, ext) {
  let p = path.join(dir, `${base}.${ext}`);
  let i = 2;
  while (fs.existsSync(p)) p = path.join(dir, `${base} (${i++}).${ext}`);
  return p;
}
function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
}
function findDisplay(id) {
  if (id === null || id === undefined) return null;
  return screen.getAllDisplays().find((d) => String(d.id) === String(id)) || null;
}
function displayInfo(d) {
  const primaryId = screen.getPrimaryDisplay().id;
  return {
    id: d.id, label: d.label || '', bounds: d.bounds, workArea: d.workArea, scaleFactor: d.scaleFactor,
    size: { width: Math.round(d.bounds.width * d.scaleFactor), height: Math.round(d.bounds.height * d.scaleFactor) },
    primary: d.id === primaryId,
  };
}
function absRegion(info) {
  const d = findDisplay(info.displayId) || screen.getPrimaryDisplay();
  const r = info.region;
  return {
    x: Math.round(d.bounds.x + r.x), y: Math.round(d.bounds.y + r.y),
    width: Math.round(r.width), height: Math.round(r.height),
  };
}
function pointInWin(p, win) {
  if (!win || win.isDestroyed() || !win.isVisible()) return false;
  const b = win.getBounds();
  return p.x >= b.x && p.y >= b.y && p.x < b.x + b.width && p.y < b.y + b.height;
}
function sendMain(channel, ...args) {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(channel, ...args);
}
function sendCmd(cmd) { sendMain('cmd', cmd); }
function baseWebPrefs() {
  return { preload: PRELOAD, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, spellcheck: false };
}
function notify(title, body, onClick) {
  try {
    if (!store.get().behavior.notifications || !Notification.isSupported()) return;
    const n = new Notification({ title, body, icon: path.join(ASSETS, 'icon.png'), silent: true });
    if (onClick) n.on('click', onClick);
    n.show();
  } catch { /* ignore */ }
}

/* -------------------------------------------------------------- main window */
function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 1280, height: 830, minWidth: 1020, minHeight: 680, show: false,
    title: 'PSR - Pro Screen Recorder', icon: path.join(ASSETS, 'icon.png'),
    backgroundColor: '#0b0c10',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0b0c10', symbolColor: '#c8cad6', height: 44 },
    webPreferences: baseWebPrefs(),
  });
  mainWin.loadFile(R('index.html'));
  mainWin.once('ready-to-show', () => { if (!process.argv.includes('--hidden')) mainWin.show(); });
  // let the page pause camera/mic previews while it can't be seen (tray / minimized)
  const visible = (v) => sendMain('win:visible', v);
  mainWin.on('hide', () => visible(false));
  mainWin.on('minimize', () => visible(false));
  mainWin.on('show', () => visible(true));
  mainWin.on('restore', () => visible(true));
  mainWin.on('close', (e) => {
    if (quitting) return;
    if (rec.state !== 'idle' || store.get().behavior.closeToTray) {
      e.preventDefault();
      mainWin.hide();
    }
  });
  mainWin.on('closed', () => { mainWin = null; if (!quitting) { quitting = true; app.quit(); } });
  mainWin.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i')) {
      mainWin.webContents.toggleDevTools();
      e.preventDefault();
    }
  });
  mainWin.webContents.on('will-navigate', (e) => e.preventDefault());
  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

function showMain() {
  if (!mainWin || mainWin.isDestroyed()) createMainWindow();
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
}

/* --------------------------------------------------------------------- tray */
function trayIcon(recording) {
  return nativeImage.createFromPath(path.join(ASSETS, recording ? 'tray-rec.png' : 'tray.png'));
}
function createTray() {
  tray = new Tray(trayIcon(false));
  tray.on('click', showMain);
  updateTray();
}
function updateTray() {
  if (!tray) return;
  const active = rec.state === 'recording' || rec.state === 'paused';
  const hk = store.get().hotkeys;
  tray.setImage(trayIcon(active));
  tray.setToolTip(active ? `PSR - ${rec.state === 'paused' ? 'paused' : 'recording'}` : rec.state === 'saving' ? 'PSR - saving...' : 'PSR - ready');
  tray.setContextMenu(Menu.buildFromTemplate([
    {
      label: active ? 'Stop recording' : 'Start recording', accelerator: hk.toggleRecord || undefined, registerAccelerator: false,
      enabled: rec.state === 'idle' || active, click: () => sendCmd({ type: active ? 'stop' : 'toggleRecord' }),
    },
    {
      label: rec.state === 'paused' ? 'Resume' : 'Pause', accelerator: hk.togglePause || undefined, registerAccelerator: false,
      enabled: active, click: () => sendCmd({ type: 'togglePause' }),
    },
    { type: 'separator' },
    { label: 'Screenshot (full screen)', click: () => takeScreenshot({ mode: 'screen' }) },
    { label: 'Screenshot (region)...', click: () => takeScreenshot({ mode: 'region' }) },
    { type: 'separator' },
    { label: 'Open PSR', click: showMain },
    { label: 'Open recordings folder', click: () => shell.openPath(getOutputDir()) },
    { type: 'separator' },
    { label: 'Quit PSR', click: () => app.quit() },
  ]));
}

/* ------------------------------------------------------------------ hotkeys */
function registerHotkeys() {
  globalShortcut.unregisterAll();
  const hk = store.get().hotkeys;
  const actions = {
    toggleRecord: () => sendCmd({ type: 'toggleRecord' }),
    togglePause: () => sendCmd({ type: 'togglePause' }),
    toggleDraw: () => toggleDraw(),
    screenshot: () => takeScreenshot({ mode: 'screen' }),
    regionScreenshot: () => takeScreenshot({ mode: 'region' }),
  };
  const failed = [];
  for (const [k, fn] of Object.entries(actions)) {
    const acc = hk[k];
    if (!acc) continue;
    try { if (!globalShortcut.register(acc, fn)) failed.push(k); } catch { failed.push(k); }
  }
  lastHotkeyFailures = failed;
  return failed;
}
function normAccel(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, '').replace(/commandorcontrol|cmdorctrl|control/g, 'ctrl').replace(/super|meta|command/g, 'win');
}

/* ------------------------------------------------------------ capture sources */
function ownSourceIds() {
  const ids = new Set();
  for (const w of BrowserWindow.getAllWindows()) {
    try { ids.add(w.getMediaSourceId()); } catch { /* ignore */ }
  }
  return ids;
}

ipcMain.handle('sources:get', async (_e, opts = {}) => {
  const types = opts.types || ['screen', 'window'];
  const tw = opts.thumbWidth ?? 480;
  const sources = await desktopCapturer.getSources({
    types, thumbnailSize: { width: tw, height: Math.round((tw * 9) / 16) }, fetchWindowIcons: true,
  });
  const own = ownSourceIds();
  const displays = screen.getAllDisplays();
  let screenIdx = 0;
  return sources.filter((s) => !own.has(s.id)).map((s) => {
    const isScreen = s.id.startsWith('screen:');
    let display = null;
    if (isScreen) {
      display = displays.find((d) => String(d.id) === String(s.display_id)) || displays[screenIdx] || null;
      screenIdx++;
    }
    return {
      id: s.id,
      name: s.name,
      type: isScreen ? 'screen' : 'window',
      thumbnail: s.thumbnail && !s.thumbnail.isEmpty() ? 'data:image/jpeg;base64,' + s.thumbnail.toJPEG(78).toString('base64') : null,
      appIcon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null,
      display: display ? displayInfo(display) : null,
    };
  });
});

ipcMain.handle('displays:get', () => screen.getAllDisplays().map(displayInfo));

ipcMain.handle('capture:set-pending', (_e, p) => { pendingDisplaySource = p; return true; });

function setupDisplayMediaHandler() {
  // Fallback path for navigator.mediaDevices.getDisplayMedia()
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
      const want = pendingDisplaySource || {};
      const src = sources.find((s) => s.id === want.id) || sources.find((s) => s.id.startsWith('screen:'));
      const res = { video: src };
      if (want.audio && request.audioRequested) res.audio = 'loopback';
      callback(res);
    } catch (e) {
      console.error('[displayMedia]', e);
      callback({});
    }
  });
}

/* ----------------------------------------------------------- region selector */
let regionFinish = null;
function selectRegion({ displayId = null, mode = 'record', imageDataUrl = null, hideMain = true, keepMainHidden = false } = {}) {
  return new Promise((resolve) => {
    if (regionFinish) regionFinish(null);
    const display = findDisplay(displayId) || screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const b = display.bounds;
    const mainWasVisible = !!(mainWin && mainWin.isVisible() && !mainWin.isMinimized());
    if (hideMain && mainWasVisible) mainWin.hide();

    const win = new BrowserWindow({
      x: b.x, y: b.y, width: b.width, height: b.height,
      frame: false, transparent: true, resizable: false, movable: false, minimizable: false, maximizable: false,
      fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false,
      enableLargerThanScreen: true, title: 'PSR Region', webPreferences: baseWebPrefs(),
    });
    regionWin = win;
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setBounds(b);
    let done = false;
    regionFinish = (rect) => {
      if (done) return;
      done = true;
      regionFinish = null;
      regionWin = null;
      if (!win.isDestroyed()) win.close();
      if (hideMain && mainWasVisible && !(keepMainHidden && rect)) showMain();
      resolve(rect ? {
        displayId: display.id, bounds: b, scaleFactor: display.scaleFactor,
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      } : null);
    };
    win.on('closed', () => regionFinish && regionFinish(null));
    win.loadFile(R('region.html'));
    win.webContents.once('did-finish-load', () => {
      win.webContents.send('region:init', {
        mode, imageDataUrl, width: b.width, height: b.height, scaleFactor: display.scaleFactor,
        last: store.get().capture.region && String(store.get().capture.displayId) === String(display.id) ? store.get().capture.region : null,
      });
      win.setBounds(b);
      win.show();
      win.focus();
    });
  });
}
ipcMain.on('region:result', (_e, rect) => { if (regionFinish) regionFinish(rect); });
ipcMain.handle('region:select', (_e, opts) => selectRegion(opts || {}));

/* ---------------------------------------------------------------- countdown */
function showCountdown(seconds, displayId, region) {
  return new Promise((resolve) => {
    const d = findDisplay(displayId) || screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const area = region ? absRegion({ displayId: d.id, region }) : d.bounds;
    const S = 280;
    const x = Math.round(area.x + area.width / 2 - S / 2);
    const y = Math.round(area.y + area.height / 2 - S / 2);
    const win = new BrowserWindow({
      x, y, width: S, height: S, frame: false, transparent: true, resizable: false, movable: false,
      skipTaskbar: true, alwaysOnTop: true, hasShadow: false, focusable: false, show: false,
      title: 'PSR Countdown', webPreferences: baseWebPrefs(),
    });
    countdownWin = win;
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setContentProtection(true);
    let finished = false;
    let timer = null;
    const finish = (ok) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { globalShortcut.unregister('Escape'); } catch { /* ignore */ }
      ipcMain.removeListener('countdown:cancel', onCancel);
      countdownWin = null;
      if (!win.isDestroyed()) win.close();
      // give the compositor a moment to remove the window before capture starts
      setTimeout(() => resolve(ok), 120);
    };
    const onCancel = () => finish(false);
    ipcMain.on('countdown:cancel', onCancel);
    try { globalShortcut.register('Escape', onCancel); } catch { /* ignore */ }
    win.loadFile(R('countdown.html'));
    win.webContents.once('did-finish-load', () => {
      win.webContents.send('countdown:init', { seconds });
      win.showInactive();
      timer = setTimeout(() => finish(true), seconds * 1000);
    });
    win.on('closed', () => finish(false));
  });
}

/* ------------------------------------------------------- recording lifecycle */
ipcMain.handle('rec:before-start', async (_e, { countdown = 0, displayId = null, region = null, minimize = true, info = null } = {}) => {
  if (minimize && mainWin && mainWin.isVisible() && !mainWin.isMinimized()) {
    mainWin.minimize();
    await delay(countdown > 0 ? 150 : 400);
  }
  if (countdown > 0) {
    const ok = await showCountdown(countdown, displayId, region);
    if (!ok) { if (minimize) showMain(); return false; }
  }
  // Build all recording UI *before* the first frame: creating windows mid-recording
  // briefly contends for the GPU and would stall the hardware encoder.
  if (info) {
    rec.info = info;
    rec.drawing = false;
    rec.elapsedBase = 0;
    rec.since = Date.now();
    if (store.get().behavior.hideUiFromCapture && mainWin) mainWin.setContentProtection(true);
    await createControlBar(info);
    if (info.sourceType === 'region' && info.region) createRegionFrame(info);
    if (needsFxOverlay(info)) await ensureOverlay();
    await createCamBubble(info);
    if (barWin && !barWin.isDestroyed()) barWin.moveTop();
    startFx(info);
    await delay(250);
  }
  return true;
});

ipcMain.on('rec:state', (_e, st) => {
  const prev = rec.state;
  const wasActive = prev === 'recording' || prev === 'paused';
  rec.state = st.state;
  if (st.info) rec.info = st.info;
  rec.elapsedBase = st.elapsedMs || 0;
  rec.since = Date.now();
  if (typeof st.micMuted === 'boolean') rec.micMuted = st.micMuted;
  const isActive = st.state === 'recording' || st.state === 'paused';
  if (isActive && !wasActive) onRecordingStarted();
  if (!isActive && st.state !== 'preparing') onRecordingEnded(); // idempotent cleanup
  if (SELFTEST && isActive && !wasActive) {
    rec.selftestRuns = (rec.selftestRuns || 0) + 1;
    const n = rec.selftestRuns;
    setTimeout(() => logMetrics(`recording #${n}`), 1800);
    if (n === 4) setTimeout(selftestBarShots, 500); // light GIF test: keeps 60 fps measurements clean
  }
  if (st.state === 'idle' && prev !== 'idle') {
    if (mainWin) mainWin.setContentProtection(false);
    // an error always brings the window back, otherwise its message would go unseen
    if (st.restore === 'error' || (st.restore && store.get().behavior.restoreAfter)) showMain();
    if (quitAfterSave) { quitAfterSave = false; setTimeout(() => app.quit(), 200); }
  }
  pushBarState();
  updateTray();
});

function onRecordingStarted() {
  const info = rec.info || {};
  // normally created in rec:before-start; this is a fallback
  if (!barWin) {
    if (store.get().behavior.hideUiFromCapture && mainWin) mainWin.setContentProtection(true);
    createControlBar(info);
    if (info.sourceType === 'region' && info.region && !frameWins.length) createRegionFrame(info);
    startFx(info);
  }
  try { rec.psb = powerSaveBlocker.start('prevent-display-sleep'); } catch { rec.psb = null; }
}

function onRecordingEnded() {
  if (barWin) { destroyWin(barWin); barWin = null; }
  if (overlayWin) { destroyWin(overlayWin); overlayWin = null; }
  if (camWin) { destroyWin(camWin); camWin = null; }
  destroyRegionFrame();
  stopFx();
  if (rec.psb !== null && powerSaveBlocker.isStarted(rec.psb)) powerSaveBlocker.stop(rec.psb);
  rec.psb = null;
  rec.drawing = false;
}

function destroyWin(w) { try { if (w && !w.isDestroyed()) w.destroy(); } catch { /* ignore */ } }

/* ------------------------------------------------------- file streaming IPC */
const sessions = new Map();

// A recording session = one or more raw streams written to disk while recording:
// { video: .flv (H.264), audio: .webm (Opus) } or { main: .mkv/.webm (MediaRecorder) }
ipcMain.handle('rec:open', (_e, { streams = { main: 'webm' } } = {}) => {
  const dir = getOutputDir();
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const s = { id, dir, streams: {} };
  for (const [name, ext] of Object.entries(streams)) {
    const p = path.join(dir, `.freesr-${id}.${name}.${ext}`);
    const st = { path: p, ws: fs.createWriteStream(p), bytes: 0, error: null };
    st.ws.on('error', (err) => { st.error = err; });
    s.streams[name] = st;
  }
  sessions.set(id, s);
  return { id };
});

ipcMain.handle('rec:chunk', (_e, id, name, data) => {
  const s = sessions.get(id);
  const st = s && s.streams[name];
  if (!st) throw new Error('Recording session not found');
  if (st.error) throw st.error;
  const buf = Buffer.from(data);
  st.bytes += buf.length;
  return new Promise((resolve, reject) => st.ws.write(buf, (err) => (err ? reject(err) : resolve(st.bytes))));
});

async function closeSession(s) {
  await Promise.all(Object.values(s.streams).map((st) => new Promise((r) => st.ws.end(r))));
}
function removeParts(s) {
  for (const st of Object.values(s.streams)) fs.promises.unlink(st.path).catch(() => {});
}

ipcMain.handle('rec:finish', async (_e, id, meta = {}) => {
  const s = sessions.get(id);
  if (!s) throw new Error('Recording session not found');
  sessions.delete(id);
  await closeSession(s);
  const st = store.get();
  const dir = s.dir;
  const format = ['mp4', 'webm', 'mkv', 'gif'].includes(meta.format) ? meta.format : 'mp4';
  const base = makeBaseName(st.fileNameTemplate);
  const finalPath = uniquePath(dir, base, format);
  const parts = {};
  for (const [name, x] of Object.entries(s.streams)) if (x.bytes > 0) parts[name] = x.path;
  let outPath = finalPath;
  let warning = null;
  if (!parts.video && !parts.main) {
    removeParts(s);
    throw new Error('No video data was captured.');
  }
  try {
    await ff.finalizeRecording(parts, finalPath, { format, durationMs: meta.durationMs, gif: st.gif },
      (p) => sendMain('rec:finalize-progress', p));
    removeParts(s);
  } catch (e) {
    console.error('[finalize]', e);
    try { fs.unlinkSync(finalPath); } catch { /* ignore */ }
    // keep the raw streams so nothing is lost
    let first = null;
    for (const [name, p] of Object.entries(parts)) {
      const target = uniquePath(dir, `${base} (raw ${name})`, path.extname(p).slice(1));
      fs.renameSync(p, target);
      if (!first || name !== 'audio') first = target;
    }
    outPath = first;
    warning = `Conversion failed, so the raw capture files were kept: ${String(e.message).split('\n')[0]}`;
  }
  const info = (await ff.probe(outPath)) || {};
  const size = fs.statSync(outPath).size;
  const ext = path.extname(outPath).slice(1);
  if (!st.behavior.restoreAfter) {
    notify('Recording saved', `${path.basename(outPath)} - ${fmtBytes(size)}`, () => { showMain(); sendMain('open-editor', outPath); });
  }
  return {
    ok: true, path: outPath, fileUrl: pathToFileURL(outPath).href, name: path.basename(outPath, '.' + ext), ext, size,
    duration: info.duration || (meta.durationMs || 0) / 1000, width: info.width, height: info.height, warning,
  };
});

ipcMain.handle('rec:discard', async (_e, id) => {
  const s = sessions.get(id);
  if (!s) return false;
  sessions.delete(id);
  await closeSession(s);
  removeParts(s);
  return true;
});

/** After a crash, mux leftover raw streams into a playable file so nothing is lost. */
async function recoverOrphans() {
  try {
    const dir = getOutputDir();
    const groups = new Map();
    for (const name of fs.readdirSync(dir)) {
      const m = /^\.freesr-([a-z0-9]+)\.(\w+)\.(\w+)$/.exec(name);
      if (!m) continue;
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (Date.now() - st.mtimeMs < 60_000) continue;
      if (st.size === 0) { fs.unlinkSync(full); continue; }
      if (!groups.has(m[1])) groups.set(m[1], { parts: {}, mtime: st.mtimeMs });
      groups.get(m[1]).parts[m[2]] = full;
    }
    for (const g of groups.values()) {
      if (!g.parts.video && !g.parts.main) { Object.values(g.parts).forEach((p) => fs.unlinkSync(p)); continue; }
      const d = new Date(g.mtime);
      const base = `PSR recovered ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}`;
      const target = uniquePath(dir, base, 'mkv');
      try {
        await ff.finalizeRecording(g.parts, target, { format: 'mkv' });
        Object.values(g.parts).forEach((p) => fs.unlinkSync(p));
        console.log('[recover] restored', target);
      } catch {
        for (const [name, p] of Object.entries(g.parts)) fs.renameSync(p, uniquePath(dir, `${base} (raw ${name})`, path.extname(p).slice(1)));
      }
    }
  } catch (e) { console.warn('[recover]', e.message); }
}

/* -------------------------------------------------------------- control bar */
const BAR_W = 560;
const BAR_H = 64;
const BAR_H_DRAW = 122;

function createControlBar(info) {
  destroyWin(barWin);
  const d = findDisplay(info.displayId) || screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const wa = d.workArea;
  let x = Math.round(wa.x + (wa.width - BAR_W) / 2);
  let y = Math.round(wa.y + wa.height - BAR_H - 20);
  if (info.sourceType === 'region' && info.region) {
    const r = absRegion(info);
    x = Math.round(clamp(r.x + r.width / 2 - BAR_W / 2, wa.x + 8, wa.x + wa.width - BAR_W - 8));
    if (r.y + r.height + 14 + BAR_H <= wa.y + wa.height) y = r.y + r.height + 14;
    else if (r.y - 14 - BAR_H >= wa.y) y = r.y - 14 - BAR_H;
    else y = r.y + r.height - BAR_H - 14;
  }
  rec.barAnchorBottom = y + BAR_H / 2 > wa.y + wa.height / 2;
  barWin = new BrowserWindow({
    x, y, width: BAR_W, height: BAR_H, frame: false, transparent: true, resizable: false, maximizable: false,
    minimizable: false, fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false,
    title: 'PSR Controls', webPreferences: baseWebPrefs(),
  });
  barWin.setAlwaysOnTop(true, 'screen-saver');
  if (store.get().behavior.hideUiFromCapture) barWin.setContentProtection(true);
  const win = barWin;
  win.on('closed', () => { if (barWin === win) barWin = null; });
  return new Promise((resolve) => {
    win.webContents.once('did-finish-load', () => {
      if (!win.isDestroyed()) { pushBarState(); win.showInactive(); }
      resolve();
    });
    win.loadFile(R('controlbar.html'));
    setTimeout(resolve, 3000);
  });
}

function resizeBar(expanded) {
  if (!barWin || barWin.isDestroyed()) return;
  const b = barWin.getBounds();
  const h = expanded ? BAR_H_DRAW : BAR_H;
  if (b.height === h) return;
  const y = rec.barAnchorBottom ? b.y + b.height - h : b.y;
  barWin.setBounds({ x: b.x, y, width: BAR_W, height: h });
}

function pushBarState() {
  if (!barWin || barWin.isDestroyed()) return;
  barWin.webContents.send('bar:state', {
    state: rec.state, elapsedMs: rec.elapsedBase, since: rec.since, drawing: rec.drawing,
    micMuted: rec.micMuted, hasMic: !!(rec.info && rec.info.hasMic),
    canDraw: !!(rec.info && rec.info.sourceType !== 'window'),
    hotkeys: store.get().hotkeys, anchorBottom: rec.barAnchorBottom,
  });
}

ipcMain.on('bar:action', (_e, a = {}) => {
  switch (a.type) {
    case 'pause': case 'resume': case 'stop': case 'discard': case 'toggleMic': case 'togglePause':
      sendCmd({ type: a.type });
      break;
    case 'toggleDraw': toggleDraw(); break;
    case 'expand': resizeBar(!!a.expanded); break;
    case 'draw':
      if (a.payload && a.payload.type === 'set') rec.drawSettings = a.payload;
      if (overlayWin && !overlayWin.isDestroyed()) overlayWin.webContents.send('draw:cmd', a.payload);
      break;
    default: break;
  }
});

/* --------------------------------------------------------- drawing overlay */
function overlayBounds(info) {
  const d = findDisplay(info.displayId) || screen.getPrimaryDisplay();
  return info.sourceType === 'region' && info.region ? absRegion(info) : d.bounds;
}

function fxConfigFor(info) {
  const fx = info.fx || {};
  const b = overlayBounds(info);
  const textOnScreen = !fx.smartZoom; // with smart zoom the recorder composites text so it isn't zoomed
  return {
    clickRipples: !!fx.clickRipples, cursorHighlight: !!fx.cursorHighlight, keystrokes: !!fx.keystrokes && textOnScreen,
    watermark: textOnScreen ? info.watermark || '' : '', watermarkPos: info.watermarkPos || 'bottom-right', originX: b.x, originY: b.y,
  };
}

/** Effects drawn on screen (captured natively) instead of composited into every video frame. */
function needsFxOverlay(info) {
  if (!info || !info.fxOnScreen) return false;
  const c = fxConfigFor(info);
  return !!(c.clickRipples || c.cursorHighlight || c.keystrokes || c.watermark.trim());
}

let overlayReady = null;
function ensureOverlay() {
  if (overlayWin && !overlayWin.isDestroyed()) return overlayReady;
  const info = rec.info || {};
  const b = overlayBounds(info);
  overlayWin = new BrowserWindow({
    x: b.x, y: b.y, width: b.width, height: b.height, frame: false, transparent: true, resizable: false,
    movable: false, minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true,
    alwaysOnTop: true, hasShadow: false, show: false, enableLargerThanScreen: true, title: 'PSR Overlay',
    webPreferences: baseWebPrefs(),
  });
  overlayWin.setAlwaysOnTop(true, 'screen-saver');
  overlayWin.setBounds(b);
  overlayWin.setIgnoreMouseEvents(true);
  const win = overlayWin;
  overlayReady = new Promise((resolve) => {
    win.webContents.once('did-finish-load', () => {
      if (win.isDestroyed()) { resolve(); return; }
      win.webContents.send('fx:config', fxConfigFor(rec.info || {}));
      if (rec.drawSettings) win.webContents.send('draw:cmd', rec.drawSettings);
      win.showInactive();
      applyDrawMode();
      resolve();
    });
    setTimeout(resolve, 3000);
  });
  win.loadFile(R('overlay.html'));
  win.on('closed', () => { if (overlayWin === win) overlayWin = null; });
  return overlayReady;
}

/* ------------------------------------------------- on-screen webcam bubble */
const CAM_SIZE = { small: 0.2, medium: 0.28, large: 0.38 };
function createCamBubble(info) {
  destroyWin(camWin);
  camWin = null;
  const wc = info.webcam;
  if (!wc || !info.fxOnScreen) return Promise.resolve();
  const area = overlayBounds(info);
  const m = Math.min(area.width, area.height);
  let h = Math.round((CAM_SIZE[wc.size] || CAM_SIZE.medium) * m);
  let w = wc.shape === 'rounded' ? Math.round(h * 1.333) : h;
  if (w > area.width * 0.9) { const k = (area.width * 0.9) / w; w = Math.round(w * k); h = Math.round(h * k); }
  const pad = 6; // room for the border / shadow
  const margin = Math.round(m * 0.035);
  const pos = wc.position || 'bottom-right';
  const x = pos.includes('left') ? area.x + margin - pad : area.x + area.width - w - margin - pad;
  const y = pos.includes('top') ? area.y + margin - pad : area.y + area.height - h - margin - pad;
  const b = { x: Math.round(x), y: Math.round(y), width: w + pad * 2, height: h + pad * 2 };
  const win = new BrowserWindow({
    ...b, frame: false, transparent: true, resizable: false, minimizable: false, maximizable: false,
    fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false, title: 'PSR Camera',
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  camWin = win;
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setBounds(b);
  win.on('closed', () => { if (camWin === win) camWin = null; });
  return new Promise((resolve) => {
    win.webContents.once('did-finish-load', () => { if (!win.isDestroyed()) win.showInactive(); resolve(); });
    win.loadFile(R('webcam.html'), {
      query: { deviceId: wc.deviceId || '', shape: wc.shape || 'circle', mirror: wc.mirror ? '1' : '0', border: wc.border ? '1' : '0' },
    });
    setTimeout(resolve, 3000);
  });
}

function toggleDraw(force) {
  if (!(rec.state === 'recording' || rec.state === 'paused')) return;
  if (rec.info && rec.info.sourceType === 'window') return;
  rec.drawing = typeof force === 'boolean' ? force : !rec.drawing;
  ensureOverlay();
  applyDrawMode();
  pushBarState();
}

function applyDrawMode() {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  if (rec.drawing) {
    overlayWin.setIgnoreMouseEvents(false);
    overlayWin.focus();
  } else {
    overlayWin.setIgnoreMouseEvents(true);
  }
  overlayWin.webContents.send('draw:mode', { enabled: rec.drawing });
  if (barWin && !barWin.isDestroyed()) barWin.moveTop();
}
ipcMain.on('draw:exit', () => toggleDraw(false));
ipcMain.on('fx:inject', (_e, m) => { // self-test: synthetic input events
  if (!SELFTEST) return;
  sendMain('fx', m);
  if (overlayWin && !overlayWin.isDestroyed()) overlayWin.webContents.send('fx', m);
});

/* -------------------------------------------------- region frame indicator */
function createRegionFrame(info) {
  destroyRegionFrame();
  // One transparent, click-through window around the region (one renderer process
  // instead of four). It is excluded from capture and its border sits outside the crop.
  const r = absRegion(info);
  const m = 5; // border thickness + gap
  const b = { x: r.x - m, y: r.y - m, width: r.width + 2 * m, height: r.height + 2 * m };
  const w = new BrowserWindow({
    ...b, frame: false, transparent: true, resizable: false, movable: false, focusable: false, skipTaskbar: true,
    alwaysOnTop: true, hasShadow: false, show: false, enableLargerThanScreen: true, thickFrame: false,
    title: 'PSR Frame', webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: true },
  });
  w.setIgnoreMouseEvents(true);
  w.setContentProtection(true);
  w.setAlwaysOnTop(true, 'screen-saver');
  w.setBounds(b);
  const html = '<style>html,body{margin:0;height:100%;background:transparent;overflow:hidden}'
    + 'div{position:fixed;inset:0;border:3px solid rgba(255,59,92,.9);border-radius:4px}</style><div></div>';
  w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  w.webContents.once('did-finish-load', () => { if (!w.isDestroyed()) w.showInactive(); });
  frameWins.push(w);
}
function destroyRegionFrame() { frameWins.forEach(destroyWin); frameWins = []; }

/* ---------------------------------------------------- cursor / input effects */
function startFx(info) {
  stopFx();
  const fx = info.fx || {};
  const send = (m) => {
    sendMain('fx', m);
    if (overlayWin && !overlayWin.isDestroyed()) overlayWin.webContents.send('fx', m);
  };
  const spatial = info.sourceType !== 'window';
  if (spatial && (fx.cursorHighlight || fx.clickRipples || fx.smartZoom)) {
    rec.fxTimer = setInterval(() => {
      const p = screen.getCursorScreenPoint();
      const l = rec.lastCursor;
      if (!l || l.x !== p.x || l.y !== p.y) {
        rec.lastCursor = p;
        send({ t: 'move', x: p.x, y: p.y });
      }
    }, 15);
  }
  const wantClicks = spatial && (fx.clickRipples || fx.smartZoom);
  if (wantClicks || fx.keystrokes) {
    const hk = Object.values(store.get().hotkeys).map(normAccel);
    hooks.start({
      onClick: wantClicks ? (button) => {
        if (rec.drawing || rec.state !== 'recording') return;
        const p = screen.getCursorScreenPoint();
        if (pointInWin(p, barWin)) return;
        send({ t: 'click', x: p.x, y: p.y, button });
      } : null,
      onKey: fx.keystrokes ? (k) => {
        if (rec.state !== 'recording') return;
        if (hk.includes(normAccel(k.label))) return;
        send({ t: 'key', ...k });
      } : null,
    });
  }
}
function stopFx() {
  clearInterval(rec.fxTimer);
  rec.fxTimer = null;
  rec.lastCursor = null;
  hooks.stop();
}

/* -------------------------------------------------------------- screenshots */
async function captureDisplayImage(display) {
  const size = {
    width: Math.round(display.bounds.width * display.scaleFactor),
    height: Math.round(display.bounds.height * display.scaleFactor),
  };
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
  const displays = screen.getAllDisplays();
  const src = sources.find((s) => String(s.display_id) === String(display.id))
    || sources[displays.findIndex((d) => d.id === display.id)] || sources[0];
  return src ? src.thumbnail : null;
}

async function takeScreenshot({ mode = 'screen', displayId = null, fromApp = false } = {}) {
  if (shotBusy) return null;
  shotBusy = true;
  const s = store.get();
  let hid = false;
  try {
    const display = findDisplay(displayId) || screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    if (fromApp && mainWin && mainWin.isVisible() && !mainWin.isMinimized()) {
      mainWin.hide();
      hid = true;
      await delay(320);
    }
    let img = await captureDisplayImage(display);
    if (!img || img.isEmpty()) throw new Error('Could not capture the screen.');
    if (mode === 'region') {
      const jpeg = 'data:image/jpeg;base64,' + img.toJPEG(92).toString('base64');
      const res = await selectRegion({ displayId: display.id, mode: 'screenshot', imageDataUrl: jpeg, hideMain: !hid });
      if (!res) return null;
      const k = img.getSize().width / display.bounds.width;
      const r = res.rect;
      img = img.crop({
        x: Math.round(r.x * k), y: Math.round(r.y * k),
        width: Math.max(1, Math.round(r.width * k)), height: Math.max(1, Math.round(r.height * k)),
      });
    }
    const file = uniquePath(getScreenshotDir(), makeBaseName('Screenshot {date} {time}', 'Screenshot'), 'png');
    const png = img.toPNG();
    fs.writeFileSync(file, png);
    const copied = s.behavior.copyScreenshot ? await copyImageToClipboard(img, png) : false;
    const res = { path: file, fileUrl: pathToFileURL(file).href, copied };
    sendMain('screenshot:taken', res);
    if (!fromApp || !hid) {
      notify('Screenshot saved', `${path.basename(file)}${res.copied ? ' - copied to clipboard' : ''}`, () => shell.showItemInFolder(file));
    }
    return res;
  } catch (e) {
    console.error('[screenshot]', e);
    sendMain('toast', { kind: 'error', text: `Screenshot failed: ${e.message}` });
    return null;
  } finally {
    shotBusy = false;
    if (hid && mainWin) mainWin.show();
  }
}
ipcMain.handle('screenshot:take', (_e, opts) => takeScreenshot({ ...(opts || {}), fromApp: true }));

/* ----------------------------------------------------------- library + export */
ipcMain.handle('library:list', () => library.list([getOutputDir(), getScreenshotDir()]));
ipcMain.handle('library:thumb', (_e, p) => library.thumb(p).catch(() => null));
ipcMain.handle('library:filmstrip', (_e, p, n) => library.filmstrip(p, n).catch(() => null));
ipcMain.handle('library:probe', async (_e, p) => {
  const st = await fs.promises.stat(p);
  const ext = path.extname(p);
  return {
    ...((await ff.probe(p)) || {}), path: p, fileUrl: pathToFileURL(p).href,
    name: path.basename(p, ext), ext: ext.slice(1).toLowerCase(), size: st.size, mtime: st.mtimeMs,
  };
});
ipcMain.handle('library:rename', async (_e, p, newName) => {
  const clean = sanitizeName(newName);
  if (!clean) throw new Error('Please enter a valid name.');
  const np = path.join(path.dirname(p), clean + path.extname(p));
  if (np === p) return { path: p, fileUrl: pathToFileURL(p).href };
  // Windows file names ignore case, so a case-only rename "finds" the file itself
  if (np.toLowerCase() !== p.toLowerCase() && fs.existsSync(np)) throw new Error('A file with that name already exists.');
  await fs.promises.rename(p, np);
  return { path: np, fileUrl: pathToFileURL(np).href };
});
ipcMain.handle('library:delete', async (_e, p) => { await shell.trashItem(p); return true; });
ipcMain.handle('library:reveal', (_e, p) => { shell.showItemInFolder(p); return true; });
ipcMain.handle('library:open', (_e, p) => shell.openPath(p));
ipcMain.handle('library:open-folder', (_e, which) => shell.openPath(which === 'screenshots' ? getScreenshotDir() : getOutputDir()));

ipcMain.handle('export:run', async (_e, o) => {
  if (o.format === 'mp3') {
    const info = await ff.probe(o.input);
    if (info && !info.acodec) throw new Error('This video has no audio to export as MP3.');
  }
  if (exportJob) throw new Error('An export is already running.');
  const ext = o.format === 'mp3' ? 'mp3' : (['mp4', 'webm', 'gif'].includes(o.format) ? o.format : 'mp4');
  const dir = path.dirname(o.input);
  const base = sanitizeName(o.baseName) || `${path.basename(o.input, path.extname(o.input))} (edited)`;
  const out = uniquePath(dir, base, ext);
  exportJob = ff.exportVideo(o.input, out, o, (p) => sendMain('export:progress', p));
  try {
    await exportJob.promise;
  } catch (e) {
    try { fs.unlinkSync(out); } catch { /* ignore */ }
    if (e.cancelled) return { ok: false, cancelled: true };
    throw e;
  } finally {
    exportJob = null;
  }
  return { ok: true, path: out, fileUrl: pathToFileURL(out).href, size: fs.statSync(out).size };
});
ipcMain.handle('export:cancel', () => { if (exportJob) exportJob.cancel(); return true; });

ipcMain.handle('frame:save', async (_e, { dataUrl, baseName }) => {
  const img = nativeImage.createFromDataURL(dataUrl);
  const file = uniquePath(getScreenshotDir(), `${sanitizeName(baseName) || 'Frame'} frame`, 'png');
  const png = img.toPNG();
  fs.writeFileSync(file, png);
  const copied = await copyImageToClipboard(img, png);
  return { path: file, fileUrl: pathToFileURL(file).href, copied };
});

/** Electron <= 3x has clipboard.writeImage; newer versions use the async ClipboardItem API. */
async function copyImageToClipboard(img, png) {
  try {
    if (typeof clipboard.writeImage === 'function') { clipboard.writeImage(img); return true; }
    const { ClipboardItem } = require('electron');
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png || img.toPNG()], { type: 'image/png' }) })]);
    return true;
  } catch (e) {
    console.warn('[clipboard]', e.message);
    return false;
  }
}

/* ---------------------------------------------------------- settings & misc */
ipcMain.handle('settings:get', () => store.get());
ipcMain.handle('settings:set', (_e, patch) => {
  const before = JSON.stringify(store.get().hotkeys);
  const data = store.set(patch || {});
  let failed = [];
  if (JSON.stringify(data.hotkeys) !== before) failed = registerHotkeys();
  updateTray();
  return { settings: data, hotkeyFailures: failed };
});
ipcMain.handle('settings:reset', () => {
  const data = store.reset();
  registerHotkeys();
  updateTray();
  return data;
});
ipcMain.handle('hotkeys:suspend', (_e, on) => {
  if (on) globalShortcut.unregisterAll(); else registerHotkeys();
  return lastHotkeyFailures;
});
ipcMain.handle('dialog:folder', async (_e, current) => {
  const r = await dialog.showOpenDialog(mainWin, { properties: ['openDirectory', 'createDirectory'], defaultPath: current || undefined });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('app:info', () => ({
  version: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome,
  ffmpeg: ff.available(), hooks: hooks.available(), platform: process.platform, selftest: SELFTEST,
  hotkeyFailures: lastHotkeyFailures, displays: screen.getAllDisplays().map(displayInfo),
}));
ipcMain.on('win:titlebar', (_e, { color, symbolColor }) => {
  try { if (mainWin) mainWin.setTitleBarOverlay({ color, symbolColor, height: 44 }); } catch { /* ignore */ }
});
ipcMain.on('win:show', () => showMain());

/* --------------------------------------------------------------- self-test */
function callRenderer(channel, payload, timeout = 90_000) {
  return new Promise((resolve, reject) => {
    const id = Math.random().toString(36).slice(2);
    const t = setTimeout(() => { ipcMain.removeListener('selftest:reply', h); reject(new Error(`timeout: ${channel}`)); }, timeout);
    function h(_e, rid, res) {
      if (rid !== id) return;
      clearTimeout(t);
      ipcMain.removeListener('selftest:reply', h);
      resolve(res);
    }
    ipcMain.on('selftest:reply', h);
    sendMain(channel, id, payload);
  });
}

function logMetrics(label) {
  const rows = app.getAppMetrics().map((m) => ({ type: m.type, name: m.name || '', mb: Math.round((m.memory.privateBytes || m.memory.workingSetSize) / 1024) }));
  const total = rows.reduce((a, r) => a + r.mb, 0);
  const mu = process.memoryUsage();
  const mb = (n) => Math.round(n / 1048576);
  console.log(`[selftest] memory ${label}: total=${total}MB ` + rows.map((r) => `${r.type}${r.name ? '(' + r.name + ')' : ''}=${r.mb}`).join(' ')
    + ` | main heap=${mb(mu.heapUsed)} external=${mb(mu.external)} arrayBuffers=${mb(mu.arrayBuffers)}`);
}

async function selftestBarShots() {
  const save = async (win, name) => {
    if (!win || win.isDestroyed()) return;
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(SELFTEST_OUT, `${name}.png`), img.toPNG());
  };
  try {
    await save(barWin, 'ui-bar');
    toggleDraw(true);
    await delay(700);
    if (overlayWin) overlayWin.webContents.send('draw:cmd', { type: 'set', tool: 'arrow', color: '#ffd60a', size: 6, fade: false });
    await save(barWin, 'ui-bar-draw');
    toggleDraw(false);
  } catch (e) { console.log('[selftest] bar shots failed', e.message); }
}

async function runSelfTest() {
  const out = SELFTEST_OUT;
  const report = { started: new Date().toISOString(), electron: process.versions.electron, chrome: process.versions.chrome };
  const log = (...a) => console.log('[selftest]', ...a);
  const wc = mainWin.webContents;
  wc.on('console-message', (e, ...rest) => {
    const msg = e && e.message !== undefined ? e.message : rest[1];
    log('renderer:', msg);
  });
  wc.on('render-process-gone', (_e, d) => log('RENDERER GONE', JSON.stringify(d)));
  const shot = async (name) => {
    const img = await wc.capturePage();
    fs.writeFileSync(path.join(out, `${name}.png`), img.toPNG());
  };
  try {
    await new Promise((r) => (wc.isLoading() ? wc.once('did-finish-load', r) : r()));
    for (let i = 0; i < 40; i++) { // wait for the source cards to render
      if (await wc.executeJavaScript("document.querySelectorAll('.source').length")) break;
      await delay(250);
    }
    await delay(600);
    await shot('ui-record');
    logMetrics('idle');
    // region selector + countdown visuals, screenshot capture
    const sel = selectRegion({ mode: 'record', hideMain: false });
    await delay(1200);
    if (regionWin) {
      regionWin.webContents.sendInputEvent({ type: 'mouseDown', x: 300, y: 200, button: 'left', clickCount: 1 });
      regionWin.webContents.sendInputEvent({ type: 'mouseMove', x: 700, y: 420, button: 'left' });
      regionWin.webContents.sendInputEvent({ type: 'mouseUp', x: 700, y: 420, button: 'left', clickCount: 1 });
      await delay(400);
      fs.writeFileSync(path.join(out, 'ui-region.png'), (await regionWin.webContents.capturePage()).toPNG());
      regionWin.webContents.send('region:init', {});
      ipcMain.emit('region:result', {}, { x: 300, y: 200, width: 400, height: 220 });
    }
    report.regionSelect = await sel;
    const cd = showCountdown(2, null, null);
    await delay(500);
    if (countdownWin) fs.writeFileSync(path.join(out, 'ui-countdown.png'), (await countdownWin.webContents.capturePage()).toPNG());
    await cd;
    report.screenshot = await takeScreenshot({ mode: 'screen' });
    const tests = [
      { name: 'screen-mp4-60-defaults', seconds: 5, format: 'mp4', mode: 'screen', fx: true, ripplesOnly: true, fps: 60 },
      { name: 'screen-mp4', seconds: 4, format: 'mp4', mode: 'screen', fx: true, fps: 30 },
      { name: 'region-webm', seconds: 3, format: 'webm', mode: 'region', fx: true, fps: 60, background: 'aurora' },
      { name: 'screen-gif', seconds: 2, format: 'gif', mode: 'screen', fx: false, fps: 15 },
      { name: 'screen-mp4-plain', seconds: 2.4, format: 'mp4', mode: 'screen', fx: false, fps: 30, fakeCam: true },
    ];
    report.recordings = [];
    const only = argVal('selftest-only');
    if (only) {
      tests.splice(0, tests.length, ...tests.filter((t) => only.split(',').includes(t.name)));
      tests.push(...(only.includes('region-webm-nofx') ? [{ name: 'region-webm-nofx', seconds: 3, format: 'webm', mode: 'region', fx: false, fps: 60, background: 'aurora' }] : []));
    }
    for (const t of tests) {
      log('recording test', t.name);
      const r = await callRenderer('selftest:record', t);
      if (r.file && r.file.path) r.probe = await ff.probe(r.file.path);
      log('result', JSON.stringify({ ok: r.ok, error: r.error, mode: r.diag && r.diag.mode, codec: r.diag && r.diag.codec, out: r.diag && r.diag.out, stats: r.diag && r.diag.stats, trace: r.diag && r.diag.trace && r.diag.trace.join(' '), track: r.diag && r.diag.trackSettings, elapsedMs: r.diag && r.diag.elapsedMs, probe: r.probe, size: r.file && r.file.size }));
      report.recordings.push({ test: t.name, ...r });
      await delay(800);
    }
    const first = report.recordings.find((r) => r.file && r.file.path);
    if (first) {
      report.exports = [];
      for (const fmt of ['gif', 'mp4', 'mp3']) {
        const o = { input: first.file.path, start: 0.5, end: 2.5, speed: fmt === 'mp4' ? 2 : 1, format: fmt, height: fmt === 'mp4' ? 720 : 0, duration: first.file.duration, gifFps: 12, gifWidth: 480, baseName: `export-test-${fmt}` };
        const job = ff.exportVideo(o.input, path.join(path.dirname(o.input), `export-test.${fmt}`), o);
        try { await job.promise; report.exports.push({ fmt, ok: true, probe: await ff.probe(path.join(path.dirname(o.input), `export-test.${fmt}`)) }); } catch (e) { report.exports.push({ fmt, ok: false, error: e.message }); }
      }
      report.thumb = await library.thumb(first.file.path).catch((e) => String(e));
      report.filmstrip = await library.filmstrip(first.file.path, 10).catch((e) => String(e));
    }
    showMain();
    for (const page of ['library', 'settings']) {
      sendMain('selftest:nav', page);
      await delay(2500);
      await shot(`ui-${page}`);
    }
    sendMain('selftest:nav', 'record');
    await delay(1500);
    await wc.executeJavaScript("document.documentElement.dataset.theme = 'light'");
    await delay(400);
    await shot('ui-record-light');
    await wc.executeJavaScript("document.documentElement.dataset.theme = 'dark'");
    if (first) {
      sendMain('open-editor', first.file.path);
      await delay(3500);
      await shot('ui-editor');
    }
  } catch (e) {
    report.error = String((e && e.stack) || e);
    log('ERROR', report.error);
  }
  report.finished = new Date().toISOString();
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  log('report written', path.join(out, 'report.json'));
  quitting = true;
  app.quit();
}

/* ----------------------------------------------------------------- app boot */
const gotLock = SELFTEST || app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showMain());
  app.whenReady().then(() => {
    store = new Store(path.join(app.getPath('userData'), 'settings.json'), defaults());
    if (store.get().fileNameTemplate === OLD_NAME_TEMPLATE) store.set({ fileNameTemplate: defaults().fileNameTemplate });
    if (SELFTEST) {
      store.set({
        outputDir: path.join(SELFTEST_OUT, 'videos'), screenshotDir: path.join(SELFTEST_OUT, 'shots'),
        behavior: { notifications: false, minimizeOnStart: true, restoreAfter: true }, capture: { countdown: 0 },
      });
    }
    library = new Library(app.getPath('userData'));
    Menu.setApplicationMenu(null);
    setupDisplayMediaHandler();
    createMainWindow();
    createTray();
    if (!SELFTEST) registerHotkeys();
    recoverOrphans();
    if (SELFTEST) runSelfTest();
  });

  app.on('before-quit', (e) => {
    const alive = mainWin && !mainWin.isDestroyed() && !mainWin.webContents.isCrashed();
    if (['recording', 'paused', 'saving'].includes(rec.state) && alive && !SELFTEST) {
      // finish & save the current recording before quitting (rec:state quits once it is idle)
      e.preventDefault();
      quitAfterSave = true;
      if (rec.state !== 'saving') sendCmd({ type: 'stop' });
      return;
    }
    quitting = true;
  });
  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    hooks.stop();
    if (store) store.saveNow();
  });
  app.on('window-all-closed', () => { /* stay in tray */ });
}
