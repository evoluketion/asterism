'use strict';
// Asterism Server: the small app that keeps save points for the other PCs. `npm run server` starts it.

const path = require('path');
const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Tray } = require('electron');
const { SyncServer } = require('./sync-server');
const settings = require('./settings');

const { NAME, variant } = settings;
const ICON = path.join(__dirname, '..', 'assets', 'icon.png');

app.setName(NAME);
if (process.platform === 'win32') app.setAppUserModelId(`dev.local.asterism.server${variant ? `.issue-${variant}` : ''}`);

if (process.argv.includes('--headless')) headless();
else {
  app.setPath('userData', settings.dataDir);
  if (!app.requestSingleInstanceLock()) app.quit();
  else app.whenReady().then(start);
}

function headless() {
  const script = path.join(__dirname, 'headless.js');
  // Electron exits without a display once this file has run, so the process becomes plain Node first.
  if (process.platform !== 'win32') process.execve(process.execPath, [process.execPath, script, ...process.argv.slice(1)], { ...process.env, ELECTRON_RUN_AS_NODE: '1' });
  app.setPath('userData', path.join(settings.dataDir, 'headless'));
  require(script).main(process.argv.slice(1));
}

async function start() {
  const server = new SyncServer({ root: settings.load().root });
  let win = null;
  let tray = null;
  let quitting = false;

  const open = () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };
  // Opening the app again is also the way back to the window on a desktop that shows no tray icons.
  app.on('second-instance', open);
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', () => server.stop());

  const full = async () => ({ ...await server.state(), tray: settings.load().tray, appName: NAME, version: app.getVersion(), defaultRoot: path.join(app.getPath('home'), 'asterism-sync') });
  const update = async () => {
    const state = await full();
    if (win && !win.isDestroyed()) win.webContents.send('server:changed', state);
    if (!tray || tray.isDestroyed()) return;
    const status = { setup: 'Choose a folder to start', waiting: 'Waiting for Tailscale', running: `Ready, as ${state.name}` }[state.state];
    tray.setToolTip(`${NAME}: ${status}`);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: status, enabled: false }, { type: 'separator' },
      { label: 'Open', click: open }, { label: 'Quit', click: () => app.quit() },
    ]));
  };

  const handle = (ch, fn) => ipcMain.handle(ch, (e, ...a) => { if (!e.senderFrame?.url.startsWith('file://')) throw new Error('untrusted sender'); return fn(...a); });
  handle('server:state', full);
  handle('server:pick', async current => {
    const r = await dialog.showOpenDialog(win, { title: 'Folder for save points', properties: ['openDirectory', 'createDirectory'], defaultPath: current || undefined });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('server:root', async root => {
    try { await server.setRoot(String(root)); } catch (e) { return { error: `Can't use that folder: ${e.message}` }; }
    settings.save({ root: server.root });
    return {};
  });
  handle('server:tray', async on => { settings.save({ tray: !!on }); await update(); });
  handle('server:quit', () => app.quit());

  win = new BrowserWindow({
    width: 600, height: 640, minWidth: 420, minHeight: 420, backgroundColor: '#0b0e12', title: NAME, autoHideMenuBar: true, icon: ICON,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  Menu.setApplicationMenu(null);
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Wayland desktops often don't report minimising, so closing goes to the tray as well.
  win.on('minimize', () => { if (settings.load().tray) win.hide(); });
  win.on('close', e => { if (settings.load().tray && !quitting) { e.preventDefault(); win.hide(); } });
  win.on('closed', () => { win = null; });

  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 32, height: 32, quality: 'best' }));
  tray.on('click', open);
  server.on('changed', update);
  await update();
  await win.loadFile(path.join(__dirname, 'index.html'));
  server.start();
}
