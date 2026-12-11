'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildArgs, connectionStrings } = require('../src/core/command');
const { diagnose } = require('../src/core/diagnose');

const t = { mode: 'ssh-forward', project: 'p-12345', zone: 'us-central1-a', instance: 'bastion', remoteHost: '10.0.0.5', remotePort: 5432, type: 'postgres' };

test('ssh-forward args match the documented gcloud command', () => {
  const a = buildArgs(t, 5446);
  assert.deepEqual(a.slice(0, 7), ['compute', 'ssh', '--project=p-12345', '--zone=us-central1-a', '--tunnel-through-iap', 'bastion', '--']);
  assert.ok(a.includes('-N'));
  assert.equal(a[a.indexOf('-L') + 1], '5446:10.0.0.5:5432');
  assert.ok(a.includes('ServerAliveInterval=15'));
});

test('iap-direct uses start-iap-tunnel', () => {
  const a = buildArgs({ ...t, mode: 'iap-direct' }, 6000);
  assert.deepEqual(a.slice(0, 4), ['compute', 'start-iap-tunnel', 'bastion', '5432']);
  assert.ok(a.includes('--local-host-port=localhost:6000'));
});

test('connection strings', () => {
  assert.deepEqual(connectionStrings(t, 5446), { hostPort: 'localhost:5446', url: 'postgresql://localhost:5446' });
  assert.equal(connectionStrings({ type: 'other' }, 1234).url, 'localhost:1234');
});

test('diagnose classifies common failures', () => {
  assert.equal(diagnose('Reauthentication required.').fatal, true);
  assert.match(diagnose('PERMISSION_DENIED: x').message, /IAP-secured Tunnel User/);
  const net = diagnose('[Errno 51] Network is unreachable');
  assert.equal(net.fatal, false);
  assert.match(net.message, /Force IPv4/);
  assert.equal(diagnose('ERROR: something odd happened').message, 'ERROR: something odd happened');
  assert.equal(diagnose('').message, '');
});
