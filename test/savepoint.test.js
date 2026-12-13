'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { SaveStore } = require('../src/main/savepoint');
const { hasGit, sh, tmpDir, put, get, makeRepo, makeMess, statusOf, fingerprint, line } = require('./sync-helpers');

const gitTest = hasGit ? test : test.skip;
const meta = { folder: '.', pc: { id: 'a', name: 'laptop' }, at: 1, panes: [] };
const remoteAt = url => ({ url, git: fn => fn({}) });

async function setup(t) {
  const root = tmpDir(t);
  const server = path.join(root, 'server.git');
  fs.mkdirSync(server);
  sh(server, 'init', '-q', '--bare');
  const laptop = makeRepo(path.join(root, 'laptop'));
  sh(root, 'clone', '-q', laptop, 'desktop');
  const stores = [new SaveStore(path.join(root, 'sa')), new SaveStore(path.join(root, 'sb'))];
  for (const s of stores) await s.init();
  return { root, remote: remoteAt(server), laptop, desktop: path.join(root, 'desktop'), a: stores[0], b: stores[1] };
}

async function save(store, folder, extra = {}) {
  const cap = await store.capture(folder);
  try { return await store.commit(cap, { parents: [], meta, sessions: [], ...extra }); } finally { cap.discard(); }
}

async function load(store, oid, folder, opts) {
  const cap = await store.capture(folder);
  try { await store.restore(await store.read(oid), folder, cap, opts); } finally { cap.discard(); }
}

gitTest('a save point carries every kind of change to another PC and leaves the first repo alone', async t => {
  const { a, b, laptop, desktop, remote } = await setup(t);
  makeMess(laptop);
  const before = fingerprint(laptop);
  const oid = await save(a, laptop);
  assert.equal(fingerprint(laptop), before);

  await a.push(remote, oid, 'folders/x');
  await b.fetch(remote);
  await load(b, await b.ref('refs/asterism/server/x'), desktop);
  assert.equal(statusOf(desktop), statusOf(laptop));
  for (const f of ['a.txt', 'b.txt', 'c.txt', 'new dir/ünïcode file.txt']) assert.equal(get(desktop, f), get(laptop, f));
  assert.equal(sh(desktop, 'rev-parse', 'feat/x'), sh(laptop, 'rev-parse', 'feat/x'));
  assert.equal(sh(desktop, 'diff', '--cached'), sh(laptop, 'diff', '--cached'));
  assert.equal(fs.existsSync(path.join(desktop, '.env')), false);
  assert.equal(sh(desktop, 'for-each-ref', 'refs/asterism'), '');
  sh(desktop, 'fsck', '--full');

  const cap = await b.capture(desktop);
  cap.discard();
  const saved = await b.read(oid);
  assert.deepEqual([cap.code, cap.index, cap.head], [saved.code, saved.index, saved.head]);
});

gitTest('the server refuses a save made from an outdated one', async t => {
  const { a, b, laptop, desktop, remote } = await setup(t);
  const first = await save(a, laptop);
  await a.push(remote, first, 'folders/x');
  await b.fetch(remote);
  put(desktop, 'a.txt', 'desktop\n');
  await b.push(remote, await save(b, desktop, { parents: [first] }), 'folders/x');
  put(laptop, 'a.txt', 'laptop\n');
  const stale = await save(a, laptop, { parents: [first] });
  await assert.rejects(a.push(remote, stale, 'folders/x'), { kind: 'stale' });
});

gitTest('a conversation and its side files survive the trip, and can be copied under a new id', async t => {
  const { root, a, laptop } = await setup(t);
  put(root, 'agent.jsonl', '{"sessionId":"s-1"}\n');
  const body = Buffer.from(line('user', 'u1', 'hi s-1'));
  const oid = await save(a, laptop, { sessions: [{ id: 's-1', body, files: [{ file: path.join(root, 'agent.jsonl'), rel: 'subagents/agent.jsonl' }] }] });
  const same = await a.session(oid, 's-1');
  assert.ok(same.body.equals(body));
  assert.equal(same.files[0].rel, 'subagents/agent.jsonl');
  const copy = await a.session(oid, 's-1', { as: 's-2' });
  assert.match(copy.body.toString(), /hi s-2/);
  assert.match(copy.files[0].body.toString(), /s-2/);
  assert.equal(await a.sessionHas(oid, 's-1', 'u1'), true);
  assert.equal(await a.sessionHas(oid, 's-1', 'u2'), false);

  const next = await save(a, laptop, { parents: [oid], carry: [{ save: oid, id: 's-1' }] });
  assert.ok((await a.session(next, 's-1')).body.equals(body));
  assert.deepEqual((await a.history(next)).map(s => s.oid), [next, oid]);
});

gitTest('loading refuses to lose local work and leaves the folder as it was', async t => {
  const { a, laptop, desktop } = await setup(t);
  makeMess(laptop);
  const oid = await save(a, laptop);

  // The branch has a commit only this PC knows about.
  sh(desktop, 'switch', '-q', '-c', 'feat/x');
  put(desktop, 'mine.txt', 'mine\n');
  sh(desktop, 'add', '.');
  sh(desktop, 'commit', '-q', '-m', 'mine');
  sh(desktop, 'switch', '-q', 'main');
  let before = fingerprint(desktop);
  await assert.rejects(load(a, oid, desktop), { kind: 'blocked', message: /has commits here/ });
  assert.equal(fingerprint(desktop), before);
  sh(desktop, 'branch', '-D', 'feat/x');

  // An ignored file is in the way of a saved one.
  put(desktop, '.git/info/exclude', 'c.txt\n');
  put(desktop, 'c.txt', 'ignored local\n');
  before = statusOf(desktop);
  await assert.rejects(load(a, oid, desktop), { kind: 'blocked' });
  assert.equal(statusOf(desktop), before);
  assert.equal(get(desktop, 'c.txt'), 'ignored local\n');
});

gitTest('a branch open in another worktree is refused', async t => {
  const { root, a, laptop, desktop } = await setup(t);
  makeMess(laptop);
  const oid = await save(a, laptop);
  sh(desktop, 'worktree', 'add', '-q', '-b', 'feat/x', path.join(root, 'wt'));
  await assert.rejects(load(a, oid, desktop), { kind: 'blocked', message: /already open in/ });
});

gitTest('a missing folder is created as a worktree or from scratch', async t => {
  const { root, a, laptop, desktop } = await setup(t);
  makeMess(laptop);
  sh(laptop, 'remote', 'add', 'origin', 'https://example.com/x.git');
  const oid = await save(a, laptop);
  const saved = await a.read(oid);

  const wt = path.join(root, 'desktop-x');
  await a.createFolder(wt, saved, { mainRepo: desktop });
  await load(a, oid, wt, { branch: 'feat/x-laptop' });
  assert.equal(statusOf(wt), statusOf(laptop));
  assert.equal(sh(wt, 'branch', '--show-current'), 'feat/x-laptop');
  assert.equal(sh(desktop, 'branch', '--show-current'), 'main');

  const fresh = path.join(root, 'fresh');
  await a.createFolder(fresh, saved);
  await load(a, oid, fresh);
  assert.equal(statusOf(fresh), statusOf(laptop));
  assert.equal(sh(fresh, 'remote', 'get-url', 'origin'), 'https://example.com/x.git');
  await assert.rejects(a.createFolder(fresh, saved), { kind: 'blocked' });
});

gitTest('states that cannot be saved say why', async t => {
  const { root, a, laptop } = await setup(t);
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  sh(empty, 'init', '-q');
  await assert.rejects(a.capture(empty), { kind: 'blocked', message: /no commits/ });

  sh(laptop, 'switch', '-q', '-c', 'other');
  put(laptop, 'a.txt', 'other\n');
  sh(laptop, 'commit', '-qam', 'other');
  sh(laptop, 'switch', '-q', 'main');
  put(laptop, 'a.txt', 'main\n');
  sh(laptop, 'commit', '-qam', 'main');
  assert.throws(() => sh(laptop, 'merge', 'other'));
  await assert.rejects(a.capture(laptop), { kind: 'blocked', message: /Finish the merge/ });
});

gitTest('a repo nested in the folder is left out', async t => {
  const { a, laptop } = await setup(t);
  makeRepo(path.join(laptop, 'nested'));
  const cap = await a.capture(laptop);
  cap.discard();
  assert.equal(cap.clean, true);
});
