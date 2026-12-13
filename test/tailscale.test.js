'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseStatus, readStatus } = require('../src/main/tailscale');

const peer = (ID, name, extra = {}) => ({ ID, HostName: name, DNSName: `${name}.tail1.ts.net.`, OS: 'linux', Online: true, TailscaleIPs: ['100.64.0.2', 'fd7a::2'], ...extra });
const status = (extra = {}) => JSON.stringify({ BackendState: 'Running', Peer: { k1: peer('n1', 'server'), k2: peer('n2', 'attic', { Online: false }) }, ...extra });

test('machines come from the status, online first, with their IPv4 address', () => {
  assert.deepEqual(parseStatus(status()).machines.map(m => [m.id, m.name, m.online, m.ip]), [['n1', 'server', true, '100.64.0.2'], ['n2', 'attic', false, '100.64.0.2']]);
});

test('this PC is named as on the tailnet', () => {
  assert.equal(parseStatus(status({ Self: peer('n0', 'laptop', { HostName: 'changes.with.the.isp' }) })).self.name, 'laptop');
});

test('a signed-out or stopped Tailscale is named', () => {
  assert.throws(() => parseStatus(status({ BackendState: 'NeedsLogin' })), { kind: 'signedout' });
  assert.throws(() => parseStatus(status({ BackendState: 'Stopped' })), { kind: 'stopped' });
});

test('a missing Tailscale is reported', async () => {
  await assert.rejects(readStatus({ PATH: '/nonexistent', Path: '/nonexistent', ProgramFiles: '/nonexistent' }), { kind: 'missing' });
});

test('user ids keep every digit, and a tagged machine belongs to nobody', () => {
  const s = parseStatus('{"BackendState":"Running","Self":{"ID":"a","UserID":9007199254740993,"TailscaleIPs":["100.64.0.1"]},"Peer":{"k":{"ID":"b","UserID":9007199254740992,"TailscaleIPs":["100.64.0.2"]},"t":{"ID":"c","UserID":9007199254740993,"Tags":["tag:x"],"TailscaleIPs":["100.64.0.3"]}}}');
  assert.equal(s.self.user, '9007199254740993');
  assert.deepEqual(s.machines.map(m => m.user), ['9007199254740992', null]);
});
