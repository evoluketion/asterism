'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { progressOf, readSession, writeSession, transcriptDir } = require('../src/main/sessions');
const { tmpDir, put, line } = require('./sync-helpers');

function claudeHome(t) {
  const prev = process.env.CLAUDE_CONFIG_DIR;
  const dir = tmpDir(t);
  process.env.CLAUDE_CONFIG_DIR = dir;
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev; });
  return dir;
}

test('progress is the last real message, whatever bookkeeping follows it', () => {
  const text = line('user', 'u1', 'add tests') + line('assistant', 'u2', 'ok') + '{"type":"last-prompt"}\n{"type":"user","isMeta":true,"uuid":"u3"}\n';
  assert.deepEqual(progressOf(text), { lastUuid: 'u2', lastPrompt: 'add tests' });
  assert.deepEqual(progressOf('{}\n'), { lastUuid: null, lastPrompt: null });
});

test('reading a session skips a half-written line and one with no messages', t => {
  const dir = claudeHome(t);
  put(dir, 'projects/-w/s1.jsonl', line('user', 'u1', 'hi') + '{"type":"assis');
  put(dir, 'projects/-w/s1/subagents/a.jsonl', '{}\n');
  put(dir, 'projects/-w/s2.jsonl', '{}\n');
  const s = readSession('s1');
  assert.equal(s.body.toString(), line('user', 'u1', 'hi'));
  assert.deepEqual(s.files.map(f => f.rel), ['subagents/a.jsonl']);
  assert.equal(readSession('s2'), null);
  assert.equal(readSession('../s1'), null);
});

test('a session is written to the folder Claude uses, or over the copy already here', t => {
  const dir = claudeHome(t);
  const cwd = tmpDir(t);
  writeSession({ id: 's1', body: Buffer.from('new\n'), files: [{ rel: 'subagents/a.jsonl', body: Buffer.from('x') }] }, cwd);
  assert.equal(fs.readFileSync(path.join(transcriptDir(cwd), 's1.jsonl'), 'utf8'), 'new\n');
  assert.ok(fs.existsSync(path.join(transcriptDir(cwd), 's1', 'subagents', 'a.jsonl')));
  put(dir, 'projects/-old/s2.jsonl', 'old\n');
  writeSession({ id: 's2', body: Buffer.from('new\n'), files: [] }, cwd);
  assert.equal(fs.readFileSync(path.join(dir, 'projects/-old/s2.jsonl'), 'utf8'), 'new\n');
  assert.throws(() => writeSession({ id: 's3', body: Buffer.from(''), files: [{ rel: '../../x', body: Buffer.from('') }] }, cwd), /Bad path/);
});
