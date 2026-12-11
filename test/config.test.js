'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { validateTunnel, normalizeConfig, ConfigStore } = require('../src/core/config');

const good = {
  label: 'Dev DB', group: 'Dev', type: 'postgres', mode: 'ssh-forward', project: 'my-project-dev',
  zone: 'us-central1-a', instance: 'bastion', remoteHost: '10.0.0.5', remotePort: 5432, localPort: 5446,
};
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'iap-')), 'config.json');

test('accepts a valid tunnel and assigns an id', () => {
  const { value, errors } = validateTunnel(good);
  assert.deepEqual(errors, {});
  assert.match(value.id, /^dev-db-[0-9a-f]{4}$/);
});

test('empty local port means auto (0)', () => {
  assert.equal(validateTunnel({ ...good, localPort: '' }).value.localPort, 0);
});

test('rejects values that could be parsed as gcloud options', () => {
  for (const field of ['project', 'zone', 'instance', 'remoteHost']) {
    const { errors } = validateTunnel({ ...good, [field]: '--impersonate-service-account=x' });
    assert.ok(errors[field], `${field} should be rejected`);
  }
  assert.ok(validateTunnel({ ...good, instance: 'a b' }).errors.instance);
  assert.ok(validateTunnel({ ...good, remoteHost: '10.0.0.5; rm -rf /' }).errors.remoteHost);
});

test('rejects bad ports', () => {
  assert.ok(validateTunnel({ ...good, remotePort: 0 }).errors.remotePort);
  assert.ok(validateTunnel({ ...good, remotePort: 70000 }).errors.remotePort);
  assert.ok(validateTunnel({ ...good, localPort: 80 }).errors.localPort);
});

test('iap-direct does not need a remote host', () => {
  const { errors, value } = validateTunnel({ ...good, mode: 'iap-direct', remoteHost: '' });
  assert.deepEqual(errors, {});
  assert.equal(value.remoteHost, '');
});

test('normalizeConfig drops invalid tunnels with a warning and fixes duplicate ids', () => {
  const t1 = validateTunnel(good).value;
  const { config, warnings } = normalizeConfig({ tunnels: [t1, { ...t1 }, { label: 'bad' }] });
  assert.equal(config.tunnels.length, 2);
  assert.notEqual(config.tunnels[0].id, config.tunnels[1].id);
  assert.equal(warnings.length, 1);
});

test('store: upsert, port conflicts, persistence, 0600 permissions', () => {
  const file = tmp();
  const s = new ConfigStore(file).load();
  const a = s.upsert(good);
  assert.ok(a.ok);
  const clash = s.upsert({ ...good, label: 'Other' });
  assert.equal(clash.ok, false);
  assert.match(clash.errors.localPort, /already used/);
  assert.ok(s.upsert({ ...a.tunnel, label: 'Renamed' }).ok, 'editing keeps its own port');
  assert.equal(new ConfigStore(file).load().tunnels[0].label, 'Renamed');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('store: corrupt file is backed up, not lost', () => {
  const file = tmp();
  fs.writeFileSync(file, '{nope');
  const s = new ConfigStore(file).load();
  assert.equal(s.tunnels.length, 0);
  assert.match(s.warnings[0], /not valid JSON/);
  assert.ok(fs.readdirSync(path.dirname(file)).some((f) => f.includes('corrupt')));
});

test('store: import merges, regenerates clashing ids, resets clashing ports', () => {
  const s = new ConfigStore(tmp()).load();
  const a = s.upsert(good).tunnel;
  const r = s.importJson(JSON.stringify({ tunnels: [a] }));
  assert.equal(r.added, 1);
  assert.equal(s.tunnels.length, 2);
  assert.notEqual(s.tunnels[0].id, s.tunnels[1].id);
  assert.equal(s.tunnels[1].localPort, 0);
  assert.equal(s.importJson('nope').ok, false);
});

test('settings are validated', () => {
  const s = new ConfigStore(tmp()).load();
  const out = s.saveSettings({ maxReconnectAttempts: 'abc', forceIPv4: false, bogus: 1 });
  assert.equal(out.maxReconnectAttempts, 5);
  assert.equal(out.forceIPv4, false);
  assert.equal('bogus' in out, false);
});

test('production tunnels cannot auto-start', () => {
  assert.ok(validateTunnel({ ...good, protected: true, autoStart: true }).errors.autoStart);
  assert.deepEqual(validateTunnel({ ...good, autoStart: true }).errors, {});
});

test('new settings have safe defaults and survive normalisation', () => {
  const s = new ConfigStore(tmp()).load();
  assert.equal(s.settings.healthCheck, true);
  assert.equal(s.settings.launchAtLogin, false);
  assert.equal(s.saveSettings({ launchAtLogin: true }).launchAtLogin, true);
});
