'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { SyncManager, folderName, validFolder } = require('../src/main/sync');
const { SyncError } = require('../src/main/savepoint');
const { findTranscript } = require('../src/main/sessions');
const { memoryDir, mergeNotes, mergeIndex, validNote } = require('../src/main/memory');
const { hasGit, sh, tmpDir, put, get, makeRepo, makeMess, statusOf, line } = require('./sync-helpers');

const gitTest = hasGit ? test : test.skip;
const SID = '11111111-1111-4111-8111-111111111111';
const SID2 = '22222222-2222-4222-8222-222222222222';

/** One PC: its own Claude folder, app state and panes, with a server both PCs share. */
class Pc {
  constructor(name, root, net) {
    Object.assign(this, { name, root: path.join(root, name), net });
    this.claude = path.join(this.root, 'claude');
    this.repo = path.join(this.root, 'work', 'app');
    fs.mkdirSync(path.join(this.claude, 'projects'), { recursive: true });
    this.store = {
      data: { sync: { pcId: name, server: { nodeId: 'n', name: 'server' } }, syncState: {}, projects: { p: { id: 'p', name: 'app', dir: this.repo, layout: { panes: [] } } } },
      update(patch) { Object.assign(this.data, patch); }, saveNow() {}, scheduleSave() {},
    };
    this.live = new Map();
    this.stopped = [];
    this.seq = 0;
    const self = this;
    this.manager = Object.assign(new EventEmitter(), {
      list: () => [...self.live.values()],
      get: id => self.live.has(id) ? { status: { sessionId: self.live.get(id).sessionId } } : undefined,
      stop: async id => { self.stopped.push(id); self.live.delete(id); },
    });
    this.sync = new SyncManager({ store: this.store, manager: this.manager, dir: path.join(this.root, 'sync'), getEnv: async () => ({}), pcName: name, makeServer: () => this.server(), wakeGapMs: 1 });
    this.sync.active = 'p';
  }

  server() {
    const { net } = this;
    const up = () => { if (net.down) throw new SyncError('offline', 'server is offline.'); };
    return {
      createProject: async id => { up(); fs.mkdirSync(path.join(net.dir, `${id}.git`)); sh(path.join(net.dir, `${id}.git`), 'init', '-q', '--bare'); net.id = id; },
      repo: id => ({ url: path.join(net.dir, `${id}.git`), git: async fn => { up(); if (net.before) { const f = net.before; net.before = null; await f(); } return fn({}); } }),
    };
  }

  get panes() { return this.store.data.projects.p.layout.panes; }
  set panes(list) { this.store.data.projects.p.layout = { panes: list }; }

  open(sessionId, extra = {}) {
    const id = `${this.name}${++this.seq}`;
    this.live.set(id, { id, kind: 'claude', sessionId, name: 'x', autoName: true, args: [], cwd: this.repo, startCwd: this.repo });
    this.panes = [...this.panes.filter(p => p.sessionId !== sessionId), { kind: 'claude', sessionId, name: null, args: [], cwd: this.repo, ...extra }];
    return id;
  }

  /** What the window does with the panes a choice gives back. */
  apply(res) {
    assert.equal(res.error, undefined);
    for (const o of res.open) this.open(o.resume, { name: o.name, args: o.args, cwd: o.cwd });
    return res;
  }

  say(sessionId, uuid, text) {
    const file = findTranscript(sessionId) || path.join(this.claude, 'projects', '-first', `${sessionId}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, line('user', uuid, text));
  }
  heard(sessionId) { return fs.readFileSync(findTranscript(sessionId), 'utf8'); }

  get memory() { return path.join(this.claude, 'projects', path.basename(path.dirname(memoryDir(this.repo))), 'memory'); }
  note(name, text) { put(this.memory, name, text); }
  notes() { return Object.fromEntries(fs.readdirSync(this.memory).sort().map(f => [f, get(this.memory, f)])); }
  asking() { return this.sync.state().memory.flatMap(m => m.asking.map(a => ({ ...a, repo: m.repo }))); }

  async run() { await this.sync.sync('p'); return this.folder(); }
  folder(rel = '.') { return this.sync.state().folders.find(f => f.rel === rel); }
  choose(choice, rel = '.') { return this.sync.resolve('p', rel, choice, this.folder(rel).remote.oid); }
}

/** A laptop with work under way and a desktop joined to the same server project. */
async function twoPcs(t) {
  const root = tmpDir(t);
  const net = { dir: path.join(root, 'server'), down: false };
  fs.mkdirSync(net.dir);
  const prev = process.env.CLAUDE_CONFIG_DIR;
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev; });
  const use = pc => { process.env.CLAUDE_CONFIG_DIR = pc.claude; return pc; };
  const laptop = new Pc('laptop', root, net);
  const desktop = new Pc('desktop', root, net);
  makeRepo(laptop.repo);
  fs.mkdirSync(path.dirname(desktop.repo), { recursive: true });
  sh(root, 'clone', '-q', laptop.repo, desktop.repo);

  use(laptop);
  makeMess(laptop.repo);
  laptop.say(SID, 'u1', 'fix the diff overlay');
  laptop.paneId = laptop.open(SID);
  await laptop.sync.enable('p');
  assert.equal(laptop.folder().state, 'synced', JSON.stringify(laptop.sync.state()));
  use(desktop);
  await desktop.sync.enable('p', net.id);
  return { root, net, laptop, desktop, use };
}

/** The desktop picks the work up, continues it and saves. */
async function continueOnDesktop({ desktop, use }) {
  use(desktop);
  desktop.apply(await desktop.choose('remote'));
  desktop.say(SID, 'u2', 'add tests');
  put(desktop.repo, 'a.txt', 'desktop work\n');
  assert.equal((await desktop.run()).state, 'synced');
}

test('only folders in or beside the project have a name', () => {
  assert.equal(folderName('/w/app', '/w/app'), '.');
  assert.equal(folderName('/w/app', '/w/app/sub/x'), 'sub/x');
  assert.equal(folderName('/w/app', '/w/app-2'), '../app-2');
  assert.equal(folderName('/w/app', '/w/a/b'), null);
  assert.equal(folderName('/w/app', '/'), null);
  for (const bad of ['../../x', '/etc', 'a/../../b', '..', '', 'C:/x', 'a\\b', '.git', 'a/.git/hooks', '../.git', null]) assert.equal(validFolder(bad), false, String(bad));
});

gitTest('sleep the laptop, work on the desktop, wake the laptop: it just updates', async t => {
  const pcs = await twoPcs(t);
  const { laptop, desktop, use } = pcs;
  assert.equal(desktop.folder().state, 'newer');
  assert.equal(desktop.folder().remote.pc, 'laptop');
  assert.equal(desktop.folder().remote.prompt, 'fix the diff overlay');
  await continueOnDesktop(pcs);
  assert.match(desktop.heard(SID), /fix the diff overlay[^]*add tests/);

  use(laptop);
  laptop.sync.suspend();
  assert.equal(laptop.sync.isHeld(laptop.paneId), true);
  await laptop.sync.wake();
  assert.equal(laptop.folder().state, 'newer');
  assert.equal(laptop.sync.isHeld(laptop.paneId), true);
  const res = laptop.apply(await laptop.choose('remote'));
  assert.deepEqual(laptop.stopped, [laptop.paneId]);
  assert.equal(res.open[0].replace, laptop.paneId);
  assert.equal(get(laptop.repo, 'a.txt'), 'desktop work\n');
  assert.match(laptop.heard(SID), /add tests/);
  assert.equal(statusOf(laptop.repo), statusOf(desktop.repo));
  assert.equal((await laptop.run()).state, 'synced');
  assert.equal(laptop.sync.isHeld([...laptop.live.keys()][0]), false);
  // Nothing was lost, so nothing needed keeping.
  assert.equal((await laptop.sync.history('p', '.')).filter(h => h.kept).length, 0);
});

gitTest('an idle check does not make new save points', async t => {
  const { laptop, use } = await twoPcs(t);
  use(laptop);
  const before = laptop.store.data.syncState.p['.'].tip;
  fs.appendFileSync(findTranscript(SID), '{"type":"last-prompt"}\n');
  await laptop.run();
  await laptop.run();
  assert.equal(laptop.store.data.syncState.p['.'].tip, before);
});

gitTest('work on both PCs asks, and the version not picked can be restored', async t => {
  const pcs = await twoPcs(t);
  const { laptop, use } = pcs;
  await continueOnDesktop(pcs);
  use(laptop);
  put(laptop.repo, 'b.txt', 'laptop work\n');
  laptop.say(SID, 'u3', 'laptop prompt');
  await laptop.run();
  const f = laptop.folder();
  assert.equal(f.state, 'conflict');
  assert.equal(f.local.prompt, 'laptop prompt');
  assert.equal(f.remote.prompt, 'add tests');
  assert.deepEqual([f.local.files, f.remote.files], [1, 1]);

  laptop.apply(await laptop.choose('remote'));
  assert.equal(get(laptop.repo, 'a.txt'), 'desktop work\n');
  assert.doesNotMatch(laptop.heard(SID), /laptop prompt/);
  await laptop.run();
  const kept = (await laptop.sync.history('p', '.')).find(h => h.kept);
  assert.equal(kept.prompt, 'laptop prompt');

  laptop.apply(await laptop.sync.restore('p', '.', kept.oid));
  assert.equal(get(laptop.repo, 'b.txt'), 'laptop work\n');
  assert.match(laptop.heard(SID), /laptop prompt/);
  assert.equal((await laptop.run()).state, 'synced');
});

gitTest('keeping this PC\'s version replaces the other, which stays in the history', async t => {
  const pcs = await twoPcs(t);
  const { laptop, desktop, use } = pcs;
  await continueOnDesktop(pcs);
  use(laptop);
  put(laptop.repo, 'b.txt', 'laptop work\n');
  await laptop.run();
  laptop.apply(await laptop.choose('local'));
  assert.deepEqual(laptop.stopped, []);
  assert.equal((await laptop.run()).state, 'synced');
  assert.ok((await laptop.sync.history('p', '.')).some(h => h.pc === 'desktop' && h.prompt === 'add tests'));
  use(desktop);
  await desktop.run();
  assert.equal(desktop.folder().state, 'newer');
});

gitTest('keeping both opens the other version in its own worktree and conversation', async t => {
  const pcs = await twoPcs(t);
  const { laptop, use } = pcs;
  await continueOnDesktop(pcs);
  use(laptop);
  put(laptop.repo, 'b.txt', 'laptop work\n');
  laptop.say(SID, 'u3', 'laptop prompt');
  await laptop.run();
  const res = laptop.apply(await laptop.choose('both'));
  const wt = `${laptop.repo}-desktop`;
  assert.equal(res.open[0].cwd, wt);
  assert.equal(get(wt, 'a.txt'), 'desktop work\n');
  assert.equal(get(laptop.repo, 'b.txt'), 'laptop work\n');
  assert.equal(sh(wt, 'branch', '--show-current'), 'feat/x-desktop');
  assert.notEqual(res.open[0].resume, SID);
  assert.match(laptop.heard(res.open[0].resume), /add tests/);
  assert.match(laptop.heard(SID), /laptop prompt/);
  await laptop.run();
  assert.deepEqual(laptop.sync.state().folders.map(f => [f.rel, f.state]).sort(), [['.', 'synced'], ['../app-desktop', 'synced']].sort());
});

gitTest('offline saves are kept and sent later', async t => {
  const { net, laptop, desktop, use } = await twoPcs(t);
  use(laptop);
  net.down = true;
  put(laptop.repo, 'a.txt', 'offline 1\n');
  assert.equal((await laptop.run()).state, 'offline');
  put(laptop.repo, 'a.txt', 'offline 2\n');
  assert.equal((await laptop.run()).state, 'offline');
  assert.equal(laptop.sync.state().error.kind, 'offline');
  assert.equal(laptop.sync.isHeld(laptop.paneId), false);
  net.down = false;
  assert.equal((await laptop.run()).state, 'synced');
  assert.equal((await laptop.run()).state, 'synced');
  use(desktop);
  await desktop.run();
  desktop.apply(await desktop.choose('remote'));
  assert.equal(get(desktop.repo, 'a.txt'), 'offline 2\n');
});

gitTest('a save that loses the race looks again instead of overwriting', async t => {
  const pcs = await twoPcs(t);
  const { net, laptop, desktop, use } = pcs;
  use(desktop);
  desktop.apply(await desktop.choose('remote'));
  await desktop.run();
  use(laptop);
  put(laptop.repo, 'a.txt', 'laptop\n');
  // The desktop's save lands between the laptop's check and its push.
  const fetch = laptop.sync.fetch.bind(laptop.sync);
  let raced = false;
  laptop.sync.fetch = async (...a) => {
    const r = await fetch(...a);
    if (!raced) { raced = true; put(desktop.repo, 'a.txt', 'desktop\n'); use(desktop); assert.equal((await desktop.run()).state, 'synced'); use(laptop); }
    return r;
  };
  assert.equal((await laptop.run()).state, 'conflict');
  assert.equal(net.down, false);
});

gitTest('both PCs pulling the same commits is not a conflict', async t => {
  const { laptop, desktop, use } = await twoPcs(t);
  use(desktop);
  desktop.apply(await desktop.choose('remote'));
  for (const pc of [laptop, desktop]) { use(pc); put(pc.repo, 'a.txt', 'same\n'); await pc.run(); }
  assert.equal(desktop.folder().state, 'synced');
  use(laptop);
  assert.equal((await laptop.run()).state, 'synced');
});

gitTest('closed and switched-off panes leave the save points, missing ones are carried over', async t => {
  const { laptop, use } = await twoPcs(t);
  use(laptop);
  laptop.say(SID2, 'v1', 'second');
  laptop.open(SID2);
  await laptop.run();
  const ids = () => laptop.store.data.syncState.p['.'].panes.map(p => p.sessionId).sort();
  assert.deepEqual(ids(), [SID, SID2]);
  laptop.panes = laptop.panes.filter(p => p.sessionId === SID);
  put(laptop.repo, 'a.txt', 'more\n');
  await laptop.run();
  assert.deepEqual(ids(), [SID, SID2]);
  laptop.sync.closed('p', SID2);
  await laptop.run();
  assert.deepEqual(ids(), [SID]);
  laptop.panes = laptop.panes.map(p => ({ ...p, syncOff: true }));
  await laptop.run();
  assert.deepEqual(ids(), []);
});

gitTest('a project with no folder here yet is set up from the server', async t => {
  const { laptop, desktop, use } = await twoPcs(t);
  fs.rmSync(desktop.repo, { recursive: true });
  use(desktop);
  await desktop.run();
  assert.equal(desktop.folder().state, 'newer');
  assert.equal(desktop.folder().exists, false);
  desktop.apply(await desktop.choose('remote'));
  assert.equal(statusOf(desktop.repo), statusOf(laptop.repo));
  assert.equal((await desktop.run()).state, 'synced');
});

gitTest('a worktree beside the project comes back as a worktree', async t => {
  const { laptop, desktop, use } = await twoPcs(t);
  use(laptop);
  const wt = `${laptop.repo}-30`;
  sh(laptop.repo, 'worktree', 'add', '-q', '-b', 'feat/30', wt);
  put(wt, 'wt.txt', 'in worktree\n');
  laptop.say(SID2, 'v1', 'worktree work');
  laptop.open(SID2, { cwd: wt });
  await laptop.run();
  use(desktop);
  await desktop.run();
  const res = await desktop.choose('remote', '../app-30');
  assert.equal(res.error, undefined);
  assert.equal(get(`${desktop.repo}-30`, 'wt.txt'), 'in worktree\n');
  assert.match(sh(desktop.repo, 'worktree', 'list'), /app-30 .*\[feat\/30\]/);
});

gitTest('a blocked load gives the running panes back with their conversation', async t => {
  const pcs = await twoPcs(t);
  const { laptop, desktop, use } = pcs;
  use(desktop);
  desktop.apply(await desktop.choose('remote'));
  put(desktop.repo, '.env', 'from desktop\n');
  sh(desktop.repo, 'add', '-f', '.env');
  desktop.say(SID, 'u2', 'share env');
  await desktop.run();
  use(laptop);
  await laptop.run();
  const res = await laptop.choose('remote');
  assert.match(res.error, /\.env is in the save point/);
  assert.equal(res.open[0].resume, SID);
  assert.equal(res.open[0].replace, laptop.paneId);
  assert.equal(get(laptop.repo, '.env'), 'SECRET=1\n');
  assert.doesNotMatch(laptop.heard(SID), /share env/);
});

gitTest('folders that cannot be synced say so', async t => {
  const { root, laptop, use } = await twoPcs(t);
  use(laptop);
  const plain = path.join(root, 'plain');
  fs.mkdirSync(plain);
  laptop.say(SID2, 'v1', 'x');
  laptop.open(SID2, { cwd: plain });
  await laptop.run();
  const f = laptop.sync.state().folders.find(x => x.state === 'unsupported');
  assert.deepEqual(f.sessions, [SID2]);
  assert.match(f.message, /isn't a git repo/);
});

// ---------- Claude's memory ----------

test('only plain notes can be named by a save point', () => {
  for (const ok of ['MEMORY.md', 'a b.md', 'sub/x.md']) assert.equal(validNote(ok), true, ok);
  for (const bad of ['../x.md', '/x.md', 'a/../x.md', 'x.sh', '.x.md', '.git/x.md', 'a\\b.md', 'C:x.md', 'a//b.md', '']) assert.equal(validNote(bad), false, bad);
});

test('notes are combined one by one', () => {
  const of = o => new Map(Object.entries(o));
  const base = of({ same: '1', mine: '1', theirs: '1', both: '1', gone: '1', goneButEdited: '1' });
  const r = mergeNotes(base, of({ same: '1', mine: '2', theirs: '1', both: '2', goneButEdited: '1', new: '5' }), of({ same: '1', mine: '1', theirs: '3', both: '3', gone: '1', goneButEdited: '4' }));
  assert.deepEqual(Object.fromEntries(r.merged), { same: '1', mine: '2', theirs: '3', both: '3', goneButEdited: '4', new: '5' });
  assert.deepEqual(r.clashes, ['both']);
});

test('an index changed on both PCs keeps both sets of lines, in place', () => {
  const base = '# Work\n- a\n- b\n\n# Home\n- c\n';
  assert.equal(mergeIndex(base, '# Work\n- a\n- mine\n\n# Home\n- c\n', '# Work\r\n- a\r\n- b\r\n\r\n# Home\r\n- c\r\n- theirs\r\n'), '# Work\n- a\n- mine\n\n# Home\n- c\n- theirs\n');
  assert.equal(mergeIndex('', '- a\n- b\n', '- a\n- c\n'), '- a\n- b\n- c\n');
});

/** Both PCs on the same work, with two notes already shared. */
async function sharedNotes(t) {
  const pcs = await twoPcs(t);
  const { laptop, desktop, use } = pcs;
  use(laptop);
  laptop.note('MEMORY.md', '- [A](a.md)\n- [B](b.md)\n');
  laptop.note('a.md', 'a1\n');
  laptop.note('b.md', 'b1\n');
  await laptop.run();
  use(desktop);
  desktop.apply(await desktop.choose('remote'));
  return pcs;
}

gitTest('memory is in place before the panes open, and follows later changes both ways', async t => {
  const { laptop, desktop, use } = await sharedNotes(t);
  assert.notEqual(laptop.memory, desktop.memory);
  assert.deepEqual(Object.keys(desktop.notes()), ['MEMORY.md', 'a.md', 'b.md']);
  assert.equal(desktop.notes()['a.md'], 'a1\n');

  desktop.note('a.md', 'a2\n');
  fs.rmSync(path.join(desktop.memory, 'b.md'));
  desktop.note('MEMORY.md', '- [A](a.md)\n- [D](d.md)\n');
  desktop.note('d.md', 'd\n');
  desktop.note('.lock', 'x');
  await desktop.run();
  use(laptop);
  laptop.note('MEMORY.md', '- [A](a.md)\n- [B](b.md)\n- [L](l.md)\n');
  laptop.note('l.md', 'l\n');
  await laptop.run();
  assert.deepEqual(laptop.asking(), []);
  const want = { 'MEMORY.md': '- [A](a.md)\n- [L](l.md)\n- [D](d.md)\n', 'a.md': 'a2\n', 'd.md': 'd\n', 'l.md': 'l\n' };
  assert.deepEqual(laptop.notes(), want);
  use(desktop);
  await desktop.run();
  assert.deepEqual(desktop.notes(), { '.lock': 'x', ...want });
});

gitTest('a note edited on both PCs asks, and nothing is lost meanwhile', async t => {
  for (const choice of ['local', 'remote']) {
    const { net, laptop, desktop, use } = await sharedNotes(t);
    desktop.note('a.md', 'desktop\n');
    await desktop.run();
    use(laptop);
    laptop.note('a.md', 'laptop\n');
    laptop.note('b.md', 'b2\n');
    await laptop.run();
    await laptop.run();
    const [ask] = laptop.asking();
    assert.deepEqual([ask.note, ask.pc, ask.mine, ask.theirs], ['a.md', 'desktop', 'laptop\n', 'desktop\n']);
    assert.equal(laptop.notes()['a.md'], 'laptop\n');
    use(desktop);
    await desktop.run();
    assert.deepEqual([desktop.notes()['a.md'], desktop.notes()['b.md'], desktop.asking().length], ['desktop\n', 'b2\n', 0]);

    use(laptop);
    await laptop.sync.resolveNote('p', ask.repo, 'a.md', choice, ask.blob);
    await laptop.run();
    assert.deepEqual(laptop.asking(), []);
    use(desktop);
    await desktop.run();
    const won = choice === 'local' ? 'laptop\n' : 'desktop\n';
    assert.deepEqual([laptop.notes()['a.md'], desktop.notes()['a.md']], [won, won]);
    const store = path.join(net.dir, `${net.id}.git`);
    const all = sh(store, 'log', '--all', '-p', '--format=', '--', 'memory/a.md');
    assert.match(all, /\+laptop/);
    assert.match(all, /\+desktop/);
  }
});

gitTest('a choice made on an outdated version is refused', async t => {
  const { laptop, desktop, use } = await sharedNotes(t);
  desktop.note('a.md', 'desktop\n');
  await desktop.run();
  use(laptop);
  laptop.note('a.md', 'laptop\n');
  await laptop.run();
  const [ask] = laptop.asking();
  use(desktop);
  desktop.note('a.md', 'desktop again\n');
  await desktop.run();
  use(laptop);
  await assert.rejects(laptop.sync.resolveNote('p', ask.repo, 'a.md', 'remote', ask.blob), /changed again/);
  await laptop.run();
  assert.equal(laptop.asking()[0].theirs, 'desktop again\n');
  assert.equal(laptop.notes()['a.md'], 'laptop\n');
});

gitTest('a lost memory folder is filled again instead of emptying the other PC', async t => {
  const { laptop, desktop, use } = await sharedNotes(t);
  fs.rmSync(desktop.memory, { recursive: true });
  await desktop.run();
  assert.equal(desktop.notes()['a.md'], 'a1\n');
  use(laptop);
  await laptop.run();
  assert.equal(Object.keys(laptop.notes()).length, 3);
});

gitTest('memory changed offline, or during a lost race, is combined later', async t => {
  const { net, laptop, desktop, use } = await sharedNotes(t);
  net.down = true;
  desktop.note('a.md', 'offline\n');
  await desktop.run();
  net.down = false;
  use(laptop);
  laptop.note('b.md', 'b2\n');
  // The desktop saves between the laptop's look and its push.
  const push = laptop.sync.saveMemory;
  laptop.sync.saveMemory = async function (...args) {
    laptop.sync.saveMemory = push;
    use(desktop);
    await desktop.run();
    use(laptop);
    return push.apply(this, args);
  };
  await laptop.run();
  use(desktop);
  await desktop.run();
  for (const pc of [laptop, desktop]) assert.deepEqual([use(pc).notes()['a.md'], pc.notes()['b.md'], pc.asking().length], ['offline\n', 'b2\n', 0]);
});

gitTest('a worktree shares its main repo\'s memory', async t => {
  const { laptop, use } = await sharedNotes(t);
  use(laptop);
  const tree = `${laptop.repo}-2`;
  sh(laptop.repo, 'worktree', 'add', '-q', '-b', 'two', tree);
  laptop.say(SID2, 'w1', 'other work');
  laptop.open(SID2, { cwd: tree });
  await laptop.run();
  assert.deepEqual(laptop.sync.state().memory.map(m => [m.repo, m.notes]), [['.', 3]]);
  assert.equal(fs.existsSync(memoryDir(tree)), false);
});
