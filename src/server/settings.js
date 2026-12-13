'use strict';
// What the window and the headless server share, so a folder picked in one is used by the other.
// Free of Electron, because the headless server runs on plain Node.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { detectVariant } = require('../main/variant');

const REPO = path.join(__dirname, '..', '..');
const variant = process.env.ASTERISM_VARIANT ?? require('../../package.json').asterismVariant ?? detectVariant(REPO) ?? null;
const NAME = variant ? `Asterism Server #${variant}` : 'Asterism Server';

/** Electron's own settings location, worked out by hand. */
function configHome(platform = process.platform, env = process.env) {
  if (platform === 'win32') return env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  if (platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support');
  return env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
}

const dataDir = process.env.ASTERISM_SERVER_DATA || path.join(configHome(), variant ? `Asterism-Server-issue-${variant}` : 'Asterism-Server');
const file = path.join(dataDir, 'server.json');

/** `root` is the folder for save points. `tray` keeps the server running in the tray without its window. */
function load() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch {}
  return { root: typeof saved.root === 'string' ? saved.root : null, tray: saved.tray === true };
}

function save(patch) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...load(), ...patch }, null, 2));
}

module.exports = { NAME, variant, dataDir, load, save };
