'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { TunnelManager } = require('../src/core/manager');

const tunnel = { id: 't1', label: 'T', mode: 'ssh-forward', project: 'p-12345', zone: 'us-central1-a', instance: 'b', remoteHost: '10.0.0.1', remotePort: 5432, localPort: 0, autoStopMinutes: 0 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 1500) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await sleep(5); }
  assert.fail('condition not met in time');
}

function rig(settings = {}, extra = {}) {
  const calls = [];
  const ctx = { portOpen: false, calls, nextPort: 40000 };
  const spawn = (cmd, args) => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.pid = 99999999;
    calls.push({ cmd, args, proc: p });
    return p;
  };
  // Never signal real process groups from tests.
  const kill = (proc) => setImmediate(() => proc.emit('exit', null, 'SIGTERM'));
  ctx.proxyStats = { connections: 0, total: 0, bytesIn: 0, bytesOut: 0, lastActivity: Date.now() };
  ctx.proxies = [];
  ctx.proxyStartError = null;
  const createProxy = (o) => {
    const px = { o, ready: false, stopped: false,
      async start() { if (ctx.proxyStartError) throw ctx.proxyStartError; },
      setReady(v) { px.ready = v; }, stats: () => ctx.proxyStats, async stop() { px.stopped = true; } };
    ctx.proxies.push(px);
    return px;
  };
  const m = new TunnelManager({
    spawn, kill, createProxy: extra.useProxy ? createProxy : undefined, probe: async () => ctx.portOpen, pickPort: async () => ctx.nextPort++,
    getEnv: () => ({}), getSettings: () => ({ autoReconnect: true, maxReconnectAttempts: 2, healthCheck: true, ...settings }),
    pollMs: 5, minuteMs: 30, backoff: () => 5, startTimeoutMs: 200,
    healthFirstMs: 5, healthIntervalMs: 10, healthFailLimit: 3, statsMs: 5, ...extra,
  });
  ctx.m = m;
  ctx.states = [];
  m.on('state', (s) => ctx.states.push(s.state));
  return ctx;
}

test('starts, becomes running once the port opens, and stops cleanly', async () => {
  const c = rig();
  await c.m.start(tunnel);
  assert.equal(c.m.getState('t1').state, 'starting');
  assert.equal(c.m.getState('t1').localPort, 40000);
  c.portOpen = true;
  await waitFor(() => c.m.getState('t1').state === 'running');
  c.m.stop('t1');
  await waitFor(() => c.m.getState('t1').state === 'stopped');
  assert.equal(c.calls.length, 1);
  assert.ok(c.states.includes('stopping'));
});

test('reconnects after an unexpected exit', async () => {
  const c = rig();
  c.portOpen = true;
  await c.m.start(tunnel);
  await waitFor(() => c.m.getState('t1').state === 'running');
  c.calls[0].proc.stderr.emit('data', 'Connection reset');
  c.calls[0].proc.emit('exit', 255, null);
  await waitFor(() => c.states.includes('reconnecting'));
  await waitFor(() => c.calls.length === 2);
  await waitFor(() => c.m.getState('t1').state === 'running');
  c.m.stop('t1');
});

test('gives up after maxReconnectAttempts', async () => {
  const c = rig({ maxReconnectAttempts: 2 });
  await c.m.start(tunnel);
  for (let i = 0; i < 3; i++) {
    await waitFor(() => c.calls.length === i + 1);
    c.calls[i].proc.emit('exit', 255, null);
  }
  await waitFor(() => c.m.getState('t1').state === 'error');
  assert.equal(c.calls.length, 3);
});

test('fatal errors are not retried and show a hint', async () => {
  const c = rig();
  await c.m.start(tunnel);
  c.calls[0].proc.stderr.emit('data', 'ERROR: Reauthentication required.');
  c.calls[0].proc.emit('exit', 1, null);
  await waitFor(() => c.m.getState('t1').state === 'error');
  assert.match(c.m.getState('t1').message, /Login/);
  assert.equal(c.calls.length, 1);
});

test('stop during reconnect backoff cancels the retry', async () => {
  const c = rig();
  c.m.backoff = () => 100;
  await c.m.start(tunnel);
  c.calls[0].proc.emit('exit', 255, null);
  await waitFor(() => c.m.getState('t1').state === 'reconnecting');
  c.m.stop('t1');
  await waitFor(() => c.m.getState('t1').state === 'stopped');
  await sleep(150);
  assert.equal(c.calls.length, 1);
});

test('refuses a fixed local port that is already in use', async () => {
  const c = rig();
  c.portOpen = true;
  await c.m.start({ ...tunnel, localPort: 5446 });
  assert.equal(c.m.getState('t1').state, 'error');
  assert.match(c.m.getState('t1').message, /already in use/);
  assert.equal(c.calls.length, 0);
});

test('missing gcloud binary reports a clear error', async () => {
  const c = rig();
  await c.m.start(tunnel);
  c.calls[0].proc.emit('error', Object.assign(new Error('x'), { code: 'ENOENT' }));
  assert.match(c.m.getState('t1').message, /gcloud not found/);
});

test('auto-stop closes the tunnel after its time limit', async () => {
  const c = rig();
  c.portOpen = true;
  let fired = null;
  c.m.on('autostop', (t) => { fired = t.id; });
  await c.m.start({ ...tunnel, autoStopMinutes: 1 });
  await waitFor(() => c.m.getState('t1').state === 'running');
  assert.ok(c.m.getState('t1').autoStopAt > Date.now());
  await waitFor(() => c.m.getState('t1').state === 'stopped');
  assert.equal(fired, 't1');
});

test('keeps the last log after the run ends', async () => {
  const c = rig();
  await c.m.start(tunnel);
  c.calls[0].proc.stderr.emit('data', 'ERROR: Reauthentication required.');
  c.calls[0].proc.emit('exit', 1, null);
  await waitFor(() => c.m.getState('t1').state === 'error');
  assert.match(c.m.getLog('t1'), /Reauthentication/);
});

test('drop message does not leak the internal exit marker', async () => {
  const c = rig();
  await c.m.start(tunnel);
  c.calls[0].proc.emit('exit', null, 'SIGKILL');
  await waitFor(() => c.m.getState('t1').state === 'reconnecting');
  assert.doesNotMatch(c.m.getState('t1').message, /\[exit/);
  assert.match(c.m.getState('t1').message, /ended unexpectedly/);
  c.m.stop('t1');
});

test('health: records latency while running', async () => {
  const c = rig({}, { health: async () => ({ ok: true, ms: 12 }) });
  c.portOpen = true;
  await c.m.start(tunnel);
  await waitFor(() => c.m.getState('t1').health?.ok === true);
  assert.equal(c.m.getState('t1').health.ms, 12);
  c.m.stop('t1');
  await waitFor(() => c.m.getState('t1').state === 'stopped');
  assert.equal(c.m.getState('t1').health, null);
});

test('health: repeated failures restart a zombie tunnel', async () => {
  const c = rig({}, { health: async () => ({ ok: false, detail: 'closed by remote' }) });
  c.portOpen = true;
  await c.m.start(tunnel);
  await waitFor(() => c.calls.length === 1 && c.m.getState('t1').state === 'running');
  // fake kill emits exit, so the manager should relaunch on its own
  await waitFor(() => c.calls.length >= 2);
  assert.match(c.m.getLog('t1'), /restarting tunnel after repeated health check failures/);
  assert.ok(c.states.includes('reconnecting'));
  c.m.stop('t1');
});

test('health: unhealthy restarts count toward the retry limit', async () => {
  const c = rig({ maxReconnectAttempts: 1 }, { health: async () => ({ ok: false, detail: 'x' }) });
  c.portOpen = true;
  await c.m.start(tunnel);
  await waitFor(() => c.m.getState('t1').state === 'error', 3000);
  assert.ok(c.calls.length <= 2);
});

test('health: disabled by setting', async () => {
  let called = 0;
  const c = rig({ healthCheck: false }, { health: async () => { called++; return { ok: false }; } });
  c.portOpen = true;
  await c.m.start(tunnel);
  await waitFor(() => c.m.getState('t1').state === 'running');
  await sleep(60);
  assert.equal(called, 0);
  c.m.stop('t1');
});

test('proxy: user port is served by the proxy and gcloud uses a different internal port', async () => {
  const c = rig({}, { useProxy: true });
  await c.m.start(tunnel);
  c.portOpen = true;
  await waitFor(() => c.m.getState('t1').state === 'running');
  const px = c.proxies[0];
  assert.equal(px.o.listenPort, 40000);
  assert.notEqual(px.o.targetPort, px.o.listenPort);
  const L = c.calls[0].args[c.calls[0].args.indexOf('-L') + 1];
  assert.ok(L.startsWith(`${px.o.targetPort}:`), 'gcloud forwards the internal port');
  assert.equal(px.ready, true);
  c.m.stop('t1');
  await waitFor(() => c.m.getState('t1').state === 'stopped');
  assert.equal(px.stopped, true);
});

test('proxy: stays up across a reconnect but refuses clients meanwhile', async () => {
  const c = rig({}, { useProxy: true });
  c.portOpen = true;
  await c.m.start(tunnel);
  await waitFor(() => c.m.getState('t1').state === 'running');
  c.calls[0].proc.emit('exit', 255, null);
  await waitFor(() => c.m.getState('t1').state === 'reconnecting');
  assert.equal(c.proxies[0].ready, false);
  await waitFor(() => c.calls.length === 2 && c.m.getState('t1').state === 'running');
  assert.equal(c.proxies.length, 1, 'same proxy reused');
  assert.equal(c.proxies[0].ready, true);
  c.m.stop('t1');
});

test('proxy: port taken at listen time is reported clearly', async () => {
  const c = rig({}, { useProxy: true });
  c.proxyStartError = Object.assign(new Error('in use'), { code: 'EADDRINUSE' });
  c.portOpen = true;
  await c.m.start(tunnel);
  await waitFor(() => c.m.getState('t1').state === 'error');
  assert.match(c.m.getState('t1').message, /already in use/);
});

test('stats are published and idle tunnels are closed', async () => {
  const c = rig({}, { useProxy: true });
  c.portOpen = true;
  let idle = null;
  c.m.on('idlestop', (t) => { idle = t.id; });
  c.proxyStats = { connections: 2, total: 2, bytesIn: 10, bytesOut: 20, lastActivity: Date.now() };
  await c.m.start({ ...tunnel, idleStopMinutes: 1 });
  await waitFor(() => c.m.getState('t1').stats?.connections === 2);
  assert.ok(c.m.getState('t1').idleAt > Date.now());
  await waitFor(() => c.m.getState('t1').state === 'stopped', 3000);
  assert.equal(idle, 't1');
});

test('activity keeps an idle tunnel open', async () => {
  const c = rig({}, { useProxy: true });
  c.portOpen = true;
  const iv = setInterval(() => { c.proxyStats = { ...c.proxyStats, lastActivity: Date.now() }; }, 5);
  await c.m.start({ ...tunnel, idleStopMinutes: 1 });
  await waitFor(() => c.m.getState('t1').state === 'running');
  await sleep(120);
  assert.equal(c.m.getState('t1').state, 'running');
  clearInterval(iv);
  c.m.stop('t1');
});
