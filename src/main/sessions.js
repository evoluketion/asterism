'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const SESSION_ID = /^[\w-]+$/;

/** Where Claude Code keeps its transcripts: one folder per project, holding <session id>.jsonl. */
function projectsRoot() {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
}

function findTranscript(id) {
  if (!SESSION_ID.test(id || '')) return null;
  let dirs;
  try { dirs = fs.readdirSync(projectsRoot()); } catch { return null; }
  for (const d of dirs) {
    const file = path.join(projectsRoot(), d, `${id}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

/** The transcript folder Claude Code uses for sessions started in `cwd`. */
function transcriptDir(cwd) {
  let real = cwd;
  try { real = fs.realpathSync.native(cwd); } catch {}
  return path.join(projectsRoot(), real.replace(/[^A-Za-z0-9]/g, '-'));
}

/**
 * The last message and prompt of a transcript. Claude Code also appends bookkeeping lines, for
 * example when a session is merely resumed, so the last message is what tells progress apart.
 */
function progressOf(text) {
  let lastUuid = null;
  let lastPrompt = null;
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0 && !(lastUuid && lastPrompt); i--) {
    if (!/"type":\s*"(user|assistant)"/.test(lines[i])) continue;
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    if ((e.type !== 'user' && e.type !== 'assistant') || e.isSidechain || e.isMeta || !e.uuid) continue;
    lastUuid ??= e.uuid;
    if (e.type !== 'user') continue;
    const c = e.message && e.message.content;
    const prompt = typeof c === 'string' ? c : Array.isArray(c) ? c.filter(b => b && b.type === 'text').map(b => b.text).join('\n') : '';
    if (prompt.trim() && !prompt.startsWith('<')) lastPrompt = prompt.trim().slice(0, 300);
  }
  return { lastUuid, lastPrompt };
}

/**
 * A saved conversation and its side files (subagents, tool results), or null before its first
 * message. A line still being written is left out.
 */
function readSession(id) {
  const file = findTranscript(id);
  if (!file) return null;
  const buf = fs.readFileSync(file);
  const body = buf.subarray(0, buf.lastIndexOf(0x0a) + 1);
  const progress = progressOf(body.toString('utf8'));
  if (!progress.lastUuid) return null;
  return { id, body, ...progress, files: sideFiles(path.join(path.dirname(file), id)) };
}

function sideFiles(root) {
  let entries;
  try { entries = fs.readdirSync(root, { recursive: true, withFileTypes: true }); } catch { return []; }
  return entries.filter(e => e.isFile()).map(e => {
    const file = path.join(e.parentPath, e.name);
    return { file, rel: path.relative(root, file).split(path.sep).join('/') };
  });
}

/** Writes a conversation where `claude --resume` finds it: over this PC's copy, or in the folder for `cwd`. */
function writeSession({ id, body, files }, cwd) {
  if (!SESSION_ID.test(id)) throw new Error(`Bad session id "${id}"`);
  const existing = findTranscript(id);
  const dir = existing ? path.dirname(existing) : transcriptDir(cwd);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of files) {
    const dest = path.join(dir, id, ...f.rel.split('/'));
    if (!dest.startsWith(path.join(dir, id) + path.sep)) throw new Error(`Bad path in save point: ${f.rel}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    replaceFile(dest, f.body);
  }
  replaceFile(path.join(dir, `${id}.jsonl`), body);
}

function replaceFile(dest, body) {
  const tmp = `${dest}.asterism-tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, dest);
}

module.exports = { SESSION_ID, projectsRoot, findTranscript, transcriptDir, progressOf, readSession, writeSession, replaceFile };
