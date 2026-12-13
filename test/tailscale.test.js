'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { TailscaleServer, parseStatus, sshError, remotePath, readStatus } = require('../src/main/tailscale');
const { SaveStore } = require('../src/main/savepoint');
const { hasGit, sh, tmpDir, makeRepo } = require('./sync-helpers');

const posixTest = hasGit && process.platform !== 'win32' ? test : test.skip;
const peer = (ID, name, extra = {}) => ({ ID, HostName: name, DNSName: `${name}.tail1.ts.net.`, OS: 'linux', Online: true, TailscaleIPs: ['100.64.0.2', 'fd7a::2'], ...extra });
const status = (extra = {}) => JSON.stringify({ BackendState: 'Running', Peer: { k1: peer('n1', 'server'), k2: peer('n2', 'attic', { Online: false }) }, ...extra });

/** Puts the stand-in tailscale and ssh on the PATH. */
function fakeNet(t, json = status(), env = {}) {
  const dir = tmpDir(t);
  const file = path.join(dir, 'status.json');
  fs.writeFileSync(file, json);
  const full = { ...process.env, ASTERISM_FAKE_TAILSCALE: file, PATH: `${path.join(__dirname, 'fake-bin')}:${process.env.PATH}`, ...env };
  return { dir, file, make: server => new TailscaleServer({ server: { nodeId: 'n1', name: 'server', user: 'me', ...server }, stateDir: path.join(dir, 'state dir'), getEnv: async () => full }), env: full };
}

test('machines come from the status, online first, with their IPv4 address', () => {
  assert.deepEqual(parseStatus(status()).machines.map(m => [m.id, m.name, m.online, m.ip]), [['n1', 'server', true, '100.64.0.2'], ['n2', 'attic', false, '100.64.0.2']]);
});

test('this PC is named as on the tailnet', () => {
  assert.equal(parseStatus(status({ Self: peer('n0', 'laptop', { HostName: 'changes.with.the.isp' }) })).self, 'laptop');
});

test('a signed-out or stopped Tailscale is named', () => {
  assert.throws(() => parseStatus(status({ BackendState: 'NeedsLogin' })), { kind: 'signedout' });
  assert.throws(() => parseStatus(status({ BackendState: 'Stopped' })), { kind: 'stopped' });
});

test('ssh failures are sorted by what fixes them', () => {
  const srv = { name: 's' };
  const win = { name: 's', os: 'windows' };
  assert.equal(sshError('# To authenticate, visit: https://login.tailscale.com/a/1', srv).kind, 'check');
  assert.equal(sshError('me@100.64.0.2: Permission denied (publickey).', srv).kind, 'denied');
  assert.equal(sshError('Host key verification failed.', srv).kind, 'hostkey');
  assert.equal(sshError('ssh: connect to host 100.64.0.2 port 22: Connection timed out', srv).kind, 'offline');
  assert.match(sshError('Permission denied (publickey).', srv).message, /tailscale set --ssh/);
  assert.match(sshError('Permission denied (publickey).', win).message, /authorized keys/);
  assert.match(sshError('connect to host 100.64.0.2 port 22: Connection refused', win).message, /sshd/);
  assert.match(sshError("'sh' is not recognized as an internal or external command", win).message, /bash\.exe/);
  assert.equal(sshError('something else', srv), null);
});

test('a home path expands on the server and everything else is quoted', () => {
  assert.equal(remotePath('~/a b'), `"$HOME"/'a b'`);
  assert.equal(remotePath('/srv/x; rm'), `'/srv/x; rm'`);
});

test('a missing Tailscale is reported', async () => {
  await assert.rejects(readStatus({ PATH: '/nonexistent', Path: '/nonexistent', ProgramFiles: '/nonexistent' }), { kind: 'missing' });
});

posixTest('connect, create, list, push and fetch work through ssh', async t => {
  const net = fakeNet(t);
  const root = await net.make({ root: path.join(net.dir, "it's a root") }).connect();
  const server = net.make({ root });
  await server.createProject('acme-1', "Luke's `acme`");
  assert.deepEqual(await server.listProjects(), [{ id: 'acme-1', name: "Luke's `acme`" }]);
  assert.equal(fs.statSync(root).mode & 0o077, 0);

  const repo = makeRepo(path.join(net.dir, 'repo'));
  const store = new SaveStore(path.join(net.dir, 'store'));
  await store.init();
  const cap = await store.capture(repo);
  const oid = await store.commit(cap, { parents: [], meta: { pc: { name: 'x' }, panes: [] }, sessions: [] });
  cap.discard();
  await store.push(server.repo('acme-1'), oid, 'folders/x');
  await store.fetch(server.repo('acme-1'));
  assert.equal(await store.ref('refs/asterism/server/x'), oid);
  assert.equal(sh(path.join(root, 'acme-1.git'), 'rev-parse', 'refs/asterism/folders/x'), oid);
  await assert.rejects(store.fetch(server.repo('nope')), { kind: 'gone' });
  assert.throws(() => server.repo('../x'), { kind: 'server' });
});

posixTest('a browser check, an offline server and a bad user are caught', async t => {
  const check = fakeNet(t, status(), { ASTERISM_FAKE_SSH_ERROR: '# To authenticate, visit: https://login.tailscale.com/a/1' });
  const t0 = Date.now();
  await assert.rejects(check.make({ root: '/x' }).connect(), { kind: 'check' });
  const store = new SaveStore(path.join(check.dir, 'store'));
  await store.init();
  await assert.rejects(store.fetch(check.make({ root: '/x' }).repo('acme-1')), { kind: 'check' });
  assert.ok(Date.now() - t0 < 5000);
  await assert.rejects(fakeNet(t).make({ nodeId: 'n2', name: 'attic', root: '/x' }).connect(), { kind: 'offline' });
  await assert.rejects(fakeNet(t).make({ nodeId: 'n9', root: '/x' }).connect(), { kind: 'gone' });
  await assert.rejects(fakeNet(t).make({ user: '-oProxyCommand=x', root: '/x' }).connect(), { kind: 'denied' });
});
