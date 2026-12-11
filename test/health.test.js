'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const { checkTunnel } = require('../src/core/health');

function server(onConn) {
  return new Promise((resolve) => {
    const srv = net.createServer(onConn);
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

test('postgres: answers the SSLRequest with S', async () => {
  const { srv, port } = await server((s) => s.once('data', (d) => { if (d.length === 8) s.write('S'); }));
  const r = await checkTunnel('postgres', port);
  srv.close();
  assert.equal(r.ok, true);
  assert.equal(typeof r.ms, 'number');
});

test('postgres: a listener that accepts then closes (dead far side) is unhealthy', async () => {
  const { srv, port } = await server((s) => s.end());
  const r = await checkTunnel('postgres', port);
  srv.close();
  assert.equal(r.ok, false);
  assert.match(r.detail, /closed|ECONNRESET/);
});

test('redis: any RESP reply counts as alive', async () => {
  const { srv, port } = await server((s) => s.once('data', () => s.write('-NOAUTH Authentication required.\r\n')));
  const r = await checkTunnel('redis', port);
  srv.close();
  assert.equal(r.ok, true);
});

test('mysql: server greeting is recognised', async () => {
  const { srv, port } = await server((s) => s.write(Buffer.from([0x4a, 0, 0, 0, 0x0a, 0x38, 0x2e])));
  const r = await checkTunnel('mysql', port);
  srv.close();
  assert.equal(r.ok, true);
});

test('generic TCP: stays open = healthy, closes immediately = unhealthy', async () => {
  const open = await server(() => {});
  assert.equal((await checkTunnel('mongodb', open.port, { settleMs: 80 })).ok, true);
  open.srv.close();
  const closing = await server((s) => s.destroy());
  assert.equal((await checkTunnel('mongodb', closing.port, { settleMs: 300 })).ok, false);
  closing.srv.close();
});

test('nothing listening is unhealthy', async () => {
  const { srv, port } = await server(() => {});
  await new Promise((r) => srv.close(r));
  assert.equal((await checkTunnel('postgres', port)).ok, false);
});

test('silent server times out', async () => {
  const { srv, port } = await server(() => {});
  const r = await checkTunnel('postgres', port, { timeout: 150 });
  srv.close();
  assert.deepEqual([r.ok, r.detail], [false, 'timeout']);
});
