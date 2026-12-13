'use strict';
// Asterism Server: the small app that keeps save points for the other PCs. `npm run server` starts it.

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, dialog, ipcMain, Menu } = require('electron');
const { detectVariant } = require('../main/variant');
const { SyncServer } = require('./sync-server');

const REPO = path.join(__dirname, '..', '..');
const variant = process.env.ASTERISM_VARIANT ?? (app.isPackaged ? require(path.join(REPO, 'package.json')).asterismVariant : detectVariant(REPO)) ?? null;
const NAME = variant ? `Asterism Server #${variant}` : 'Asterism Server';

app.setName(NAME);
if (process.platform === 'win32') app.setAppUserModelId(`dev.local.asterism.server${variant ? `.issue-${variant}` : ''}`);
app.setPath('userData', process.env.ASTERISM_SERVER_DATA || path.join(app.getPath('appData'), variant ? `Asterism-Server-issue-${variant}` : 'Asterism-Server'));

if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(start);

let win = null;
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on('window-all-closed', () => app.quit());

async function start() {
  const file = path.join(app.getPath('userData'), 'server.json');
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const server = new SyncServer({ root: typeof saved.root === 'string' ? saved.root : null });

  const full = async () => ({ ...await server.state(), appName: NAME, version: app.getVersion(), defaultRoot: path.join(app.getPath('home'), 'asterism-sync') });
  const handle = (ch, fn) => ipcMain.handle(ch, (e, ...a) => { if (!e.senderFrame?.url.startsWith('file://')) throw new Error('untrusted sender'); return fn(...a); });
  handle('server:state', full);
  handle('server:pick', async current => {
    const r = await dialog.showOpenDialog(win, { title: 'Folder for save points', properties: ['openDirectory', 'createDirectory'], defaultPath: current || undefined });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('server:root', async root => {
    try { await server.setRoot(String(root)); } catch (e) { return { error: `Can't use that folder: ${e.message}` }; }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ root: server.root }, null, 2));
    return {};
  });

  win = new BrowserWindow({
    width: 600, height: 640, minWidth: 420, minHeight: 420, backgroundColor: '#0b0e12', title: NAME, autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  Menu.setApplicationMenu(null);
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('closed', () => { win = null; });

  server.on('changed', async () => {
    const state = await full();
    console.log(`[server] ${state.state}${state.address ? ` on ${state.address}` : ''}${state.problem ? `: ${state.problem}` : ''}`);
    if (win && !win.isDestroyed()) win.webContents.send('server:changed', state);
  });
  await win.loadFile(path.join(__dirname, 'index.html'));
  server.start();
  app.on('will-quit', () => server.stop());
}
