'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { rootArg } = require('../src/server/headless');
const { isServing } = require('../src/main/tailscale');
const { hasGit, tmpDir } = require('./sync-helpers');

const PORT = 40000 + (process.pid % 20000);
process.env.ASTERISM_SYNC_PORT = String(PORT);
// The stand-in Tailscale CLI is a POSIX script.
const netTest = hasGit && process.platform !== 'win32' ? test : test.skip;

test('the folder comes after --root', () => {
  assert.equal(rootArg(['--headless']), null);
  assert.equal(rootArg(['--headless', '--root', '/srv/a b']), path.resolve('/srv/a b'));
  assert.equal(rootArg(['--root=saves']), path.resolve('saves'));
  assert.throws(() => rootArg(['--root']), /needs a folder/);
  assert.throws(() => rootArg(['--root', '--headless']), /needs a folder/);
});

function run(dir, args) {
  const env = { ...process.env, ASTERISM_VARIANT: '', ASTERISM_SERVER_DATA: path.join(dir, 'data'), ASTERISM_FAKE_TAILSCALE: path.join(dir, 'status.json'), PATH: `${path.join(__dirname, 'fake-bin')}:${process.env.PATH}` };
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server', 'headless.js'), ...args], { env });
  child.log = '';
  child.stdout.on('data', d => { child.log += d; });
  child.stderr.on('data', d => { child.log += d; });
  child.done = new Promise(r => child.on('close', r));
  return child;
}
const until = async fn => { for (let i = 0; i < 400; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 25)); } assert.fail('timed out'); };

netTest('headless asks for a folder, waits for Tailscale, serves, and stops when told', async t => {
  const dir = tmpDir(t);
  const status = s => fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(s));
  status({ BackendState: 'Stopped' });
  const none = run(dir, []);
  assert.equal(await none.done, 1);
  assert.match(none.log, /Choose a folder/);

  const root = path.join(dir, 'saves');
  const first = run(dir, ['--root', root]);
  t.after(() => first.kill('SIGKILL'));
  await until(() => /Waiting\. Tailscale is not connected/.test(first.log));
  first.kill('SIGTERM');
  assert.equal(await first.done, 0);

  status({ BackendState: 'Running', Self: { ID: 'me', UserID: 1, DNSName: 'box.t.ts.net.', TailscaleIPs: ['127.0.0.1'] }, Peer: { a: { ID: 'n1', UserID: 1, DNSName: 'laptop.t.ts.net.', Online: true, TailscaleIPs: ['127.0.0.1'] } } });
  const again = run(dir, []);
  t.after(() => again.kill('SIGKILL'));
  await until(() => /Ready for your PCs, as box/.test(again.log));
  assert.ok(again.log.includes(root));
  assert.equal(await isServing('127.0.0.1'), true);
  await until(() => /laptop connected/.test(again.log));
  again.kill('SIGINT');
  assert.equal(await again.done, 0);
  assert.equal(await isServing('127.0.0.1'), false);
});
