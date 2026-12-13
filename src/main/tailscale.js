'use strict';

const fs = require('fs');
const path = require('path');
const { run, cleanEnv, SyncError } = require('./savepoint');
const { quotePosix } = require('./shell');

const STATUS_TIMEOUT_MS = 8000;
const EXEC_TIMEOUT_MS = 30000;
const DEFAULT_ROOT = '~/asterism-sync';

const PROJECT_ID = /^[a-z0-9][a-z0-9-]*$/;
const USER = /^[A-Za-z_][\w.-]*$/;

const CHECK_HELP = 'Tailscale wants a browser sign-in for SSH to this server, which would stop background saves. '
  + 'In the Tailscale admin console, change the SSH rule for it from "check" to "accept".';

/** Tailscale's own CLI, which its Windows installer doesn't always put on the PATH. */
function tailscaleCommand(platform = process.platform, env = process.env) {
  if (platform !== 'win32') return 'tailscale';
  const exe = path.join(env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe');
  return fs.existsSync(exe) ? exe : 'tailscale';
}

/** Reads `tailscale status --json` into this PC's name and the machines a server can be picked from. */
function parseStatus(json) {
  const s = JSON.parse(json);
  if (s.BackendState === 'NeedsLogin' || s.BackendState === 'NeedsMachineAuth') throw new SyncError('signedout', 'Tailscale is signed out. Sign in to it, then try again.');
  if (s.BackendState !== 'Running') throw new SyncError('stopped', 'Tailscale is not connected. Turn it on, then try again.');
  const nameOf = p => (p.DNSName || '').split('.')[0] || p.HostName || '';
  const machines = Object.values(s.Peer || {}).map(p => ({
    id: p.ID,
    name: nameOf(p),
    os: p.OS || '',
    online: !!p.Online,
    ip: (p.TailscaleIPs || []).find(ip => !ip.includes(':')) || (p.TailscaleIPs || [])[0] || null,
  })).filter(m => m.id && m.ip);
  return { self: nameOf(s.Self || {}), machines: machines.sort((a, b) => b.online - a.online || a.name.localeCompare(b.name)) };
}

async function readStatus(env) {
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

/** Tailscale's own SSH server doesn't run on Windows, so a Windows server uses OpenSSH with a key. */
const isWindows = server => /^windows/i.test(server.os || '');

/** Turns ssh's stderr into something the user can act on. */
function sshError(text, server) {
  const { name } = server;
  if (/login\.tailscale\.com/.test(text)) return new SyncError('check', CHECK_HELP);
  if (/host key verification failed|identification has changed/i.test(text)) return new SyncError('hostkey', `${name}'s SSH key changed. Connect to it again in sync settings to trust the new one.`);
  if (/permission denied|tailnet policy does not permit|failed to look up local user/i.test(text)) {
    return new SyncError('denied', `${name} refused the sign-in. Check the user name, and that ${isWindows(server) ? 'this PC\'s SSH key is in the server\'s authorized keys' : '"tailscale set --ssh" is on there'}.`);
  }
  if (/is not recognized/i.test(text)) return new SyncError('server', `${name} needs Git for Windows, with its bash.exe set as the OpenSSH default shell.`);
  if (isWindows(server) && /connection refused/i.test(text)) return new SyncError('offline', `${name} isn't accepting SSH. Check that its OpenSSH server (sshd) is running.`);
  if (/timed out|no route to host|connection refused|network is unreachable|connection closed|connection reset|could not resolve/i.test(text)) return new SyncError('offline', `Could not reach ${name}.`);
  return null;
}

/** A `~` path must reach the server's shell outside quotes to expand. */
function remotePath(p) {
  if (p === '~') return '"$HOME"';
  return p.startsWith('~/') ? `"$HOME"/${quotePosix(p.slice(2))}` : quotePosix(p);
}

/**
 * The sync server: git and SSH to one machine on the tailnet. Its address always comes from
 * Tailscale's status, so a connection can't leave the tailnet.
 */
class TailscaleServer {
  constructor({ server, stateDir, getEnv }) {
    this.server = server;
    this.knownHosts = path.join(stateDir, 'known_hosts');
    this.getEnv = async () => Object.fromEntries(Object.entries(await getEnv()).filter(([k]) => !k.startsWith('GIT_')));
  }

  async address() {
    const m = (await readStatus(await this.getEnv())).machines.find(x => x.id === this.server.nodeId);
    if (!m) throw new SyncError('gone', `${this.server.name} is no longer on your tailnet.`);
    if (!m.online) throw new SyncError('offline', `${this.server.name} is offline.`);
    return m.ip;
  }

  sshOptions() {
    if (!USER.test(this.server.user || '')) throw new SyncError('denied', 'Enter the user to sign in as on the server.');
    fs.mkdirSync(path.dirname(this.knownHosts), { recursive: true });
    return [
      'BatchMode=yes', 'ConnectTimeout=10', 'ServerAliveInterval=10', 'ServerAliveCountMax=3', 'ControlMaster=no', 'ControlPath=none',
      'StrictHostKeyChecking=accept-new', `UserKnownHostsFile="${this.knownHosts.split(path.sep).join('/')}"`,
    ].flatMap(o => ['-o', o]);
  }

  watch() { return err => (/login\.tailscale\.com/.test(err) ? new SyncError('check', CHECK_HELP) : null); }

  /** Runs a POSIX shell script on the server and resolves its stdout. It goes over stdin because Windows' sshd mangles quotes in a command. */
  async exec(script) {
    const ip = await this.address();
    const r = await run('ssh', [...this.sshOptions(), '-T', `${this.server.user}@${ip}`, 'sh -s'],
      { input: `${script}\n`, env: cleanEnv(await this.getEnv()), timeoutMs: EXEC_TIMEOUT_MS, watch: this.watch() })
      .catch(e => { throw e.code === 'ENOENT' ? new SyncError('nossh', 'ssh is not installed, or not on the PATH.') : e; });
    if (r.code !== 0) throw sshError(r.err, this.server) || new SyncError('server', r.err || `${this.server.name} answered with an error.`);
    return r.out.toString('utf8').trim();
  }

  /** Forgets the server's old SSH key, makes the root folder and resolves its full path. */
  async connect() {
    fs.rmSync(this.knownHosts, { force: true });
    const root = remotePath((this.server.root || '').trim() || DEFAULT_ROOT);
    return this.exec(`command -v git >/dev/null || { echo "git is not installed on the server" >&2; exit 1; }; umask 077; mkdir -p ${root} && cd ${root} && pwd -P`);
  }

  async listProjects() {
    const out = await this.exec(`cd ${quotePosix(this.server.root)} 2>/dev/null || exit 0; for d in *.git; do [ -d "$d" ] || continue; printf '%s\\t%s\\n' "\${d%.git}" "$(git -C "$d" config asterism.name)"; done`);
    return out.split('\n').filter(Boolean).map(l => l.split('\t')).map(([id, name]) => ({ id, name: name || id })).filter(p => PROJECT_ID.test(p.id));
  }

  async createProject(id, name) {
    if (!PROJECT_ID.test(id)) throw new SyncError('server', `Bad project id "${id}"`);
    await this.exec(`umask 077; cd ${quotePosix(this.server.root)} && git init -q --bare ${id}.git && git -C ${id}.git config asterism.name ${quotePosix(name)}`);
  }

  /** The project's repo, for `SaveStore.fetch` and `push`. Every call checks the address again. */
  repo(id) {
    if (!PROJECT_ID.test(id)) throw new SyncError('server', `Bad project id "${id}"`);
    const self = this;
    const repo = {
      url: null,
      async git(fn) {
        const ip = await self.address();
        const dir = self.server.root.split('/').map(encodeURIComponent).join('/');
        repo.url = `ssh://${self.server.user}@${ip.includes(':') ? `[${ip}]` : ip}${dir}/${id}.git`;
        const env = { ...await self.getEnv(), GIT_SSH_COMMAND: ['ssh', ...self.sshOptions().map(quotePosix)].join(' '), GIT_SSH_VARIANT: 'ssh' };
        try { return await fn({ env, watch: self.watch() }); } catch (e) {
          if (e.kind !== 'git') throw e;
          if (/does not appear to be a git repository|not found/i.test(e.message)) throw new SyncError('gone', 'This project is no longer on the server.');
          throw sshError(e.message, self.server) || e;
        }
      },
    };
    return repo;
  }
}

module.exports = { TailscaleServer, readStatus, parseStatus, sshError, remotePath, tailscaleCommand, DEFAULT_ROOT, PROJECT_ID, USER };
