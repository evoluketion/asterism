'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { transcriptDir, replaceFile } = require('./sessions');

/** The index Claude Code loads when a session starts: one line per note. */
const INDEX = 'MEMORY.md';

/** Where Claude Code keeps what it remembers about a repo. All of a repo's worktrees share the main one's. */
const memoryDir = mainFolder => path.join(transcriptDir(mainFolder), 'memory');

/** Only notes travel, under names that work on every system and can't leave the folder. */
function validNote(name) {
  return /\.md$/i.test(name) && !/[<>:"|?*\\\x00-\x1f]/.test(name) && name.split('/').every(p => p && !p.startsWith('.'));
}

/** The id git gives this content, worked out here so an unchanged note costs no git call. */
const blobId = buf => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');

/** Every note in a memory folder, as name → { blob, body }. */
function readNotes(dir) {
  const notes = new Map();
  let names;
  try { names = fs.readdirSync(dir, { recursive: true }); } catch (e) { if (e.code === 'ENOENT') return notes; throw e; }
  for (const n of names.map(x => x.split(path.sep).join('/')).filter(validNote).sort()) {
    const file = path.join(dir, n);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const body = fs.readFileSync(file);
    notes.set(n, { blob: blobId(body), body });
  }
  return notes;
}

/** Writes a note, or removes it when `body` is null. A note that is a link keeps being one. */
function writeNote(dir, name, body) {
  if (!validNote(name)) throw new Error(`Bad note name in save point: ${name}`);
  const file = path.join(dir, ...name.split('/'));
  if (body === null) { fs.rmSync(file, { force: true }); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  replaceFile(fs.existsSync(file) ? fs.realpathSync(file) : file, body);
}

/**
 * Combines two PCs' notes, each a name → blob map, given `base`, what both last had. Notes in `asking`
 * are still waiting for the user, so they count as changed on both. Resolves what both should have,
 * with the other PC's version where the user has to pick, and the names of those notes.
 */
function mergeNotes(base, mine, theirs, asking = new Set()) {
  const merged = new Map();
  const clashes = [];
  let index = false;
  for (const name of new Set([...mine.keys(), ...theirs.keys()])) {
    const b = asking.has(name) ? undefined : base.get(name);
    const m = mine.get(name);
    const t = theirs.get(name);
    let pick;
    if (m === t || t === b) pick = m;
    else if (m === b) pick = t;
    else if (!m || !t) pick = m || t;       // an edit outlives a removal
    else if (name === INDEX) { index = true; pick = t; } else { clashes.push(name); pick = t; }
    if (pick) merged.set(name, pick);
  }
  return { merged, clashes, index };
}

/** Combines an index changed on both PCs: lines either added stay, and lines either removed go. */
function mergeIndex(base, mine, theirs) {
  const lines = text => text.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  const [b, m, t] = [lines(base), lines(mine), lines(theirs)];
  const [inBase, inMine] = [new Set(b), new Set(m)];
  const out = t.filter(l => !l.trim() || inMine.has(l) || !inBase.has(l));
  const have = new Set(out);
  m.forEach((l, i) => {
    if (!l.trim() || have.has(l) || inBase.has(l)) return;
    // After the line it follows here, so it stays under its heading.
    const before = m.slice(0, i).reverse().find(x => x.trim() && have.has(x));
    out.splice(before === undefined ? out.length : out.lastIndexOf(before) + 1, 0, l);
    have.add(l);
  });
  return `${out.join('\n')}\n`;
}

module.exports = { INDEX, memoryDir, validNote, blobId, readNotes, writeNote, mergeNotes, mergeIndex };
