// Sleepy Cat — desktop overlay (Windows + macOS), Electron main process.
//
// A transparent, frameless, always-on-top window covers the work area of one
// display (everything except the taskbar / Dock). Its bottom edge is the top of
// the taskbar / Dock, which is the floor the cat walks and naps on.
// The window ignores the mouse (clicks fall through to whatever is underneath)
// except while the cursor is over the cat. It is never focusable, so it never
// steals focus from the app you are using.

const { app, BrowserWindow, Tray, Menu, screen, ipcMain, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');

const isMac = process.platform === 'darwin';
const SHARED = path.join(__dirname, 'shared');
const SIZES = { small: 0.5, medium: 0.75, large: 1.0 };
const DEFAULTS = { chase: false, paused: false, hidden: false, size: 'medium', displayId: null, openAtLogin: true };

if (!app.requestSingleInstanceLock()) { app.quit(); }

let win = null;
let tray = null;
let settings = { ...DEFAULTS };
let catRect = null;          // cat hit box in window coordinates, sent by the renderer
let dragging = false;        // renderer is holding the cat
let ignoring = true;         // current click-through state
let currentEnv = null;
let pollTimer = null;

// ---------- settings ----------
function settingsFile() { return path.join(app.getPath('userData'), 'settings.json'); }
function loadSettings() {
  try { settings = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }; }
  catch { settings = { ...DEFAULTS }; }
  settings.hidden = false; // always come back visible on launch
}
function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
  } catch (e) { console.warn('Could not save settings', e); }
}

// ---------- geometry ----------
function targetDisplay() {
  return screen.getAllDisplays().find(d => d.id === settings.displayId) || screen.getPrimaryDisplay();
}

function computeLayout(display) {
  const b = display.bounds, wa = display.workArea;
  const scale = SIZES[settings.size] || SIZES.medium;

  // The overlay never covers the taskbar / Dock. If they are auto-hidden the work
  // area equals the whole screen; shave 1px so Windows does not treat the overlay
  // as a full-screen app (which would hide the taskbar and mute notifications).
  let height = wa.height;
  if (wa.width === b.width && wa.height === b.height) height -= 1;
  const bounds = { x: wa.x, y: wa.y, width: wa.width, height };

  // Which edge is the taskbar / Dock on? (On macOS the top gap is the menu bar.)
  const gaps = {
    bottom: (b.y + b.height) - (wa.y + wa.height),
    left: wa.x - b.x,
    right: (b.x + b.width) - (wa.x + wa.width),
    top: isMac ? 0 : wa.y - b.y
  };
  let side = 'none', best = 0;
  for (const k of Object.keys(gaps)) if (gaps[k] > best) { best = gaps[k]; side = k; }

  // Nap spots: right beside the taskbar / Dock.
  const W = bounds.width, floorY = height;
  let napSpots;
  if (side === 'left') napSpots = [{ x: 110 * scale + 40, y: floorY, jitter: 30 }];
  else if (side === 'right') napSpots = [{ x: W - 110 * scale - 40, y: floorY, jitter: 30 }];
  else if (side === 'bottom' && isMac) napSpots = [{ x: W * 0.27, y: floorY, jitter: 50 }, { x: W * 0.73, y: floorY, jitter: 50 }];
  else if (side === 'bottom') napSpots = [{ x: W - 240, y: floorY, jitter: 60 }]; // next to the tray / clock
  else napSpots = [{ x: W - 200, y: floorY, jitter: 80 }, { x: 200, y: floorY, jitter: 80 }];

  return {
    bounds,
    env: { width: W, height, floorY, scale, left: 0, right: W, napSpots, dockSide: side, platform: process.platform }
  };
}

// ---------- window ----------
function createWindow() {
  const layout = computeLayout(targetDisplay());
  currentEnv = layout.env;

  const opts = {
    ...layout.bounds,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    alwaysOnTop: true,
    roundedCorners: false,
    enableLargerThanScreen: true,
    title: 'Sleepy Cat',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false
    }
  };
  if (isMac) opts.type = 'panel'; // non-activating panel: clicking the cat never activates the app

  win = new BrowserWindow(opts);
  win.setAlwaysOnTop(true, 'screen-saver');
  if (isMac) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.setIgnoreMouseEvents(true, { forward: true });
  ignoring = true;

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => { if (!settings.hidden) win.showInactive(); });
  win.on('closed', () => { win = null; });
}

function relayout() {
  if (!win || win.isDestroyed()) return;
  const layout = computeLayout(targetDisplay());
  currentEnv = layout.env;
  win.setBounds(layout.bounds);
  win.webContents.send('env', currentEnv);
}

function pushSettings() {
  if (win && !win.isDestroyed()) win.webContents.send('settings', { chase: settings.chase, paused: settings.paused });
}

// ---------- click-through + cursor polling ----------
function setIgnore(next) {
  if (next === ignoring || !win || win.isDestroyed()) return;
  ignoring = next;
  win.setIgnoreMouseEvents(next, { forward: true });
}

function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    const p = screen.getCursorScreenPoint();
    const wb = win.getBounds();
    const x = p.x - wb.x, y = p.y - wb.y;
    const pad = 4;
    const overCat = !!catRect && x >= catRect.x - pad && x <= catRect.x + catRect.width + pad &&
      y >= catRect.y - pad && y <= catRect.y + catRect.height + pad;
    setIgnore(!(dragging || (overCat && !settings.paused)));
    if (settings.chase && !settings.paused) win.webContents.send('cursor', { x, y });
  }, 30);
}

// ---------- tray / menu bar ----------
function trayImage() {
  const img = nativeImage.createFromPath(path.join(__dirname, 'assets', isMac ? 'tray-mac.png' : 'tray-win.png'));
  return img;
}

function buildMenu() {
  const displays = screen.getAllDisplays();
  const template = [
    { label: 'Sleepy Cat', enabled: false },
    { type: 'separator' },
    { label: 'Chase cursor', type: 'checkbox', checked: settings.chase, click: (i) => { settings.chase = i.checked; saveSettings(); pushSettings(); } },
    { label: 'Pause', type: 'checkbox', checked: settings.paused, click: (i) => { settings.paused = i.checked; saveSettings(); pushSettings(); } },
    { label: settings.hidden ? 'Show cat' : 'Hide cat', click: () => toggleHidden() },
    {
      label: 'Size', submenu: Object.keys(SIZES).map(k => ({
        label: k[0].toUpperCase() + k.slice(1), type: 'radio', checked: settings.size === k,
        click: () => { settings.size = k; saveSettings(); relayout(); }
      }))
    }
  ];
  if (displays.length > 1) {
    const current = targetDisplay().id;
    template.push({
      label: 'Display', submenu: displays.map((d, i) => ({
        label: `Display ${i + 1} (${d.size.width}×${d.size.height})`, type: 'radio', checked: d.id === current,
        click: () => { settings.displayId = d.id; saveSettings(); relayout(); }
      }))
    });
  }
  template.push(
    { type: 'separator' },
    { label: 'Nap now', click: () => sendCommand('nap') },
    { label: 'Zoomies!', click: () => sendCommand('zoomies') },
    { label: 'Stretch', click: () => sendCommand('stretch') },
    { type: 'separator' },
    { label: 'Open at login', type: 'checkbox', checked: settings.openAtLogin, click: (i) => { settings.openAtLogin = i.checked; saveSettings(); app.setLoginItemSettings({ openAtLogin: i.checked }); } },
    { label: 'Quit Sleepy Cat', role: 'quit' }
  );
  return Menu.buildFromTemplate(template);
}

function refreshMenu() { if (tray) tray.setContextMenu(buildMenu()); }

function sendCommand(name) {
  if (settings.paused) { settings.paused = false; saveSettings(); pushSettings(); }
  if (settings.hidden) toggleHidden();
  if (win && !win.isDestroyed()) win.webContents.send('command', name);
  refreshMenu();
}

function toggleHidden() {
  settings.hidden = !settings.hidden;
  if (win && !win.isDestroyed()) {
    if (settings.hidden) win.hide(); else { relayout(); win.showInactive(); }
  }
  refreshMenu();
}

function createTray() {
  tray = new Tray(trayImage());
  tray.setToolTip('Sleepy Cat');
  refreshMenu();
  if (!isMac) tray.on('click', () => tray.popUpContextMenu());
}

// ---------- IPC ----------
ipcMain.handle('init', () => {
  const config = JSON.parse(fs.readFileSync(path.join(SHARED, 'cat.json'), 'utf8'));
  return { config, env: currentEnv, settings: { chase: settings.chase, paused: settings.paused } };
});
ipcMain.on('cat-rect', (_e, r) => { catRect = r; });
ipcMain.on('dragging', (_e, d) => { dragging = !!d; if (dragging) setIgnore(false); });

// ---------- lifecycle ----------
app.on('second-instance', () => { if (settings.hidden) toggleHidden(); });

app.whenReady().then(() => {
  if (isMac) { app.setActivationPolicy('accessory'); if (app.dock) app.dock.hide(); }
  const firstRun = !fs.existsSync(settingsFile());
  loadSettings();
  // The installed app comes back after a restart (untick "Open at login" in the menu to stop).
  if (app.isPackaged && (firstRun || settings.openAtLogin)) app.setLoginItemSettings({ openAtLogin: settings.openAtLogin });
  if (firstRun) saveSettings();
  createWindow();
  createTray();
  startPolling();
  const onDisplays = () => { relayout(); refreshMenu(); };
  screen.on('display-metrics-changed', onDisplays);
  screen.on('display-added', onDisplays);
  screen.on('display-removed', onDisplays);
});

// A tray app keeps running without windows.
app.on('window-all-closed', () => { /* stay alive in the tray / menu bar */ });
