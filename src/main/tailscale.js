'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { run, SyncError } = require('./savepoint');

const STATUS_TIMEOUT_MS = 8000;
const REQUEST_TIMEOUT_MS = 15000;
const PROBE_TIMEOUT_MS = 2000;

const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,80}$/;
/** Sent with every request. A web page can't add it, so a page open on a PC can't reach the server through it. */
const HEADER = 'x-asterism';

/** Asterism Server's port, the same on every machine so there is nothing to configure. */
const serverPort = () => Number(process.env.ASTERISM_SYNC_PORT) || 47310;

/** Tailscale's own CLI, which its Windows installer doesn't always put on the PATH. */
function tailscaleCommand(platform = process.platform, env = process.env) {
  if (platform !== 'win32') return 'tailscale';
  const exe = path.join(env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe');
  return fs.existsSync(exe) ? exe : 'tailscale';
}

/** Reads `tailscale status --json` into this machine and the others on the tailnet. */
function parseStatus(json) {
  // User ids are 64-bit, more than a JS number holds exactly, and they decide who is let in.
  const s = JSON.parse(json.replace(/"UserID":\s*(\d+)/g, '"UserID":"$1"'));
  if (s.BackendState === 'NeedsLogin' || s.BackendState === 'NeedsMachineAuth') throw new SyncError('signedout', 'Tailscale is signed out. Sign in to it, then try again.');
  if (s.BackendState !== 'Running') throw new SyncError('stopped', 'Tailscale is not connected. Turn it on, then try again.');
  const read = p => {
    const ips = p.TailscaleIPs || [];
    return {
      id: p.ID, name: (p.DNSName || '').split('.')[0] || p.HostName || '', os: p.OS || '', online: !!p.Online, ips,
      ip: ips.find(ip => !ip.includes(':')) || ips[0] || null,
      // A tagged machine belongs to the tailnet, not to a person.
      user: (p.Tags || []).length ? null : p.UserID ?? null,
    };
  };
  const machines = Object.values(s.Peer || {}).map(read).filter(m => m.id && m.ip);
  return { self: read(s.Self || {}), machines: machines.sort((a, b) => b.online - a.online || a.name.localeCompare(b.name)) };
}

async function readStatus(env = process.env) {
  let r;
  try {
    r = await run(tailscaleCommand(), ['status', '--json'], { env, timeoutMs: STATUS_TIMEOUT_MS });
  } catch (e) {
    if (e.code === 'ENOENT') throw new SyncError('missing', 'Tailscale is not installed on this PC.');
    throw e;
  }
  if (!r.out.length) throw new SyncError('stopped', 'Tailscale is not running on this PC.');
  try { return parseStatus(r.out.toString('utf8')); } catch (e) {
    throw e instanceof SyncError ? e : new SyncError('stopped', 'Could not read Tailscale\'s status.');
  }
}

const hostPort = ip => `${ip.includes(':') ? `[${ip}]` : ip}:${serverPort()}`;

/** One JSON request to an Asterism Server. No proxy is used, so it stays on the tailnet. */
function request(ip, method, pathname, { body, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const data = body && JSON.stringify(body);
    const req = http.request({
      host: ip, port: serverPort(), method, path: pathname, agent: false, signal: AbortSignal.timeout(timeoutMs),
      headers: { [HEADER]: '1', ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) },
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', d => { text += d; });
      res.on('error', reject);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

/** Whether Asterism Server answers on a machine. */
async function isServing(ip) {
  try { return (await request(ip, 'GET', '/hello', { timeoutMs: PROBE_TIMEOUT_MS })).json?.app === 'asterism-server'; } catch { return false; }
}

/**
 * Asterism Server on one machine of the tailnet. Its address always comes from Tailscale's status,
 * so a connection can't leave the tailnet.
 */
class RemoteServer {
  constructor({ server, getEnv }) {
    this.server = server;
    this.getEnv = getEnv;
  }

  async address() {
    const m = (await readStatus(await this.getEnv())).machines.find(x => x.id === this.server.nodeId);
    if (!m) throw new SyncError('gone', `${this.server.name} is no longer on your tailnet.`);
    if (!m.online) throw new SyncError('offline', `${this.server.name} is offline.`);
    return m.ip;
  }

  unreachable() { return new SyncError('offline', `Asterism Server isn't answering on ${this.server.name}. Check that it's open there.`); }

  async call(method, pathname, body) {
    const ip = await this.address();
    const { status, json } = await request(ip, method, pathname, { body }).catch(() => { throw this.unreachable(); });
    if (status === 403) throw new SyncError('denied', json?.error || `${this.server.name} refused this PC.`);
    if (status !== 200 || !json) throw new SyncError('server', json?.error || `${this.server.name} answered with an error.`);
    return json;
  }

  async connect() {
    const hello = await this.call('GET', '/hello');
    if (hello.app !== 'asterism-server') throw new SyncError('server', `${this.server.name} isn't running Asterism Server.`);
    return hello;
  }

  async listProjects() { return (await this.call('GET', '/projects')).projects.filter(p => PROJECT_ID.test(p.id)); }
  async createProject(id, name) { await this.call('POST', '/projects', { id, name }); }

  /** The project's repo, for `SaveStore.fetch` and `push`. Every call checks the address again. */
  repo(id) {
    if (!PROJECT_ID.test(id)) throw new SyncError('server', `Bad project id "${id}"`);
    const self = this;
    const repo = {
      url: null,
      async git(fn) {
        const ip = await self.address();
        repo.url = `http://${hostPort(ip)}/git/${id}.git`;
        const config = { 'http.extraHeader': `${HEADER}: 1`, 'http.proxy': '', 'http.followRedirects': 'false', 'credential.helper': '', 'http.lowSpeedLimit': '1', 'http.lowSpeedTime': '60' };
        const env = { GIT_CONFIG_COUNT: String(Object.keys(config).length) };
        Object.entries(config).forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
        const { PATH } = await self.getEnv();
        try { return await fn({ env: { ...(PATH ? { PATH } : {}), ...env } }); } catch (e) {
          if (e.kind !== 'git') throw e;
          if (/returned error: 404|not found/i.test(e.message)) throw new SyncError('gone', 'This project is no longer on the server.');
          if (/returned error: 403/.test(e.message)) throw new SyncError('denied', `${self.server.name} refused this PC.`);
          if (/failed to connect|couldn't connect|could not connect|connection refused|timed out|empty reply|connection was reset|recv failure|too slow|early eof|hung up/i.test(e.message)) throw self.unreachable();
          throw e;
        }
      },
    };
    return repo;
  }
}

module.exports = { RemoteServer, readStatus, parseStatus, isServing, tailscaleCommand, serverPort, hostPort, PROJECT_ID, HEADER };
