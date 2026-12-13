'use strict';

const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const zlib = require('zlib');
const { run, cleanEnv } = require('../main/savepoint');
const { readStatus, serverPort, hostPort, PROJECT_ID, HEADER } = require('../main/tailscale');

const CHECK_MS = 5000;
const MAX_JSON = 64 * 1024;
const SERVICES = new Set(['git-upload-pack', 'git-receive-pack']);

const plainIp = a => String(a || '').replace(/^::ffff:/, '').replace(/%.*$/, '');

/**
 * Asterism Server: holds each project's save points as a bare git repo under one folder. It waits for
 * Tailscale, then listens on this machine's tailnet address only, and answers only machines signed in as
 * the same Tailscale user. Tailscale proves who a connection is from and encrypts it, so there are no
 * passwords or keys.
 */
class SyncServer extends EventEmitter {
  constructor({ root = null, getStatus = () => readStatus(), checkMs = CHECK_MS } = {}) {
    super();
    Object.assign(this, { root, getStatus, checkMs, http: null, ip: null, port: null, net: null, problem: null, clients: new Map(), stopped: true, setting: Promise.resolve() });
  }

  // ---------- Waiting for Tailscale ----------

  start() {
    this.stopped = false;
    return this.check();
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.close();
    this.changed();
  }

  async setRoot(root) {
    if (!path.isAbsolute(root)) throw new Error('use a full path.');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    fs.accessSync(root, fs.constants.W_OK);
    this.root = path.resolve(root);
    await this.check();
  }

  /** Opens, moves or closes the listener to match Tailscale, then looks again shortly. One check runs at a time. */
  check() {
    this.setting = this.setting.then(async () => {
      clearTimeout(this.timer);
      if (this.stopped) return;
      try {
        if (!this.gitCommand) await this.findGit();
        this.net = await this.getStatus();
        if (!this.net.self.ip) throw new Error('Tailscale has no address for this machine yet.');
        if (this.root && this.ip !== this.net.self.ip) { await this.close(); await this.listen(this.net.self.ip); }
        this.problem = null;
      } catch (e) {
        this.net = null;
        this.problem = e.message;
        await this.close();
      }
      if (this.stopped) { await this.close(); return; }
      this.timer = setTimeout(() => this.check(), this.checkMs);
      const now = JSON.stringify([this.problem, this.root, this.ip, this.net?.self.name]);
      if (now !== this.shown) { this.shown = now; this.changed(); }
    });
    return this.setting;
  }

  async findGit() {
    for (const cmd of gitCommands()) {
      const r = await run(cmd, ['--version'], { env: cleanEnv() }).catch(() => null);
      if (r?.code === 0) { this.gitCommand = cmd; return; }
    }
    throw new Error(`Git is not installed on this machine. Install it${process.platform === 'win32' ? ' from git-scm.com' : ''}, and this will carry on by itself.`);
  }

  listen(ip) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handle(req, res).catch(e => { if (!res.headersSent) reply(res, 500, { error: e.message }); else res.destroy(); });
      });
      // A first push can take longer than Node's default limit for receiving a request.
      server.requestTimeout = 0;
      server.on('error', e => reject(new Error(e.code === 'EADDRINUSE' ? `Port ${serverPort()} is already in use. Is Asterism Server already open?` : `Could not listen on ${ip}: ${e.message}`)));
      server.listen(serverPort(), ip, () => { Object.assign(this, { http: server, ip, port: server.address().port }); resolve(); });
    });
  }

  async close() {
    const server = this.http;
    Object.assign(this, { http: null, ip: null, port: null });
    if (!server) return;
    await new Promise(r => { server.close(r); server.closeAllConnections(); });
  }

  // ---------- Requests ----------

  /** The machine a request comes from, when it may use this server, else the reason it may not. */
  async admit(req) {
    if (req.headers[HEADER] !== '1' || req.headers.origin || req.headers.host !== hostPort(this.ip || '')) return { error: 'Not an Asterism request.' };
    const from = plainIp(req.socket.remoteAddress);
    const find = () => this.net?.machines.find(m => m.ips.includes(from));
    let machine = find();
    if (!machine) { this.net = await this.getStatus(); machine = find(); }
    if (!machine) return { error: 'This machine is not on the tailnet.' };
    const me = this.net.self.user;
    if (me === null) return { error: `${this.net.self.name} is a tagged machine in Tailscale. Asterism Server needs it signed in as you.` };
    if (machine.user !== me) return { error: `${machine.name} is signed in to Tailscale as someone else.` };
    return { machine };
  }

  async handle(req, res) {
    const { machine, error } = await this.admit(req);
    if (error) return reply(res, 403, { error });
    if (!this.clients.has(machine.id)) {
      this.clients.set(machine.id, { name: machine.name });
      this.changed();
    }

    const url = new URL(req.url, 'http://server');
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /hello') return reply(res, 200, { app: 'asterism-server', v: 1, name: this.net.self.name });
    if (route === 'GET /projects') return reply(res, 200, { projects: await this.projects() });
    if (route === 'POST /projects') {
      const { id, name } = await readJson(req);
      if (!PROJECT_ID.test(id || '') || typeof name !== 'string' || !name.trim()) return reply(res, 400, { error: 'Bad project.' });
      await this.createProject(id, name.trim().slice(0, 200));
      this.changed();
      return reply(res, 200, { id });
    }
    const m = /^\/git\/([^/]+)\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(url.pathname);
    if (!m || !PROJECT_ID.test(m[1])) return reply(res, 404, { error: 'Not found.' });
    const dir = path.join(this.root, `${m[1]}.git`);
    if (!fs.existsSync(path.join(dir, 'HEAD'))) return reply(res, 404, { error: 'No such project.' });
    if (m[2] === 'info/refs') {
      const service = url.searchParams.get('service');
      if (req.method !== 'GET' || !SERVICES.has(service)) return reply(res, 400, { error: 'Bad request.' });
      return this.serve(req, res, service, ['--stateless-rpc', '--advertise-refs', dir], 'advertisement');
    }
    if (req.method !== 'POST') return reply(res, 405, { error: 'Bad request.' });
    await this.serve(req, res, m[2], ['--stateless-rpc', dir], 'result');
    if (m[2] === 'git-receive-pack') this.changed();
  }

  /** Streams one git command as git's HTTP protocol expects. */
  serve(req, res, service, args, kind) {
    return new Promise((resolve, reject) => {
      const child = spawn(this.gitCommand, [...CONFIG, service.slice(4), ...args], { env: cleanEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      child.on('error', reject);
      child.on('close', resolve);
      child.stdin.on('error', () => {});
      res.on('close', () => { if (!res.writableFinished) child.kill(); });
      res.writeHead(200, { 'content-type': `application/x-${service}-${kind}`, 'cache-control': 'no-cache' });
      if (kind === 'advertisement') {
        const line = `# service=${service}\n`;
        res.write(`${(line.length + 4).toString(16).padStart(4, '0')}${line}0000`);
        child.stdin.end();
      } else {
        const body = req.headers['content-encoding'] === 'gzip' ? req.pipe(zlib.createGunzip()) : req;
        body.on('error', () => child.kill());
        body.pipe(child.stdin);
      }
      child.stdout.pipe(res);
    });
  }

  // ---------- Projects ----------

  async git(args) {
    const r = await run(this.gitCommand, [...CONFIG, ...args], { env: cleanEnv() });
    if (r.code !== 0) throw new Error(r.err || `git ${args[0]} failed`);
    return r.out.toString('utf8').trim();
  }

  async createProject(id, name) {
    const dir = path.join(this.root, `${id}.git`);
    if (fs.existsSync(dir)) throw new Error('That project already exists.');
    await this.git(['init', '-q', '--bare', dir]);
    await this.git(['--git-dir', dir, 'config', 'asterism.name', name]);
  }

  /** Every project here, with when it was last saved and from which PC. */
  async projects() {
    if (!this.root || !this.gitCommand) return [];
    const ids = fs.readdirSync(this.root).filter(f => f.endsWith('.git')).map(f => f.slice(0, -4)).filter(id => PROJECT_ID.test(id));
    const list = await Promise.all(ids.map(async id => {
      const dir = path.join(this.root, `${id}.git`);
      try {
        const name = await this.git(['--git-dir', dir, 'config', '--default', id, '--get', 'asterism.name']);
        const last = await this.git(['--git-dir', dir, 'for-each-ref', '--sort=-committerdate', '--count=1', '--format=%(committerdate:unix) %(subject)', 'refs/asterism/folders/']);
        const [, at, from] = /^(\d+) (?:Save point from )?(.*)$/.exec(last) || [];
        return { id, name, savedAt: at ? Number(at) * 1000 : null, from: from || null };
      } catch { return null; }
    }));
    return list.filter(Boolean).sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  }

  async state() {
    return {
      state: !this.root ? 'setup' : this.http ? 'running' : 'waiting',
      problem: this.problem,
      root: this.root,
      name: this.net?.self.name || null,
      address: this.http ? hostPort(this.ip) : null,
      clients: [...this.clients.values()],
      projects: await this.projects().catch(() => []),
    };
  }

  changed() { this.emit('changed'); }
}

/** The folder may be on a drive git thinks belongs to someone else, such as an external one on Windows. */
const CONFIG = ['-c', 'safe.directory=*', '-c', 'init.templateDir=', '-c', 'init.defaultBranch=main', '-c', 'core.hooksPath=/dev/null'];

/** An app already open doesn't see the PATH change a new Git for Windows makes, so its usual folders are tried too. */
function gitCommands(platform = process.platform, env = process.env) {
  if (platform !== 'win32') return ['git'];
  return ['git', ...[env.ProgramFiles, env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')].filter(Boolean).map(d => path.join(d, 'Git', 'cmd', 'git.exe'))];
}

function reply(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let text = '';
  for await (const d of req) {
    text += d;
    if (text.length > MAX_JSON) throw new Error('Request too large.');
  }
  return JSON.parse(text) || {};
}

module.exports = { SyncServer };
