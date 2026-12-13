'use strict';

const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SaveStore, SyncError } = require('./savepoint');
const { readSession, writeSession } = require('./sessions');
const { INDEX, memoryDir, validNote, readNotes, writeNote, mergeNotes, mergeIndex, blobId } = require('./memory');
const { RemoteServer, readStatus, isServing, PROJECT_ID } = require('./tailscale');

const TICK_MS = 3 * 60000;
const TURN_SETTLE_MS = 1500;   // Claude Code still appends to the transcript just after Stop
const FOCUS_GAP_MS = 60000;
const WAKE_TRIES = 5;
const WAKE_GAP_MS = 3000;
const WAKE_HOLD_MS = 20000;    // a PC that stays offline gets its panes back after this
const HOLDING = new Set(['newer', 'conflict']);

const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'pc';
const folderRef = rel => crypto.createHash('sha1').update(rel).digest('hex').slice(0, 16);
const toPosix = p => p.split(path.sep).join('/');
const sameCode = (a, b) => !!a && !!b && a.code === b.code && a.index === b.index && a.head === b.head && (a.branch || null) === (b.branch || null);
const problem = e => ({ kind: e.kind || 'error', message: e.message || String(e) });

/**
 * A folder's name in save points: its path from the project folder. Only folders inside the project
 * or directly beside it (where worktrees usually go) have one, so a save point can't name any other.
 */
function folderName(root, folder) {
  const rel = toPosix(path.relative(root, folder));
  return rel === '' ? '.' : validFolder(rel) ? rel : null;
}
function validFolder(rel) {
  if (rel === '.') return true;
  if (typeof rel !== 'string' || /[:\\\0]/.test(rel)) return false;
  const parts = rel.split('/');
  const inside = parts[0] === '..' ? parts.slice(1) : parts;
  if (parts[0] === '..' && inside.length !== 1) return false;
  return inside.every(p => p && p !== '.' && p !== '..' && p.toLowerCase() !== '.git');
}

/** Keeps the active project's panes and code in step with its save points on the sync server. */
class SyncManager extends EventEmitter {
  constructor({ store, manager, dir, getEnv, pcName = os.hostname().split('.')[0], makeServer, wakeGapMs = WAKE_GAP_MS }) {
    super();
    Object.assign(this, { store, manager, dir, getEnv, hostName: pcName, wakeGapMs });
    this.makeServer = makeServer || (server => new RemoteServer({ server, getEnv }));
    this.runtimes = new Map();
    this.active = null;
    this.turnTimer = null;
    this.asleep = false;
  }

  start() {
    this.timer = setInterval(() => this.sync(), TICK_MS);
    this.manager.on('hook', (_id, event) => {
      if (event !== 'Stop' && event !== 'SessionEnd') return;
      clearTimeout(this.turnTimer);
      this.turnTimer = setTimeout(() => this.sync(), TURN_SETTLE_MS);
    });
  }

  stop() { clearInterval(this.timer); clearTimeout(this.turnTimer); }

  // ---------- Server and projects ----------

  get config() { return this.store.data.sync; }
  /** What other PCs see this one as. Hostnames can change with the network, so Tailscale's name is offered at setup. */
  get pcName() { return this.config.pcName || this.hostName; }

  async machines() {
    const { self, machines } = await readStatus(await this.getEnv());
    const list = await Promise.all(machines.map(async ({ id, name, ip, online }) => ({ id, name, online, serving: online && await isServing(ip) })));
    return { pcName: this.config.pcName || self.name || this.hostName, machines: list };
  }

  server() {
    if (!this.config.server) throw new SyncError('setup', 'Pick a sync server first.');
    return this.makeServer(this.config.server);
  }

  async connect({ nodeId, name, pcName }) {
    const server = { nodeId, name };
    await this.makeServer(server).connect();
    this.store.update({ sync: { ...this.config, server, pcName: String(pcName || '').trim().slice(0, 40) || this.pcName } });
    this.store.saveNow();
    this.changed();
    this.sync();
    return server;
  }

  async serverProjects() { return this.server().listProjects(); }

  /** Turns sync on for a project, joining the server project `remoteId` or creating a new one. */
  async enable(projectId, remoteId = null) {
    const project = this.store.data.projects[projectId];
    if (!project) throw new SyncError('error', 'No such project.');
    let id = remoteId;
    if (!id) {
      id = `${slug(project.name)}-${crypto.randomBytes(3).toString('hex')}`;
      await this.server().createProject(id, project.name);
    } else if (!PROJECT_ID.test(id)) throw new SyncError('error', `Bad project id "${id}"`);
    this.setProject(projectId, { sync: { id } }, {});
    await this.sync(projectId, { manual: true });
  }

  /** Stops syncing a project on this PC. Its save points stay, here and on the server. */
  disable(projectId) { this.setProject(projectId, { sync: null }, undefined); }

  forget(projectId) {
    const syncState = { ...this.store.data.syncState };
    const syncMemory = { ...this.store.data.syncMemory };
    delete syncState[projectId];
    delete syncMemory[projectId];
    this.store.update({ syncState, syncMemory });
    this.runtimes.delete(projectId);
  }

  setProject(projectId, patch, folders) {
    const { projects, syncState, syncMemory } = this.store.data;
    this.store.update({ projects: { ...projects, [projectId]: { ...projects[projectId], ...patch } }, syncState: { ...syncState, [projectId]: folders }, syncMemory: { ...syncMemory, [projectId]: folders && {} } });
    this.store.saveNow();
    this.runtimes.delete(projectId);
    this.changed();
  }

  // ---------- When to sync ----------

  activate(projectId) {
    if (this.active === projectId) return;
    this.active = projectId;
    this.changed();
    this.sync();
  }

  focus() {
    const rt = this.runtimes.get(this.active);
    if (!rt || Date.now() - rt.checkedAt > FOCUS_GAP_MS) this.sync();
  }

  /** Panes take no input from the moment the PC sleeps until the server has been checked. */
  suspend() { this.asleep = true; this.changed(); }

  async wake() {
    this.asleep = true;
    this.changed();
    const giveUp = setTimeout(() => { this.asleep = false; this.changed(); }, WAKE_HOLD_MS);
    try {
      for (let i = 0; i < WAKE_TRIES && this.asleep; i++) {
        if (i) await new Promise(r => setTimeout(r, this.wakeGapMs));
        await this.sync(this.active, { manual: true });
        const rt = this.runtimes.get(this.active);
        if (!rt || !rt.error || !['offline', 'stopped', 'timeout'].includes(rt.error.kind)) break;
      }
    } finally {
      clearTimeout(giveUp);
      this.asleep = false;
      this.changed();
    }
  }

  /** A pane the user closed on purpose leaves the next save point. Other missing panes are carried over. */
  closed(projectId, sessionId) {
    const st = Object.values(this.store.data.syncState[projectId] || {}).find(f => (f.panes || []).some(p => p.sessionId === sessionId));
    if (!st) return;
    st.closed = [...new Set([...(st.closed || []), sessionId])];
    this.store.scheduleSave();
    this.sync(projectId);
  }

  /** Runs one job at a time per project. */
  enqueue(projectId, job) {
    const rt = this.runtime(projectId);
    const next = rt.queue.then(async () => {
      rt.busy = true;
      this.changed();
      try { return await job(rt); } finally { rt.busy = false; this.changed(); }
    });
    rt.queue = next.catch(() => {});
    return next;
  }

  runtime(projectId) {
    const project = this.store.data.projects[projectId];
    let rt = this.runtimes.get(projectId);
    if (!rt) {
      rt = { queue: Promise.resolve(), waiting: false, busy: false, error: null, checkedAt: 0, folders: new Map(), memory: [], saves: new SaveStore(path.join(this.dir, `${project.sync.id}.git`)) };
      this.runtimes.set(projectId, rt);
    }
    return rt;
  }

  synced(projectId) { return !!(projectId && this.config.server && this.store.data.projects[projectId]?.sync); }

  /** Checks the server, then saves every folder that has nothing newer there. Never throws. */
  sync(projectId = this.active) {
    if (!this.synced(projectId)) return Promise.resolve();
    const rt = this.runtime(projectId);
    if (rt.waiting) return rt.queue;
    rt.waiting = true;
    return this.enqueue(projectId, async () => {
      rt.waiting = false;
      try {
        // A save refused as outdated means another PC saved in between, so look again.
        if (await this.syncOnce(projectId, rt)) await this.syncOnce(projectId, rt);
      } catch (e) {
        rt.error = problem(e);
      }
    }).catch(() => {});
  }

  async fetch(projectId, rt) {
    await rt.saves.init();
    try {
      await rt.saves.fetch(this.server().repo(this.store.data.projects[projectId].sync.id));
      rt.error = null;
      rt.checkedAt = Date.now();
      return true;
    } catch (e) {
      rt.error = problem(e);
      return false;
    }
  }

  async syncOnce(projectId, rt) {
    const online = await this.fetch(projectId, rt);
    const ctx = await this.context(projectId, rt);
    const names = new Set([...ctx.groups.keys(), ...ctx.heads.keys(), ...Object.keys(ctx.states)]);
    const folders = new Map();
    let stale = false;
    for (const rel of names) {
      let info;
      try {
        info = await this.syncFolder(ctx, rel, online);
      } catch (e) {
        if (e.kind === 'stale') stale = true;
        info = { state: e.kind === 'blocked' ? 'blocked' : 'error', message: e.message, sessions: (ctx.groups.get(rel) || []).map(p => p.sessionId) };
      }
      if (info) folders.set(rel, { rel, path: path.join(ctx.root, rel), ...info });
    }
    for (const p of ctx.outside) folders.set(`pane:${p.sessionId}`, { rel: null, path: p.cwd, state: 'unsupported', message: p.why, sessions: [p.sessionId] });
    rt.folders = folders;
    if (online && await this.syncMemories(ctx)) stale = true;
    this.store.saveNow();
    if (online) await rt.saves.gc().catch(() => {});
    return stale;
  }

  /** Where the project's panes and save points are right now. */
  async context(projectId, rt) {
    const project = this.store.data.projects[projectId];
    const states = this.store.data.syncState[projectId] ||= {};
    const top = async dir => {
      if (!fs.existsSync(dir)) return null;
      const out = await rt.saves.git(['rev-parse', '--show-toplevel'], { cwd: dir, ok: [0, 128] });
      return out ? path.normalize(out) : null;
    };
    const root = await top(project.dir) || (fs.existsSync(project.dir) ? fs.realpathSync(project.dir) : path.resolve(project.dir));
    const ctx = { projectId, rt, saves: rt.saves, states, root, groups: new Map(), off: new Set(), outside: [], heads: new Map() };
    for (const p of project.layout?.panes || []) {
      if (p.kind !== 'claude' || !p.sessionId) continue;
      if (p.syncOff) { ctx.off.add(p.sessionId); continue; }
      const folder = await top(p.cwd);
      const rel = folder && folderName(root, folder);
      if (!rel) {
        ctx.outside.push({ ...p, why: folder ? 'This pane\'s repo is outside the project folder, so it can\'t be synced.' : 'This pane\'s folder isn\'t a git repo, so it can\'t be synced.' });
        continue;
      }
      if (!ctx.groups.has(rel)) ctx.groups.set(rel, []);
      ctx.groups.get(rel).push({ sessionId: p.sessionId, name: p.name || null, args: p.args || [], cwd: toPosix(path.relative(folder, fs.realpathSync(p.cwd))) });
    }
    for (const { oid } of await rt.saves.refs('refs/asterism/server/')) {
      const rel = (await rt.saves.read(oid)).meta.folder;
      if (validFolder(rel)) ctx.heads.set(rel, oid);
    }
    return ctx;
  }

  // ---------- One folder ----------

  /** Reads a folder's code and conversations. The caller must `discard` the capture. */
  async look(ctx, rel) {
    const st = ctx.states[rel] || {};
    const remoteOid = ctx.heads.get(rel) || null;
    const remote = remoteOid && remoteOid !== st.tip && remoteOid !== st.base ? await ctx.saves.read(remoteOid) : null;
    const panes = ctx.groups.get(rel) || [];
    const folder = path.join(ctx.root, rel);
    const here = { st, remoteOid, remote, panes, folder, cap: null, sessions: new Map() };
    const ids = new Set([...panes.map(p => p.sessionId), ...(remote && !panes.length ? remote.meta.panes.map(p => p.sessionId) : [])]);
    for (const id of ids) {
      const s = readSession(id);
      if (s) here.sessions.set(id, s);
    }
    here.isRepo = fs.existsSync(path.join(folder, '.git'));
    if (here.isRepo) here.cap = await ctx.saves.capture(folder);
    return here;
  }

  async syncFolder(ctx, rel, online) {
    const here = await this.look(ctx, rel);
    try {
      const { st, remote, panes, cap } = here;
      const closing = this.closing(ctx, st, panes);
      const sessions = panes.map(p => p.sessionId);
      if (!panes.length && !closing.size) {
        if (!remote || !remote.meta.panes.length) return null;
        const mine = cap && (await this.news(ctx, here)).mine;
        return { state: mine ? 'conflict' : 'newer', sessions, ...await this.sides(ctx, here) };
      }
      if (!cap) return null;
      if (remote) {
        const { mine, theirs } = await this.news(ctx, here);
        if (theirs) return { state: mine ? 'conflict' : 'newer', sessions, ...await this.sides(ctx, here) };
        if (mine) await this.save(ctx, rel, here, { over: remote });
        else this.record(ctx, rel, { base: remote.oid, tip: remote.oid, seen: this.seen(here), panes: remote.meta.panes });
      }
      if (await this.needsSave(ctx, rel, here, closing)) await this.save(ctx, rel, here, { closing });
      const now = ctx.states[rel];
      if (!now) return { state: 'empty', sessions };
      if (online) await this.push(ctx, rel);
      return { state: now.base === now.tip ? 'synced' : 'offline', sessions, savedAt: now.savedAt };
    } finally {
      here.cap?.discard();
    }
  }

  /** Sessions of the last save point that the user has since closed or stopped syncing. */
  closing(ctx, st, panes) {
    const live = new Set(panes.map(p => p.sessionId));
    const known = new Set((st.panes || []).map(p => p.sessionId));
    return new Set([...(st.closed || []), ...ctx.off].filter(id => known.has(id) && !live.has(id)));
  }

  seen({ cap, sessions }) {
    return { code: cap.code, index: cap.index, head: cap.head, branch: cap.branch, sessions: Object.fromEntries([...sessions].map(([id, s]) => [id, s.lastUuid])) };
  }

  /** Whether each side has work the other lacks, judged by content so clocks don't matter. */
  async news(ctx, { st, remote, cap, sessions }) {
    const { saves } = ctx;
    await saves.adopt(cap);
    const base = st.base ? await saves.read(st.base) : null;
    const within = async (a, b) => a.clean && await saves.isAncestor(a.head, b.head);
    let mine = !sameCode(cap, remote) && !(st.baseSeen && sameCode(cap, st.baseSeen)) && !await within(cap, remote);
    let theirs = !sameCode(cap, remote) && !(base && sameCode(remote, base)) && !await within(remote, cap);
    const theirPanes = new Map(remote.meta.panes.map(p => [p.sessionId, p]));
    for (const [id, s] of sessions) {
      if (mine) break;
      if (st.baseSeen?.sessions[id] === s.lastUuid || !theirPanes.has(id)) continue;
      mine = !await saves.sessionHas(remote.oid, id, s.lastUuid);
    }
    for (const p of remote.meta.panes) {
      if (theirs) break;
      if (base?.meta.panes.some(b => b.sessionId === p.sessionId && b.lastUuid === p.lastUuid)) continue;
      const s = sessions.get(p.sessionId);
      theirs = !s || !s.body.includes(`"${p.lastUuid}"`);
    }
    return { mine, theirs };
  }

  /** What to show about each version when the user has to choose. */
  async sides(ctx, { st, remote, cap, sessions, folder }) {
    const base = st.base ? await ctx.saves.read(st.base) : null;
    const treeOf = async head => ({ head, code: await ctx.saves.git(['rev-parse', `${head}^{tree}`]) });
    const describe = async side => ctx.saves.changes(base || await treeOf(side.head), side).catch(() => ({ files: 0, commits: 0 }));
    const prompts = [...sessions.values()].map(s => s.lastPrompt).filter(Boolean);
    let local = null;
    if (cap) {
      await ctx.saves.adopt(cap);
      local = { ...await describe(cap), branch: cap.branch, prompt: prompts[0] || null, at: st.savedAt || null };
    }
    return {
      local,
      exists: fs.existsSync(folder),
      remote: {
        oid: remote.oid, pc: remote.meta.pc.name, at: remote.meta.at, branch: remote.branch, ...await describe(remote),
        prompt: remote.meta.panes.map(p => p.lastPrompt).find(Boolean) || null,
        panes: remote.meta.panes.map(p => ({ name: p.name, prompt: p.lastPrompt })),
      },
    };
  }

  paneList({ panes, sessions }, carried, closing) {
    const live = panes.filter(p => sessions.has(p.sessionId)).map(p => {
      const { lastUuid, lastPrompt } = sessions.get(p.sessionId);
      return { ...p, lastUuid, lastPrompt };
    });
    const skip = new Set([...live.map(p => p.sessionId), ...closing]);
    return { live, rest: carried.filter(p => !skip.has(p.sessionId)) };
  }

  async needsSave(ctx, rel, here, closing) {
    const st = ctx.states[rel];
    const { live, rest } = this.paneList(here, st?.panes || [], closing);
    if (!st?.tip) return live.length > 0;
    const now = this.seen(here);
    if (!sameCode(now, st.tipSeen)) return true;
    const key = list => JSON.stringify([...list].sort((a, b) => a.sessionId.localeCompare(b.sessionId)));
    return key([...live, ...rest]) !== key(st.panes);
  }

  /** Commits a save point on top of the last one, or on top of `over`, which it then replaces. */
  async save(ctx, rel, here, { over = null, closing = new Set(), carry = true } = {}) {
    const st = ctx.states[rel] || {};
    const from = over ? { oid: over.oid, panes: over.meta.panes } : { oid: st.tip, panes: st.panes || [] };
    const { live, rest } = this.paneList(here, carry ? from.panes : [], closing);
    const panes = [...live, ...rest];
    const at = Date.now();
    const oid = await ctx.saves.commit(here.cap, {
      parents: over ? [over.oid, st.tip !== st.base ? st.tip : null] : [st.tip],
      meta: { folder: rel, path: here.folder, worktreeOf: await this.mainFolder(ctx, here.folder), pc: { id: this.config.pcId, name: this.pcName }, at, panes },
      sessions: live.map(p => here.sessions.get(p.sessionId)),
      carry: rest.map(p => ({ save: from.oid, id: p.sessionId })),
    });
    await ctx.saves.setRef(`refs/asterism/tips/${folderRef(rel)}`, oid);
    ctx.states[rel] = { ...st, tip: oid, tipSeen: this.seen(here), panes, savedAt: at, closed: [] };
    if (over) Object.assign(ctx.states[rel], { base: over.oid, baseSeen: null });
    this.store.scheduleSave();
    return oid;
  }

  record(ctx, rel, { base, tip, seen, panes }) {
    ctx.states[rel] = { base, baseSeen: seen, tip, tipSeen: seen, panes, savedAt: Date.now(), closed: [] };
    this.store.scheduleSave();
  }

  async push(ctx, rel) {
    const st = ctx.states[rel];
    const remote = this.server().repo(this.store.data.projects[ctx.projectId].sync.id);
    if (st.tip === st.base && ctx.heads.get(rel) === st.tip) return;
    try {
      await ctx.saves.push(remote, st.tip, `folders/${folderRef(rel)}`);
    } catch (e) {
      if (e.kind === 'stale' || e.kind === 'git') throw e;
      ctx.rt.error = problem(e);
      return;
    }
    Object.assign(st, { base: st.tip, baseSeen: st.tipSeen });
    ctx.heads.set(rel, st.tip);
    await ctx.saves.setRef(`refs/asterism/server/${folderRef(rel)}`, st.tip);
    await this.pushKept(ctx, remote).catch(() => {});
  }

  /** Versions that weren't picked. They go to the server too, so either PC can restore them. */
  async pushKept(ctx, remote) {
    for (const { name, oid } of await ctx.saves.refs('refs/asterism/kept/')) {
      if (await ctx.saves.ref(`refs/asterism/kept-sent/${oid}`)) continue;
      await ctx.saves.push(remote, oid, name.replace('refs/asterism/', ''));
      await ctx.saves.setRef(`refs/asterism/kept-sent/${oid}`, oid);
    }
  }

  /** The path of a folder's main repo: the folder itself, unless it is a worktree. */
  async mainPath(ctx, folder) {
    return path.normalize((await ctx.saves.git(['worktree', 'list', '--porcelain'], { cwd: folder })).split('\n')[0].replace(/^worktree /, ''));
  }

  async mainFolder(ctx, folder) {
    const rel = folderName(ctx.root, await this.mainPath(ctx, folder));
    return rel === folderName(ctx.root, folder) ? null : rel;
  }

  // ---------- Claude's memory ----------

  /** Claude's memory folder for each repo the project's panes use, by the repo's name in save points. */
  async memoryDirs(ctx) {
    const dirs = new Map();
    for (const rel of new Set(['.', ...ctx.groups.keys()])) {
      const folder = path.join(ctx.root, rel);
      if (!fs.existsSync(path.join(folder, '.git'))) continue;
      const main = await this.mainPath(ctx, folder);
      dirs.set(folderName(ctx.root, main) || rel, memoryDir(main));
    }
    return dirs;
  }

  /** Brings every repo's notes in step. True when another PC saved in between, so it should run again. */
  async syncMemories(ctx) {
    const list = [];
    let stale = false;
    for (const [repo, dir] of await this.memoryDirs(ctx)) {
      try {
        list.push({ repo, ...await this.syncMemory(ctx, repo, dir) });
      } catch (e) {
        if (e.kind === 'stale') stale = true;
        list.push({ repo, notes: 0, asking: [], message: e.message });
      }
    }
    ctx.rt.memory = list;
    return stale;
  }

  /**
   * Combines this PC's notes with the server's. A note edited on both PCs stays as it is here, and the
   * other version stays on the server, until the user picks one. What was combined is recorded last, so
   * being interrupted only means doing it again.
   */
  async syncMemory(ctx, repo, dir) {
    const { saves } = ctx;
    const states = (this.store.data.syncMemory ||= {})[ctx.projectId] ||= {};
    const st = states[repo] || {};
    const local = readNotes(dir);
    const mine = new Map([...local].map(([name, n]) => [name, n.blob]));
    const head = await saves.ref(`refs/asterism/server-memory/${folderRef(repo)}`);
    if (!head && !mine.size) return { notes: 0, asking: [] };
    const remote = head ? await saves.readNotes(head) : { notes: new Map(), meta: null };
    const theirs = new Map([...remote.notes].filter(([name]) => validNote(name)));
    // A folder that moved or was emptied has lost its notes. That must not remove them everywhere.
    const known = st.base && st.dir === dir && mine.size > 0;
    const base = known ? (await saves.readNotes(st.base)).notes : new Map();
    const was = st.asking || {};
    const { merged, clashes, index } = mergeNotes(base, mine, theirs, new Set(Object.keys(was)));

    const bodies = new Map([...local.values()].map(n => [n.blob, n.body]));
    const load = async blob => { if (!bodies.has(blob)) bodies.set(blob, await saves.readBlob(blob)); return bodies.get(blob); };
    if (index) {
      const text = async blob => (blob ? (await load(blob)).toString('utf8') : '');
      const body = Buffer.from(mergeIndex(await text(base.get(INDEX)), await text(mine.get(INDEX)), await text(theirs.get(INDEX))));
      bodies.set(blobId(body), body);
      merged.set(INDEX, blobId(body));
    }
    const same = (a, b) => a.size === b.size && [...a].every(([name, blob]) => b.get(name) === blob);
    let oid = head;
    if (!head || !same(merged, theirs)) {
      const had = new Set(theirs.values());
      for (const blob of new Set(merged.values())) if (!had.has(blob)) await saves.putBlob(bodies.get(blob));
      oid = await this.saveMemory(ctx, repo, merged, [head]);
    }
    const held = new Set(clashes);
    for (const name of new Set([...mine.keys(), ...merged.keys()])) {
      if (held.has(name) || mine.get(name) === merged.get(name)) continue;
      // Claude may have written it since. The next run sees that as an edit.
      if (readNotes(dir).get(name)?.blob !== mine.get(name)) throw new SyncError('stale', 'Claude is writing to its memory.');
      writeNote(dir, name, merged.has(name) ? await load(merged.get(name)) : null);
    }
    const asking = Object.fromEntries(clashes.map(name => [name, theirs.get(name) === was[name]?.blob ? was[name] : { blob: theirs.get(name), pc: remote.meta.pc.name }]));
    states[repo] = { base: oid, dir, asking };
    this.store.scheduleSave();
    return {
      notes: merged.size,
      asking: await Promise.all(clashes.map(async note => ({ note, ...asking[note], mine: local.get(note).body.toString('utf8'), theirs: (await load(theirs.get(note))).toString('utf8') }))),
    };
  }

  async saveMemory(ctx, repo, notes, parents) {
    const oid = await ctx.saves.commitNotes(notes, { parents, meta: { repo, pc: { id: this.config.pcId, name: this.pcName }, at: Date.now() } });
    const name = folderRef(repo);
    await ctx.saves.push(this.server().repo(this.store.data.projects[ctx.projectId].sync.id), oid, `memory/${name}`);
    await ctx.saves.setRef(`refs/asterism/server-memory/${name}`, oid);
    return oid;
  }

  /** Acts on the user's choice for a note edited on both PCs: 'remote' or 'local'. `blob` is the other version they were shown. */
  resolveNote(projectId, repo, note, choice, blob) {
    return this.enqueue(projectId, async rt => {
      if (!await this.fetch(projectId, rt)) throw new SyncError(rt.error.kind, rt.error.message);
      const ctx = await this.context(projectId, rt);
      const st = this.store.data.syncMemory[projectId]?.[repo];
      const dir = (await this.memoryDirs(ctx)).get(repo);
      const head = await rt.saves.ref(`refs/asterism/server-memory/${folderRef(repo)}`);
      const { notes } = head ? await rt.saves.readNotes(head) : { notes: new Map() };
      if (!dir || st?.asking?.[note]?.blob !== blob || notes.get(note) !== blob) throw new SyncError('stale', 'That note changed again. Look at both versions, then choose.');
      const here = readNotes(dir).get(note);
      if (choice === 'remote') {
        // Saved first, so the server's history still has the version that wasn't picked.
        if (here) {
          const mine = await rt.saves.putBlob(here.body);
          const kept = await this.saveMemory(ctx, repo, new Map(notes).set(note, mine), [head]);
          await this.saveMemory(ctx, repo, notes, [kept]);
        }
        writeNote(dir, note, await rt.saves.readBlob(blob));
      } else if (choice !== 'local') throw new SyncError('error', `Unknown choice "${choice}"`);
      delete st.asking[note];
      this.store.saveNow();
    }).finally(() => this.sync(projectId));
  }

  // ---------- Choosing a version ----------

  /**
   * Acts on the user's choice for a folder: 'remote', 'local' or 'both'. `oid` is the version they
   * were shown. Resolves the panes to open, with the open pane each one replaces.
   */
  resolve(projectId, rel, choice, oid) {
    return this.enqueue(projectId, async rt => {
      await this.fetch(projectId, rt);
      const ctx = await this.context(projectId, rt);
      if (ctx.heads.get(rel) !== oid) return { open: [], error: 'The other PC saved again. Look at the new version, then choose.' };
      const remote = await rt.saves.read(oid);
      let res;
      try {
        if (choice === 'remote') {
          res = await this.load(ctx, rel, remote, { adopt: true });
          // Claude reads its memory as it starts, so a folder just set up needs it before its panes open.
          await this.syncMemories(await this.context(projectId, rt)).catch(() => {});
        }
        else if (choice === 'local') res = await this.keepLocal(ctx, rel, remote);
        else if (choice === 'both') res = await this.keepBoth(ctx, rel, remote);
        else throw new SyncError('error', `Unknown choice "${choice}"`);
      } catch (e) {
        return { open: [], error: e.message };
      }
      if (!res.error) rt.folders.set(rel, { rel, path: path.join(ctx.root, rel), state: ctx.states[rel]?.base === ctx.states[rel]?.tip ? 'synced' : 'offline', sessions: (remote.meta.panes || []).map(p => p.sessionId), savedAt: Date.now() });
      this.store.saveNow();
      return res;
    }).finally(() => this.sync(projectId));
  }

  async keepLocal(ctx, rel, remote, opts) {
    const here = await this.look(ctx, rel);
    try {
      if (!here.cap) throw new SyncError('blocked', 'There is no version on this PC to keep.');
      await this.save(ctx, rel, here, { over: remote, ...opts });
      await this.push(ctx, rel);
      return { open: [] };
    } finally {
      here.cap?.discard();
    }
  }

  /** Puts a save point into its folder, after keeping any local work it would replace. */
  async load(ctx, rel, save, { adopt = false } = {}) {
    const folder = path.join(ctx.root, rel);
    if (!fs.existsSync(path.join(folder, '.git'))) {
      const main = validFolder(save.meta.worktreeOf) ? path.join(ctx.root, save.meta.worktreeOf) : null;
      await ctx.saves.createFolder(folder, save, { mainRepo: main && fs.existsSync(path.join(main, '.git')) ? main : null });
    }
    const wanted = save.meta.panes;
    const open = wanted.map(p => this.opening(folder, save, p));
    const live = this.manager.list().filter(p => p.kind === 'claude' && wanted.some(w => w.sessionId === p.sessionId));
    const running = new Map(live.map(p => [p.sessionId, { replace: p.id, name: p.autoName ? null : p.name, args: p.args, cwd: p.startCwd || p.cwd, resume: p.sessionId }]));
    await Promise.all(live.map(p => this.manager.stop(p.id)));
    const here = await this.look(ctx, rel).catch(e => ({ failed: e }));
    try {
      if (here.failed) throw here.failed;
      const ids = wanted.map(p => p.sessionId);
      for (const id of ids) if (!here.sessions.has(id)) { const s = readSession(id); if (s) here.sessions.set(id, s); }
      const st = ctx.states[rel];
      await ctx.saves.adopt(here.cap);
      const unsaved = st?.tipSeen
        ? !sameCode(here.cap, st.tipSeen) || [...here.sessions].some(([id, s]) => st.tipSeen.sessions[id] !== s.lastUuid)
        : here.sessions.size > 0 || !here.cap.clean || !await ctx.saves.isAncestor(here.cap.head, save.head);
      if (unsaved || (adopt && st?.tip && st.tip !== st.base)) await this.keep(ctx, rel, here, save);
      await ctx.saves.restore(save, folder, here.cap);
      for (const p of wanted) writeSession(await ctx.saves.session(save.oid, p.sessionId), path.join(folder, p.cwd));
      if (adopt) {
        const after = await this.look(ctx, rel);
        after.cap.discard();
        const sessions = new Map(wanted.map(p => [p.sessionId, { lastUuid: p.lastUuid }]));
        this.record(ctx, rel, { base: save.oid, tip: save.oid, seen: this.seen({ cap: after.cap, sessions }), panes: wanted });
      }
      return { open: open.map(o => ({ ...o, replace: running.get(o.resume)?.replace || null })) };
    } catch (e) {
      return { open: [...running.values()].map(p => ({ kind: 'claude', ...p })), error: e.message };
    } finally {
      here.cap?.discard();
    }
  }

  opening(folder, save, p) {
    if (!validFolder(p.cwd || '.') || p.cwd.startsWith('..')) throw new SyncError('blocked', 'The save point names a folder outside its repo.');
    const moved = save.meta.path !== folder ? save.meta.path : null;
    return { kind: 'claude', replace: null, name: p.name || null, args: (p.args || []).map(String), cwd: path.join(folder, p.cwd), resume: p.sessionId, movedFrom: moved };
  }

  /** Commits this PC's version beside the save points, where the history can restore it from. */
  async keep(ctx, rel, here, replacing) {
    const st = ctx.states[rel] || {};
    const panes = replacing.meta.panes.filter(p => here.sessions.has(p.sessionId)).map(p => {
      const { lastUuid, lastPrompt } = here.sessions.get(p.sessionId);
      return { ...p, lastUuid, lastPrompt };
    });
    const at = Date.now();
    const oid = await ctx.saves.commit(here.cap, {
      parents: [st.tip],
      meta: { folder: rel, path: here.folder, pc: { id: this.config.pcId, name: this.pcName }, at, panes },
      sessions: panes.map(p => here.sessions.get(p.sessionId)),
    });
    await ctx.saves.setRef(`refs/asterism/kept/${folderRef(rel)}/${at}-${slug(this.pcName)}`, oid);
  }

  /** Opens the other version in a worktree of its own, with copies of its conversations. */
  async keepBoth(ctx, rel, remote) {
    const folder = path.join(ctx.root, rel);
    if (!fs.existsSync(path.join(folder, '.git'))) throw new SyncError('blocked', 'There is no version on this PC to keep.');
    const tag = slug(remote.meta.pc.name);
    const stem = rel === '.' ? `../${path.basename(ctx.root)}` : rel;
    const free = async (make, taken) => { for (let n = 1; ; n++) { const c = make(n === 1 ? tag : `${tag}-${n}`); if (!await taken(c)) return c; } };
    const newRel = await free(t => `${stem}-${t}`, r => fs.existsSync(path.join(ctx.root, r)) || ctx.heads.has(r));
    const branch = await free(t => `${remote.branch || 'work'}-${t}`, b => ctx.saves.git(['rev-parse', '-q', '--verify', `refs/heads/${b}`], { cwd: folder, ok: [0, 1] }));
    const target = path.join(ctx.root, newRel);
    await ctx.saves.createFolder(target, remote, { mainRepo: folder });
    const cap = await ctx.saves.capture(target);
    try { await ctx.saves.restore(remote, target, cap, { branch }); } finally { cap.discard(); }
    const open = [];
    for (const p of remote.meta.panes) {
      const id = crypto.randomUUID();
      writeSession(await ctx.saves.session(remote.oid, p.sessionId, { as: id }), path.join(target, p.cwd));
      open.push(this.opening(target, remote, { ...p, sessionId: id }));
    }
    await this.keepLocal(ctx, rel, remote, { carry: false });
    return { open, folder: target, branch };
  }

  // ---------- History ----------

  async history(projectId, rel) {
    const { saves } = this.runtime(projectId);
    const st = (this.store.data.syncState[projectId] || {})[rel];
    const tip = st?.tip || await saves.ref(`refs/asterism/server/${folderRef(rel)}`);
    const line = tip ? await saves.history(tip) : [];
    const kept = [];
    for (const { oid } of await saves.refs(`refs/asterism/kept/${folderRef(rel)}/`)) kept.push({ ...await saves.read(oid), kept: true });
    return [...line, ...kept].sort((a, b) => b.meta.at - a.meta.at).map(s => ({
      oid: s.oid, at: s.meta.at, pc: s.meta.pc.name, branch: s.branch, kept: !!s.kept, current: s.oid === st?.tip,
      prompt: s.meta.panes.map(p => p.lastPrompt).find(Boolean) || null, panes: s.meta.panes.length,
    }));
  }

  /** Brings back an earlier save point. The next save goes on top of the current one, so both stay in the history. */
  async restore(projectId, rel, oid) {
    await this.sync(projectId);
    return this.enqueue(projectId, async rt => {
      if (HOLDING.has(rt.folders.get(rel)?.state)) return { open: [], error: 'Another PC has newer work. Choose a version first.' };
      if (!(await this.history(projectId, rel)).some(h => h.oid === oid)) return { open: [], error: 'That save point is gone.' };
      try { return await this.load(await this.context(projectId, rt), rel, await rt.saves.read(oid)); } catch (e) { return { open: [], error: e.message }; }
    }).finally(() => this.sync(projectId));
  }

  // ---------- State for the window ----------

  /** Panes that must not take input: their conversation may be out of date. */
  isHeld(paneId) {
    if (!this.synced(this.active)) return false;
    const sid = this.manager.get(paneId)?.status.sessionId;
    if (!sid) return false;
    const folder = this.folderOf(sid);
    return !!folder && (this.asleep || HOLDING.has(folder.state));
  }

  folderOf(sessionId) {
    for (const f of this.runtimes.get(this.active)?.folders.values() || []) if (f.sessions?.includes(sessionId)) return f;
    return null;
  }

  state() {
    const rt = this.runtimes.get(this.active);
    const on = this.synced(this.active);
    return {
      pc: this.pcName,
      server: this.config.server,
      project: this.active,
      on,
      busy: !!(on && rt?.busy),
      checking: on && this.asleep,
      error: on && rt ? rt.error : null,
      checkedAt: on && rt ? rt.checkedAt : 0,
      folders: on && rt ? [...rt.folders.values()] : [],
      memory: on && rt ? rt.memory : [],
    };
  }

  changed() { this.emit('state', this.state()); }
}

module.exports = { SyncManager, folderName, validFolder };
