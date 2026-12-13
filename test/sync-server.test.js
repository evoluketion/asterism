'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { SyncServer } = require('../src/server/sync-server');
const { RemoteServer, isServing, parseStatus, HEADER } = require('../src/main/tailscale');
const { SaveStore } = require('../src/main/savepoint');
const { hasGit, sh, tmpDir, makeRepo, put } = require('./sync-helpers');

const PORT = 20000 + (process.pid % 20000);
process.env.ASTERISM_SYNC_PORT = String(PORT);
const gitTest = hasGit ? test : test.skip;
// The client reads Tailscale's status through the stand-in CLI, which is a POSIX script.
const netTest = hasGit && process.platform !== 'win32' ? test : test.skip;

const tailnet = (peer = {}, self = {}) => JSON.stringify({
  BackendState: 'Running',
  Self: { ID: 'me', UserID: 1, DNSName: 'server.t.ts.net.', TailscaleIPs: ['127.0.0.1'], ...self },
  Peer: { a: { ID: 'n1', UserID: 1, DNSName: 'laptop.t.ts.net.', Online: true, TailscaleIPs: ['127.0.0.1'], ...peer } },
});

async function serve(t, { json = tailnet(), root } = {}) {
  const dir = tmpDir(t);
  const net = { json };
  const server = new SyncServer({ root: root === undefined ? path.join(dir, "it's a root") : root, checkMs: 20, getStatus: async () => parseStatus(net.json) });
  if (server.root) fs.mkdirSync(server.root);
  t.after(() => server.stop());
  await server.start();
  return { dir, net, server };
}

function client(dir, json = tailnet(), server = {}) {
  const file = path.join(dir, 'status.json');
  fs.writeFileSync(file, json);
  const env = { ...process.env, ASTERISM_FAKE_TAILSCALE: file, PATH: `${path.join(__dirname, 'fake-bin')}:${process.env.PATH}` };
  process.env.ASTERISM_FAKE_TAILSCALE = file;
  return new RemoteServer({ server: { nodeId: 'n1', name: 'server', ...server }, getEnv: async () => env });
}

function get(headers = {}, { method = 'GET', url = '/hello' } = {}) {
  return new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port: PORT, method, path: url, headers, agent: false }, res => {
      let body = '';
      res.on('data', d => { body += d; }).on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject).end();
  });
}

const until = async fn => { for (let i = 0; i < 200; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 20)); } assert.fail('timed out'); };

async function save(store, folder, parents = []) {
  const cap = await store.capture(folder);
  const oid = await store.commit(cap, { parents, meta: { pc: { name: 'x' }, panes: [] }, sessions: [] });
  cap.discard();
  return oid;
}

gitTest('it waits for a folder and for Tailscale, and closes when Tailscale drops', async t => {
  const off = JSON.stringify({ BackendState: 'Stopped' });
  const { dir, net, server } = await serve(t, { json: off, root: null });
  assert.equal((await server.state()).state, 'setup');
  await server.setRoot(path.join(dir, 'root'));
  const s = await server.state();
  assert.equal(s.state, 'waiting');
  assert.match(s.problem, /not connected/);
  assert.equal(await isServing('127.0.0.1'), false);
  net.json = tailnet();
  await until(async () => (await server.state()).state === 'running');
  assert.equal(await isServing('127.0.0.1'), true);
  net.json = off;
  await until(async () => (await server.state()).state === 'waiting');
  assert.equal(await isServing('127.0.0.1'), false);
  await assert.rejects(server.setRoot('relative'), /full path/);
});

gitTest('only Asterism on your own machines is answered', async t => {
  const { net, server } = await serve(t);
  const ok = { [HEADER]: '1' };
  assert.equal((await get(ok)).status, 200);
  assert.equal((await get()).status, 403);
  assert.equal((await get({ ...ok, origin: 'https://example.com' })).status, 403);
  assert.equal((await get({ ...ok, host: 'evil.example' })).status, 403);
  for (const [json, why] of [
    [tailnet({ UserID: 2 }), /someone else/],
    [tailnet({ Tags: ['tag:ci'] }), /someone else/],
    [tailnet({ TailscaleIPs: ['100.64.0.9'] }), /not on the tailnet/],
    [tailnet({}, { Tags: ['tag:server'] }), /tagged machine/],
  ]) {
    net.json = json;
    await server.check();
    const r = await get(ok);
    assert.equal(r.status, 403);
    assert.match(r.body, why);
  }
});

gitTest('a request can only reach a project in the folder', async t => {
  const { dir, server } = await serve(t);
  const ok = { [HEADER]: '1' };
  sh(dir, 'init', '-q', '--bare', 'outside.git');
  for (const url of ['/git/../outside.git/info/refs?service=git-upload-pack', '/git/..%2Foutside.git/info/refs?service=git-upload-pack', '/git/nope.git/info/refs?service=git-upload-pack', '/git/a.git/config', '/']) {
    assert.equal((await get(ok, { url })).status, 404, url);
  }
  await server.createProject('a', 'A');
  assert.equal((await get(ok, { url: '/git/a.git/info/refs?service=git-upload-archive' })).status, 400);
});

netTest('connect, create, list, push and fetch work', async t => {
  const { dir, server } = await serve(t);
  const c = client(dir);
  assert.equal((await c.connect()).name, 'server');
  await c.createProject('acme-1', "Luke's `acme`");
  await assert.rejects(c.createProject('acme-1', 'again'), { kind: 'server' });
  const [p] = await c.listProjects();
  assert.deepEqual([p.id, p.name, p.savedAt], ['acme-1', "Luke's `acme`", null]);

  const repo = makeRepo(path.join(dir, 'repo'));
  // Larger than git's post buffer, so the push is sent in chunks.
  fs.writeFileSync(path.join(repo, 'big.bin'), require('crypto').randomBytes(3 * 1024 * 1024));
  const store = new SaveStore(path.join(dir, 'store'));
  await store.init();
  const first = await save(store, repo);
  await store.push(c.repo('acme-1'), first, 'folders/x');
  assert.equal(sh(path.join(server.root, 'acme-1.git'), 'rev-parse', 'refs/asterism/folders/x'), first);
  assert.ok((await c.listProjects())[0].savedAt > 0);

  const other = new SaveStore(path.join(dir, 'other'));
  await other.init();
  await other.fetch(c.repo('acme-1'));
  assert.equal(await other.ref('refs/asterism/server/x'), first);
  await assert.rejects(store.fetch(c.repo('nope')), { kind: 'gone' });
  assert.throws(() => c.repo('../x'), { kind: 'server' });

  put(repo, 'a.txt', 'one\n');
  const mine = await save(store, repo, [first]);
  put(repo, 'a.txt', 'two\n');
  const theirs = await save(store, repo, [first]);
  await store.push(c.repo('acme-1'), mine, 'folders/x');
  await assert.rejects(store.push(c.repo('acme-1'), theirs, 'folders/x'));
  assert.equal(sh(path.join(server.root, 'acme-1.git'), 'rev-parse', 'refs/asterism/folders/x'), mine);
});

netTest('a proxy set on the PC is not used', async t => {
  const { dir } = await serve(t);
  const keep = process.env.http_proxy;
  process.env.http_proxy = 'http://127.0.0.1:9';
  t.after(() => { if (keep === undefined) delete process.env.http_proxy; else process.env.http_proxy = keep; });
  const c = client(dir);
  await c.createProject('p', 'P');
  const store = new SaveStore(path.join(dir, 'store'));
  await store.init();
  await store.fetch(c.repo('p'));
});

netTest('a closed, offline, missing or foreign server is named', async t => {
  const { dir, net, server } = await serve(t);
  await assert.rejects(client(dir, tailnet({ Online: false })).connect(), { kind: 'offline' });
  await assert.rejects(client(dir, tailnet(), { nodeId: 'n9' }).connect(), { kind: 'gone' });
  const c = client(dir);
  const store = new SaveStore(path.join(dir, 'store'));
  await store.init();
  await c.createProject('p', 'P');
  net.json = tailnet({ UserID: 2 });
  await server.check();
  await assert.rejects(c.connect(), { kind: 'denied' });
  await assert.rejects(store.fetch(c.repo('p')), { kind: 'denied' });
  await server.stop();
  await assert.rejects(c.connect(), { kind: 'offline', message: /isn't answering/ });
  await assert.rejects(store.fetch(c.repo('p')), { kind: 'offline' });
});
