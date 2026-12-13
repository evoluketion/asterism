'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const hasGit = (() => {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

function sh(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
}

function tmpDir(t, name = 'asterism-sync-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

const put = (dir, file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
const get = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');

function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  sh(dir, 'init', '-q', '-b', 'main');
  put(dir, '.gitignore', '.env\n');
  put(dir, 'a.txt', 'a\n');
  put(dir, 'b.txt', 'b\n');
  put(dir, 'gone.txt', 'gone\n');
  sh(dir, 'add', '.');
  sh(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** One kind of every uncommitted change, on top of an unpushed commit. */
function makeMess(dir) {
  sh(dir, 'switch', '-q', '-c', 'feat/x');
  put(dir, 'c.txt', 'c\n');
  sh(dir, 'add', 'c.txt');
  sh(dir, 'commit', '-q', '-m', 'unpushed');
  put(dir, 'a.txt', 'a\nstaged\n');
  sh(dir, 'add', 'a.txt');
  put(dir, 'a.txt', 'a\nstaged\nunstaged\n');
  put(dir, 'b.txt', 'b\nunstaged\n');
  fs.rmSync(path.join(dir, 'gone.txt'));
  put(dir, 'new dir/ünïcode file.txt', 'new\n');
  put(dir, '.env', 'SECRET=1\n');
}

const statusOf = dir => sh(dir, 'status', '--porcelain=v1', '-uall');

/** What git shows of a repo, to prove a save left it alone. */
const fingerprint = dir => [statusOf(dir), sh(dir, 'log', '--all', '--format=%H %D'), sh(dir, 'stash', 'list'), sh(dir, 'for-each-ref'), sh(dir, 'count-objects', '-v')].join('\n---\n');

const line = (type, uuid, text) => JSON.stringify({ type, uuid, message: { role: type, content: text } }) + '\n';

module.exports = { hasGit, sh, tmpDir, put, get, makeRepo, makeMess, statusOf, fingerprint, line };
