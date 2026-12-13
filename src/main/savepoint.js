'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { SESSION_ID } = require('./sessions');

const LOCAL_TIMEOUT_MS = 120000;
const NET_TIMEOUT_MS = 10 * 60000;

/** `kind` says how to treat it: 'blocked' waits on the user, 'stale' means the server moved on, and the rest are failures. */
class SyncError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

const IN_PROGRESS = {
  MERGE_HEAD: 'merge', CHERRY_PICK_HEAD: 'cherry-pick', REVERT_HEAD: 'revert', 'rebase-merge': 'rebase', 'rebase-apply': 'rebase',
};

/** Keeps the user's hooks, signing and fsmonitor out of Asterism's own git calls. */
function quietConfig(hooksDir) {
  return ['core.quotepath=off', `core.hooksPath=${hooksDir}`, 'core.fsmonitor=false', 'core.safecrlf=false',
    'advice.addEmbeddedRepo=false', 'push.gpgSign=false', 'push.followTags=false', 'gc.autoDetach=false', 'maintenance.autoDetach=false',
  ].flatMap(c => ['-c', c]);
}

/** Asterism's environment without the caller's git settings, plus `extra`. */
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^GIT_/.test(k)) delete env[k];
  return {
    ...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C',
    GIT_AUTHOR_NAME: 'Asterism', GIT_AUTHOR_EMAIL: 'asterism@localhost',
    GIT_COMMITTER_NAME: 'Asterism', GIT_COMMITTER_EMAIL: 'asterism@localhost',
    ...extra,
  };
}

/** Stops a program and what it started: git leaves its network helper running otherwise. */
function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill()); return; }
  try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill(); }
}

/** Runs a program, resolving { code, out, err }. */
function run(cmd, args, { cwd, env, input, timeoutMs = LOCAL_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    const stop = e => { clearTimeout(timer); killTree(child); reject(e); };
    const timer = setTimeout(() => stop(new SyncError('timeout', `${path.basename(cmd)} took too long`)), timeoutMs);
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => { err = (err + d).slice(-64 * 1024); });
    child.stdin.on('error', () => {});
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, out: Buffer.concat(out), err: err.trim() });
    });
    child.stdin.end(input);
  });
}

/**
 * A project's save points, kept in a bare git repo of Asterism's own. The user's repos are only
 * read when saving, so they never gain refs, objects or conversation data.
 */
class SaveStore {
  constructor(dir) {
    this.dir = dir;
    this.hooks = path.join(dir, 'no-hooks');
  }

  async init() {
    if (fs.existsSync(path.join(this.dir, 'HEAD')) && fs.existsSync(this.hooks)) return;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    await this.git(['init', '-q', '--bare', this.dir], { bare: false });
    fs.mkdirSync(this.hooks, { recursive: true });
    // Lets a user repo fetch a save point's commits by id.
    await this.git(['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  }

  /** Runs git in this store, or in the user's repo when `cwd` is given. Fails unless the exit code is in `ok`. */
  async git(args, { cwd, bare = !cwd, env, ok = [0], text = true, ...opts } = {}) {
    const where = bare ? ['--git-dir', this.dir] : cwd ? ['-C', cwd] : [];
    const r = await run('git', [...quietConfig(this.hooks), ...where, ...args], { env: cleanEnv(env), ...opts })
      .catch(e => { throw e.code === 'ENOENT' ? new SyncError('nogit', 'git is not installed, or not on the PATH.') : e; });
    if (!ok.includes(r.code)) throw new SyncError('git', r.err || `git ${args[0]} failed`);
    return text ? r.out.toString('utf8').trim() : r.out;
  }

  async test(args, opts) {
    try { await this.git(args, opts); return true; } catch (e) { if (e.kind === 'git') return false; throw e; }
  }

  /**
   * Reads a folder's exact state: HEAD, branch, staged tree and working tree. New objects go to a
   * temporary folder; `adopt` copies them into the store and `discard` removes them.
   */
  async capture(folder) {
    const [head, gitDir, objects, index, shallow] = (await this.git(
      ['rev-parse', '--path-format=absolute', '--verify', '-q', 'HEAD'], { cwd: folder, ok: [0, 1] })
      .then(async h => {
        if (!h) throw new SyncError('blocked', 'This repo has no commits yet. Make one to start syncing.');
        const rest = await this.git(['rev-parse', '--path-format=absolute', '--git-dir', '--git-path', 'objects', '--git-path', 'index', '--is-shallow-repository'], { cwd: folder });
        return [h, ...rest.split('\n')];
      }));
    if (shallow === 'true') throw new SyncError('blocked', 'This is a shallow clone. Run "git fetch --unshallow" to sync it.');
    for (const [name, what] of Object.entries(IN_PROGRESS)) {
      if (fs.existsSync(path.join(gitDir, name))) throw new SyncError('blocked', `Finish the ${what} in this folder to sync it.`);
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-save-'));
    const discard = () => fs.rmSync(tmp, { recursive: true, force: true });
    try {
      const env = { GIT_OBJECT_DIRECTORY: path.join(tmp, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: objects };
      fs.mkdirSync(env.GIT_OBJECT_DIRECTORY);
      const copyIndex = name => {
        const file = path.join(tmp, name);
        if (fs.existsSync(index)) fs.copyFileSync(index, file);
        return { ...env, GIT_INDEX_FILE: file };
      };
      const indexTree = await this.git(['write-tree'], { cwd: folder, env: copyIndex('index') });
      const work = copyIndex('work');
      const before = await this.gitlinks(folder, work);
      await this.git(['add', '-A', '--', ':/'], { cwd: folder, env: work });
      // A repo nested in the folder would be recorded as a pointer to a commit the other PC can't get.
      const nested = [...await this.gitlinks(folder, work)].filter(p => !before.has(p));
      if (nested.length) await this.git(['update-index', '--force-remove', '-z', '--stdin'], { cwd: folder, env: work, input: nested.join('\0') + '\0' });
      const codeTree = await this.git(['write-tree'], { cwd: folder, env: work });
      const headTree = await this.git(['rev-parse', 'HEAD^{tree}'], { cwd: folder });
      const branch = await this.git(['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: folder, ok: [0, 1] });
      const origin = await this.git(['config', '--get', 'remote.origin.url'], { cwd: folder, ok: [0, 1] });
      return { folder, env, head, branch: branch || null, origin: origin || null, code: codeTree, index: indexTree, clean: codeTree === headTree && indexTree === headTree, discard };
    } catch (e) {
      discard();
      if (/unmerged|not fully merged|invalid object .* for/i.test(e.message)) throw new SyncError('blocked', 'Resolve the merge conflicts in this folder to sync it.');
      throw e;
    }
  }

  async gitlinks(folder, env) {
    const out = await this.git(['ls-files', '-s', '-z', '--full-name', '--', ':/'], { cwd: folder, env });
    return new Set(out.split('\0').filter(l => l.startsWith('160000 ')).map(l => l.slice(l.indexOf('\t') + 1)));
  }

  /** Copies a capture's commits and files into the store. */
  async adopt(cap) {
    if (cap.adopted) return;
    if (!await this.test(['cat-file', '-e', `${cap.head}^{commit}`])) {
      await this.git(['fetch', '-q', '--no-tags', '--no-write-fetch-head', cap.folder, 'HEAD'], { timeoutMs: NET_TIMEOUT_MS });
      // Held by a ref of its own so a cleanup keeps it until a save point includes it.
      await this.git(['update-ref', 'refs/asterism/heads-seen', cap.head]);
    }
    await this.copyTrees([cap.index, cap.code], cap.head, { cwd: cap.folder, env: cap.env }, {});
    cap.adopted = true;
  }

  async copyTrees(trees, head, from, to) {
    const pack = await this.git(['pack-objects', '-q', '--revs', '--stdout'], { ...from, input: [...trees, `^${head}`, ''].join('\n'), text: false });
    // An empty pack is a 12-byte header and a checksum.
    if (pack.readUInt32BE(8) > 0) await this.git(['unpack-objects', '-q'], { ...to, input: pack });
  }

  /**
   * Commits a save point. `parents` are earlier save points, most relevant first; the folder's HEAD
   * is added last so its unpushed commits travel too. `carry` takes sessions from another save point.
   */
  async commit(cap, { parents, meta, sessions, carry = [] }) {
    await this.adopt(cap);
    const lines = [];
    for (const s of sessions) {
      lines.push(`100644 blob ${await this.putBlob(s.body)}\t${s.id}.jsonl`);
      for (const f of s.files) lines.push(`100644 blob ${await this.putBlob(fs.readFileSync(f.file))}\t${s.id}/${f.rel}`);
    }
    for (const { save, id } of carry) {
      for (const e of await this.sessionEntries(save, id)) lines.push(`100644 blob ${e.blob}\t${e.path}`);
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-index-'));
    try {
      const env = { GIT_INDEX_FILE: path.join(tmp, 'index') };
      if (lines.length) await this.git(['update-index', '--add', '-z', '--index-info'], { env, input: lines.join('\0') + '\0' });
      const sessionsTree = await this.git(['write-tree'], { env });
      const full = { v: 1, ...meta, head: cap.head, branch: cap.branch, origin: cap.origin };
      const metaBlob = await this.putBlob(Buffer.from(JSON.stringify(full, null, 2)));
      const top = await this.git(['mktree'], {
        input: [`040000 tree ${cap.code}\tcode`, `040000 tree ${cap.index}\tindex`, `100644 blob ${metaBlob}\tmeta.json`, `040000 tree ${sessionsTree}\tsessions`, ''].join('\n'),
      });
      const all = [...new Set([...parents.filter(Boolean), cap.head])];
      return await this.git(['commit-tree', top, ...all.flatMap(p => ['-p', p])], { input: `Save point from ${meta.pc.name}\n` });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  /** Commits Claude's notes about a repo, a name → blob map. */
  async commitNotes(notes, { parents, meta }) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-index-'));
    try {
      const env = { GIT_INDEX_FILE: path.join(tmp, 'index') };
      const lines = [...notes].map(([name, blob]) => `100644 blob ${blob}\t${name}`);
      if (lines.length) await this.git(['update-index', '--add', '-z', '--index-info'], { env, input: lines.join('\0') + '\0' });
      const tree = await this.git(['write-tree'], { env });
      const metaBlob = await this.putBlob(Buffer.from(JSON.stringify({ v: 1, ...meta }, null, 2)));
      const top = await this.git(['mktree'], { input: `040000 tree ${tree}\tmemory\n100644 blob ${metaBlob}\tmeta.json\n` });
      return await this.git(['commit-tree', top, ...parents.filter(Boolean).flatMap(p => ['-p', p])], { input: `Memory from ${meta.pc.name}\n` });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  /** The notes in a commit made by `commitNotes`. */
  async readNotes(oid) {
    const meta = JSON.parse(await this.git(['cat-file', 'blob', `${oid}:meta.json`]));
    const out = await this.git(['ls-tree', '-r', '-z', `${oid}:memory`]);
    const notes = new Map(out.split('\0').filter(Boolean).map(l => [l.slice(l.indexOf('\t') + 1), l.slice(0, l.indexOf('\t')).split(' ')[2]]));
    return { oid, meta, notes };
  }

  readBlob(blob) { return this.git(['cat-file', 'blob', blob], { text: false }); }

  putBlob(buf) { return this.git(['hash-object', '-w', '--no-filters', '--stdin'], { input: buf }); }

  async read(oid) {
    const meta = JSON.parse(await this.git(['cat-file', 'blob', `${oid}:meta.json`]));
    const [code, index, headTree] = (await this.git(['rev-parse', `${oid}:code`, `${oid}:index`, `${meta.head}^{tree}`])).split('\n');
    return { oid, meta, code, index, head: meta.head, branch: meta.branch, clean: code === headTree && index === headTree };
  }

  async sessionEntries(oid, id) {
    if (!SESSION_ID.test(id)) throw new SyncError('git', `Bad session id "${id}"`);
    const out = await this.git(['ls-tree', '-r', '-z', `${oid}:sessions`]);
    return out.split('\0').filter(Boolean).map(l => {
      const tab = l.indexOf('\t');
      return { blob: l.slice(0, tab).split(' ')[2], path: l.slice(tab + 1) };
    }).filter(e => e.path === `${id}.jsonl` || e.path.startsWith(`${id}/`));
  }

  /** A conversation out of a save point, ready for `writeSession`. `as` gives the copy a new session id. */
  async session(oid, id, { as = id } = {}) {
    const entries = await this.sessionEntries(oid, id);
    const rename = buf => (as === id ? buf : Buffer.from(buf.toString('utf8').replaceAll(id, as)));
    const main = entries.find(e => e.path === `${id}.jsonl`);
    if (!main) throw new SyncError('git', 'The save point has no conversation for this pane.');
    const load = async e => rename(await this.git(['cat-file', 'blob', e.blob], { text: false }));
    const files = [];
    for (const e of entries) if (e !== main) files.push({ rel: e.path.slice(id.length + 1), body: await load(e) });
    return { id: as, body: await load(main), files };
  }

  async sessionHas(oid, id, uuid) {
    if (!uuid) return false;
    const main = (await this.sessionEntries(oid, id)).find(e => e.path === `${id}.jsonl`);
    return !!main && (await this.git(['cat-file', 'blob', main.blob], { text: false })).includes(`"${uuid}"`);
  }

  isAncestor(a, b) { return this.test(['merge-base', '--is-ancestor', a, b]); }

  /** How much `to` changed since `from`, both { code, head }. */
  async changes(from, to) {
    const files = (await this.git(['diff-tree', '-r', '--name-only', '-z', from.code, to.code])).split('\0').filter(Boolean).length;
    const commits = Number(await this.git(['rev-list', '--count', to.head, `^${from.head}`]));
    return { files, commits };
  }

  /**
   * Puts a save point's code into `folder`, whose current state is `cap`. Checks come first and the
   * index is put back on failure, so a refusal leaves the folder as it was. `branch` overrides the
   * save point's branch name.
   */
  async restore(save, folder, cap, { branch = save.branch } = {}) {
    await this.adopt(cap);
    if (branch) await this.checkBranch(folder, branch, save, cap);
    await this.checkInTheWay(folder, cap, save);
    if (!await this.test(['cat-file', '-e', `${save.head}^{commit}`], { cwd: folder })) {
      await this.git(['fetch', '-q', '--no-tags', '--no-write-fetch-head', this.dir, save.head], { cwd: folder, timeoutMs: NET_TIMEOUT_MS });
    }
    // Staged files must exist in the user's repo. Other files are only read from the store while checking out.
    await this.copyTrees([save.index], save.head, {}, { cwd: folder });
    const index = await this.git(['rev-parse', '--path-format=absolute', '--git-path', 'index'], { cwd: folder });
    const backup = fs.existsSync(index) ? fs.readFileSync(index) : null;
    const env = { GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(this.dir, 'objects') };
    try {
      await this.git(['read-tree', cap.code], { cwd: folder, env });
      await this.git(['update-index', '-q', '--refresh'], { cwd: folder, env, ok: [0, 1] });
      await this.git(['read-tree', '-m', '-u', cap.code, save.code], { cwd: folder, env });
    } catch (e) {
      if (backup) fs.writeFileSync(index, backup);
      throw new SyncError('blocked', `Could not put the code in place: ${e.message}`);
    }
    if (branch) {
      await this.git(['update-ref', '-m', 'asterism: continue from another PC', `refs/heads/${branch}`, save.head], { cwd: folder });
      await this.git(['symbolic-ref', '-m', 'asterism: continue from another PC', 'HEAD', `refs/heads/${branch}`], { cwd: folder });
    } else {
      await this.git(['update-ref', '--no-deref', '-m', 'asterism: continue from another PC', 'HEAD', save.head], { cwd: folder });
    }
    await this.git(['read-tree', save.index], { cwd: folder });
    await this.git(['update-index', '-q', '--refresh'], { cwd: folder, ok: [0, 1] });
  }

  /** Refuses to move a branch that is open in another worktree, or that has commits only this PC knows about. */
  async checkBranch(folder, branch, save, cap) {
    if (!await this.test(['check-ref-format', `refs/heads/${branch}`])) throw new SyncError('blocked', `Bad branch name "${branch}".`);
    if (cap.branch === branch) return;
    const trees = (await this.git(['worktree', 'list', '--porcelain'], { cwd: folder })).split(/\n\n/);
    const other = trees.find(t => t.split('\n').includes(`branch refs/heads/${branch}`));
    if (other) throw new SyncError('blocked', `Branch ${branch} is already open in ${other.split('\n')[0].replace(/^worktree /, '')}.`);
    const local = await this.git(['rev-parse', '-q', '--verify', `refs/heads/${branch}`], { cwd: folder, ok: [0, 1] });
    if (!local) return;
    const known = await this.test(['cat-file', '-e', `${local}^{commit}`]) && await this.isAncestor(local, save.head);
    if (!known) throw new SyncError('blocked', `Branch ${branch} has commits here that the save point doesn't. Push or rename it first, or keep both.`);
  }

  /**
   * Refuses when a file the save point adds already exists here. Such a file is ignored by git on this
   * PC, so it isn't in any save point, and checking out would overwrite it.
   */
  async checkInTheWay(folder, cap, save) {
    const out = (await this.git(['diff-tree', '-r', '--no-renames', '--name-status', '-z', cap.code, save.code])).split('\0');
    const added = [];
    // Compared without case, so a file renamed only by case isn't in its own way on Windows.
    const replaced = new Set();
    for (let i = 0; i + 1 < out.length; i += 2) {
      if (out[i] === 'A') added.push(out[i + 1]); else replaced.add(out[i + 1].toLowerCase());
    }
    for (const file of added) {
      const parts = file.split('/');
      for (let n = 1; n <= parts.length; n++) {
        const rel = parts.slice(0, n).join('/');
        let stat;
        try { stat = fs.lstatSync(path.join(folder, rel)); } catch { break; }
        const ok = replaced.has(rel.toLowerCase()) || (n < parts.length && stat.isDirectory());
        if (!ok) throw new SyncError('blocked', `${rel} is in the save point, but this PC has its own copy that git ignores. Move or rename it first.`);
      }
    }
  }

  /** Creates `folder` for a save point: as a worktree of `mainRepo` when given, else as a new clone. */
  async createFolder(folder, save, { mainRepo = null } = {}) {
    if (fs.existsSync(folder) && fs.readdirSync(folder).length) throw new SyncError('blocked', `${folder} already exists and isn't a git repo.`);
    const bring = cwd => this.git(['fetch', '-q', '--no-tags', '--no-write-fetch-head', this.dir, save.head], { cwd, timeoutMs: NET_TIMEOUT_MS });
    if (mainRepo) {
      await bring(mainRepo);
      await this.git(['worktree', 'add', '-q', '--detach', folder, save.head], { cwd: mainRepo });
      return;
    }
    fs.mkdirSync(folder, { recursive: true });
    await this.git(['init', '-q', folder], { bare: false });
    if (save.meta.origin) await this.git(['remote', 'add', '--', 'origin', save.meta.origin], { cwd: folder });
    await bring(folder);
    await this.git(['update-ref', '--no-deref', 'HEAD', save.head], { cwd: folder });
    await this.git(['reset', '-q', '--hard'], { cwd: folder });
  }

  ref(name) { return this.git(['rev-parse', '-q', '--verify', name], { ok: [0, 1] }).then(o => o || null); }
  setRef(name, oid) { return this.git(['update-ref', name, oid]); }

  async refs(prefix) {
    const out = await this.git(['for-each-ref', '--format=%(refname) %(objectname)', prefix]);
    return out.split('\n').filter(Boolean).map(l => l.split(' ')).map(([name, oid]) => ({ name, oid }));
  }

  /** Earlier save points, newest first. The first parent of a save point is the one it came from. */
  async history(oid, limit = 30) {
    const out = [];
    for (let cur = oid; cur && out.length < limit;) {
      let save;
      try { save = await this.read(cur); } catch { break; }
      out.push(save);
      cur = await this.ref(`${cur}^1`);
    }
    return out;
  }

  fetch(remote) {
    return remote.git(opts => this.git(['fetch', '-q', '--no-tags', '--no-write-fetch-head', remote.url,
      '+refs/asterism/folders/*:refs/asterism/server/*', '+refs/asterism/kept/*:refs/asterism/kept/*', '+refs/asterism/memory/*:refs/asterism/server-memory/*'], { ...opts, timeoutMs: NET_TIMEOUT_MS }));
  }

  /** Moves the server on to `oid`. The server only moves forward, so a save made from an outdated one is refused. */
  async push(remote, oid, name) {
    try {
      await remote.git(opts => this.git(['push', '-q', '--porcelain', remote.url, `${oid}:refs/asterism/${name}`], { ...opts, timeoutMs: NET_TIMEOUT_MS }));
    } catch (e) {
      if (/non-fast-forward|fetch first|rejected|cannot lock ref|behind its remote/i.test(e.message)) throw new SyncError('stale', 'Another PC saved first.');
      throw e;
    }
  }

  async gc() { await this.git(['gc', '--auto', '-q'], { ok: [0, 1, 128], timeoutMs: NET_TIMEOUT_MS }); }
}

module.exports = { SaveStore, SyncError, run, cleanEnv };
