'use strict';
// Asterism Server without a window. Runs through `--headless`, or on plain Node:
//   node src/server/headless.js --root <folder>

const fs = require('fs');
const path = require('path');
const { SyncServer } = require('./sync-server');
const settings = require('./settings');

/** The folder after `--root`, or null without one. */
function rootArg(argv) {
  const i = argv.findIndex(a => a === '--root' || a.startsWith('--root='));
  if (i < 0) return null;
  const value = argv[i] === '--root' ? argv[i + 1] : argv[i].slice('--root='.length);
  if (!value || value.startsWith('--')) throw new Error('--root needs a folder.');
  return path.resolve(value);
}

/** What to log about the server's state. */
function describe(s) {
  if (s.state === 'running') return `Ready for your PCs, as ${s.name} (${s.address}). Saving to ${s.root}`;
  return `Waiting. ${s.problem || 'Checking Tailscale.'}`;
}

/** Starts the server and resolves it. `log` gets a line each time something changes. */
async function runHeadless(argv, { log = console.log } = {}) {
  const asked = rootArg(argv);
  const root = asked || settings.load().root;
  if (!root) throw new Error('Choose a folder for save points: --headless --root <folder>. It is remembered for next time.');
  const server = new SyncServer();
  let last = '';
  const seen = new Set();
  server.on('changed', async () => {
    const s = await server.state();
    for (const { name } of s.clients) if (!seen.has(name)) { seen.add(name); log(`${name} connected`); }
    const line = describe(s);
    if (line !== last && !server.stopped) { last = line; log(line); }
  });
  try { await server.setRoot(root); } catch (e) { throw new Error(`Can't use ${root}: ${e.message}`); }
  if (asked) settings.save({ root });
  await server.start();
  return server;
}

/** Runs until told to stop. On Windows the app has no console, so the log goes to a file as well. */
async function main(argv) {
  const logFile = process.platform === 'win32' ? path.join(settings.dataDir, 'server.log') : null;
  if (logFile) { fs.mkdirSync(settings.dataDir, { recursive: true }); fs.writeFileSync(logFile, ''); }
  const log = text => {
    console.log(text);
    if (logFile) fs.appendFileSync(logFile, `${new Date().toISOString()} ${text}\n`);
  };
  try {
    const server = await runHeadless(argv, { log });
    const stop = () => server.stop().finally(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  } catch (e) {
    log(e.message);
    process.exit(1);
  }
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { main, runHeadless, rootArg };
