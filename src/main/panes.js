'use strict';

const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const pty = require('node-pty');
const { PaneStatus } = require('./status');
const claudeConfig = require('./claude-config');
const shell = require('./shell');
const git = require('./git');
const github = require('./github');
const { projectsRoot } = require('./sessions');

// Electron's fs treats paths inside app.asar as folders, but the shell can't chdir into them.
const realFs = (() => { try { return require('original-fs'); } catch { return fs; } })();

const FLUSH_MS = 4;
const TICK_MS = 500;
const REPLY_MAX = 4000;
const START_FALLBACK_MS = 1500;

class PaneManager extends EventEmitter {
  constructor({ runtimeDir, server, getSettings }) {
    super();
    this.runtimeDir = runtimeDir;
    this.server = server;
    this.getSettings = getSettings;
    this.panes = new Map();
    this.landing = new Set();
    this.seq = 0;
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  // The process is spawned on the first resize from the renderer, so it starts at the pane's real
  // size: an early resize makes ConPTY repaint Claude's TUI and duplicate lines.
  create({ kind = 'claude', name, cwd, args = [], resume = null, appendSystemPrompt = null }) {
    const id = `p${++this.seq}`;
    if (!cwd || !isDir(cwd)) cwd = shell.homeDir();
    if (resume && !sessionSaved(resume)) resume = null;
    if (kind !== 'claude' || typeof appendSystemPrompt !== 'string' || !appendSystemPrompt.trim()) appendSystemPrompt = null;
    name = cleanName(name);
    const pane = {
      id, kind, cwd, proc: null, resume, appendSystemPrompt,
      name: name || defaultName(cwd, kind),
      autoName: !name,
      args, branch: null, openedAt: Date.now(),
      status: new PaneStatus(kind),
      buf: '', flushTimer: null, alive: true, startTimer: null, earlyInput: '',
    };
    // Known before Claude's first hook, so the saved layout never loses the conversation in between.
    if (kind === 'claude' && resume) Object.assign(pane.status, { sessionId: resume, startCwd: cwd });
    this.panes.set(id, pane);
    pane.startTimer = setTimeout(() => this.start(pane, 120, 30), START_FALLBACK_MS);
    this.refreshBranch(pane);
    return this.snapshot(pane);
  }

  start(pane, cols, rows) {
    clearTimeout(pane.startTimer);
    if (pane.proc || !pane.alive) return;
    const settings = this.getSettings();
    const sh = settings.shell || shell.defaultShell();
    let proc;
    try {
      const { binDir, initDir, promptFile } = claudeConfig.preparePane({
        runtimeDir: this.runtimeDir, port: this.server.port, token: this.server.tokenFor(pane.id),
        paneId: pane.id, claudeCommand: settings.claudeCommand, appendSystemPrompt: pane.appendSystemPrompt,
      });
      let startup = null;
      if (pane.kind === 'claude') {
        startup = ['claude'];
        if (pane.name) startup.push('-n', pane.name);
        if (pane.resume) startup.push('--resume', pane.resume);
        if (promptFile) startup.push('--append-system-prompt-file', promptFile);
        startup.push(...pane.args);
      }
      const { args, env } = shell.buildLaunch({ shell: sh, paneId: pane.id, binDir, initDir, startup });
      const opts = { name: 'xterm-256color', cols, rows, cwd: pane.cwd, env };
      if (process.platform === 'win32') opts.useConptyDll = true;
      proc = pty.spawn(sh, args, opts);
    } catch (err) {
      pane.alive = false;
      pane.status.onExit();
      this.emitStatus(pane);
      this.emit('data', pane.id, `\x1b[31mCould not start "${sh}": ${err.message}\x1b[0m\r\nCheck the shell setting (⚙).\r\n`);
      this.emit('exit', pane.id, -1);
      return;
    }
    pane.proc = proc;
    if (pane.earlyInput) { proc.write(pane.earlyInput); pane.earlyInput = ''; }
    proc.onData(data => {
      pane.status.onOutput();
      pane.buf += data;
      if (!pane.flushTimer) {
        pane.flushTimer = setTimeout(() => {
          pane.flushTimer = null;
          const out = pane.buf;
          pane.buf = '';
          if (this.panes.has(pane.id)) this.emit('data', pane.id, out);
        }, FLUSH_MS);
      }
    });
    proc.onExit(({ exitCode }) => {
      pane.alive = false;
      if (!this.panes.has(pane.id)) return;
      if (pane.status.onExit()) this.emitStatus(pane);
      this.emit('exit', pane.id, exitCode);
    });
  }

  get(id) { return this.panes.get(id); }

  write(id, data) {
    const pane = this.panes.get(id);
    if (!pane || !pane.alive) return;
    if (!pane.proc) { pane.earlyInput += data; return; } // typed before the shell started
    if (pane.status.onInput(data)) this.emitStatus(pane);
    pane.proc.write(data);
  }

  resize(id, cols, rows) {
    const pane = this.panes.get(id);
    if (!pane || !pane.alive || !(cols > 1 && rows > 1)) return;
    if (!pane.proc) return this.start(pane, cols, rows);
    try { pane.proc.resize(cols, rows); } catch {}
  }

  // Start claude again in a pane whose shell is still alive (after /exit), resuming the last session.
  relaunchClaude(id) {
    const pane = this.panes.get(id);
    if (!pane || !pane.alive || !pane.proc) return false;
    const sh = this.getSettings().shell || shell.defaultShell();
    const fam = shell.shellFamily(sh);
    const sid = sessionSaved(pane.status.sessionId) ? pane.status.sessionId : null;
    const clear = fam === 'pwsh' ? '\x1b' : fam === 'cmd' ? '' : '\x15'; // discard any half-typed line
    const resume = sid ? ` --resume ${fam === 'pwsh' ? shell.quotePwsh(sid) : sid}` : '';
    pane.proc.write(`${clear}claude${resume}\r`);
    return true;
  }

  rename(id, name) {
    const pane = this.panes.get(id);
    if (!pane || typeof name !== 'string') return;
    const clean = cleanName(name);
    // Confirming the current name leaves a default name following its folder.
    if (clean === pane.name) return;
    pane.autoName = !clean;
    pane.name = clean || defaultName(pane.status.claudeCwd || pane.cwd, pane.status.kind);
    this.emitStatus(pane);
  }

  kill(id) {
    const pane = this.panes.get(id);
    if (!pane) return;
    this.panes.delete(id);
    clearTimeout(pane.flushTimer);
    clearTimeout(pane.startTimer);
    pane.alive = false;
    if (pane.proc) { try { pane.proc.kill(); } catch {} }
    claudeConfig.cleanup(this.runtimeDir, id);
  }

  /** Closes a pane and waits for its process to end, so nothing writes to its transcript afterwards. */
  async stop(id, timeoutMs = 4000) {
    const proc = this.panes.get(id)?.proc;
    const ended = proc && new Promise(resolve => { proc.onExit(resolve); setTimeout(resolve, timeoutMs); });
    this.kill(id);
    await ended;
  }

  killAll() {
    clearInterval(this.timer);
    for (const id of [...this.panes.keys()]) this.kill(id);
  }

  hook(id, event, body) {
    const pane = this.panes.get(id);
    if (!pane) return;
    const changed = pane.status.applyHook(event, body);
    // A pane with a default name follows the folder its current Claude session started in
    // (e.g. after `cd ~/code/api && claude`).
    if (pane.autoName && event === 'SessionStart' && body.cwd && body.source !== 'compact') {
      const next = defaultName(body.cwd, 'claude');
      if (next !== pane.name) { pane.name = next; this.emitStatus(pane); }
    }
    if (event === 'Stop' || event === 'SessionStart') this.refreshBranch(pane);
    if (changed) this.emitStatus(pane);
    this.emit('hook', id, event, pane.status.state);
  }

  tick() {
    const min = Number(this.getSettings().backgroundQuietMin);
    const backgroundQuietMs = Number.isFinite(min) && min >= 0 ? min * 60000 : undefined;
    const now = Date.now();
    for (const pane of this.panes.values()) {
      if (pane.status.tick(now, backgroundQuietMs)) this.emitStatus(pane);
    }
  }

  async refreshBranch(pane) {
    const branch = await git.branchOf(pane.status.claudeCwd || pane.cwd);
    if (branch !== pane.branch) {
      pane.branch = branch;
      if (this.panes.has(pane.id)) this.emitStatus(pane);
    }
  }

  /** The git diff of the repo the pane is working in, or null for an unknown pane. */
  async diff(id) {
    const pane = this.panes.get(id);
    if (!pane) return null;
    const cwd = pane.status.claudeCwd || pane.cwd;
    return { cwd, ...await git.diffOf(cwd) };
  }

  /** Environment for gh: the PATH a pane's shell would have, since desktop launches often lack it. */
  async ghEnv() {
    const settings = this.getSettings();
    return { ...shell.claudeEnv(), PATH: await shell.shellPath(settings.shell || shell.defaultShell()) };
  }

  /** Open pull requests for the repo the pane is working in: all of them, or only its branch's (`scope: 'branch'`). */
  async prs(id, scope) {
    const pane = this.panes.get(id);
    if (!pane) return null;
    const cwd = pane.status.claudeCwd || pane.cwd;
    return { cwd, ...await github.prsOf(cwd, { scope: scope === 'branch' ? 'branch' : 'all', env: await this.ghEnv() }) };
  }

  /** PR `number`'s diff, from GitHub, for the repo the pane is working in. */
  async prDiff(id, number) {
    const pane = this.panes.get(id);
    if (!pane) return null;
    return github.prDiff(pane.status.claudeCwd || pane.cwd, number, { env: await this.ghEnv() });
  }

  /** Readies, approves and merges PR `number` in the pane's repo, with the merge method from settings. */
  async landPr(id, number, headOid) {
    const pane = this.panes.get(id);
    if (!pane) return null;
    const cwd = pane.status.claudeCwd || pane.cwd;
    const method = this.getSettings().prMergeMethod;
    if (!github.MERGE_METHODS.includes(method)) return { ok: false, error: true, kind: 'other', message: `Unknown merge method "${method}".`, steps: [] };
    const key = `${cwd}#${number}`;
    if (this.landing.has(key)) return { ok: false, error: true, kind: 'busy', message: `#${number} is already being merged.`, steps: [] };
    this.landing.add(key);
    try {
      return await github.landPr(cwd, number, { method, headOid: typeof headOid === 'string' ? headOid : '', env: await this.ghEnv() });
    } finally {
      this.landing.delete(key);
    }
  }

  emitStatus(pane) {
    this.emit('status', pane.id, this.snapshot(pane));
  }

  snapshot(pane) {
    const s = pane.status.toJSON();
    if (s.lastReply && s.lastReply.length > REPLY_MAX) s.lastReply = s.lastReply.slice(0, REPLY_MAX) + '…';
    return { id: pane.id, name: pane.name, autoName: pane.autoName, kind: pane.kind, cwd: s.claudeCwd || pane.cwd, branch: pane.branch, openedAt: pane.openedAt, alive: pane.alive, args: pane.args, ...s };
  }

  list() {
    return [...this.panes.values()].map(p => this.snapshot(p));
  }
}

// Claude gives a session an ID at startup but only writes its transcript after the first message,
// so resuming a pane nobody typed in fails with "No conversation found". Transcripts live at
// <config>/projects/<folder>/<id>.jsonl. If that folder can't be read, assume the session exists.
function sessionSaved(id) {
  if (!id || !/^[\w-]+$/.test(id)) return false;
  const root = projectsRoot();
  let dirs;
  try { dirs = fs.readdirSync(root); } catch { return true; }
  return dirs.some(d => fs.existsSync(path.join(root, d, `${id}.jsonl`)));
}

function isDir(p) {
  try { return realFs.statSync(p).isDirectory(); } catch { return false; }
}

/** Names reach the shell command line through `claude -n`, so control characters are dropped. */
function cleanName(name) {
  return String(name ?? '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 60).trim();
}

function defaultName(cwd, kind) {
  const base = cwd.split(/[\\/]/).filter(Boolean).pop() || cwd;
  return kind === 'shell' ? `${base} (shell)` : base;
}

module.exports = { PaneManager, sessionSaved, isDir };
