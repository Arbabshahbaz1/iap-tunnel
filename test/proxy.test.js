'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const { TunnelProxy } = require('../src/core/proxy');
const { freePort } = require('../src/core/ports');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function echoServer() {
  const srv = net.createServer((s) => s.pipe(s));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { srv, port: srv.address().port };
}
function roundTrip(port, msg) {
  return new Promise((resolve, reject) => {
    const c = net.connect(port, '127.0.0.1', () => c.write(msg));
    c.once('data', (d) => { c.end(); resolve(String(d)); });
    c.once('error', () => resolve(null));
    c.once('close', () => resolve(null));
  });
}

test('forwards traffic both ways and counts bytes and connections', async () => {
  const echo = await echoServer();
  const listenPort = await freePort();
  const p = new TunnelProxy({ listenPort, targetPort: echo.port });
  await p.start();
  p.setReady(true);
  assert.equal(await roundTrip(listenPort, 'hello'), 'hello');
  await sleep(30);
  const st = p.stats();
  assert.equal(st.total, 1);
  assert.equal(st.bytesOut, 5);
  assert.equal(st.bytesIn, 5);
  assert.equal(st.connections, 0);
  await p.stop();
  echo.srv.close();
});

test('tracks open connections', async () => {
  const echo = await echoServer();
  const listenPort = await freePort();
  const p = new TunnelProxy({ listenPort, targetPort: echo.port });
  await p.start(); p.setReady(true);
  const c1 = net.connect(listenPort, '127.0.0.1');
  const c2 = net.connect(listenPort, '127.0.0.1');
  await sleep(60);
  assert.equal(p.stats().connections, 2);
  c1.destroy(); c2.destroy();
  await sleep(60);
  assert.equal(p.stats().connections, 0);
  await p.stop(); echo.srv.close();
});

test('drops clients while not ready and cuts live ones when set not ready', async () => {
  const echo = await echoServer();
  const listenPort = await freePort();
  const p = new TunnelProxy({ listenPort, targetPort: echo.port });
  await p.start();
  assert.equal(await roundTrip(listenPort, 'x'), null, 'not ready => dropped');
  p.setReady(true);
  const c = net.connect(listenPort, '127.0.0.1');
  let closed = false; c.on('close', () => { closed = true; });
  await sleep(50);
  p.setReady(false);
  await sleep(50);
  assert.equal(closed, true);
  await p.stop(); echo.srv.close();
});

test('start rejects when the port is taken', async () => {
  const holder = net.createServer();
  await new Promise((r) => holder.listen(0, '127.0.0.1', r));
  const p = new TunnelProxy({ listenPort: holder.address().port, targetPort: 1 });
  await assert.rejects(p.start(), { code: 'EADDRINUSE' });
  holder.close();
});

test('stop frees the port immediately for reuse', async () => {
  const echo = await echoServer();
  const listenPort = await freePort();
  const p = new TunnelProxy({ listenPort, targetPort: echo.port });
  await p.start(); p.setReady(true);
  await p.stop();
  const again = new TunnelProxy({ listenPort, targetPort: echo.port });
  await again.start();
  await again.stop(); echo.srv.close();
});

test('half-close: a client that sends then ends still receives the reply', async () => {
  // Server answers only after it sees the client's FIN (like `printf ... | nc`).
  const srv = net.createServer({ allowHalfOpen: true }, (s) => {
    let got = '';
    s.on('data', (b) => { got += b; });
    s.on('end', () => s.end(`reply:${got}`));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const listenPort = await freePort();
  const p = new TunnelProxy({ listenPort, targetPort: srv.address().port });
  await p.start(); p.setReady(true);
  const reply = await new Promise((resolve) => {
    let out = '';
    const c = net.connect({ port: listenPort, host: '127.0.0.1', allowHalfOpen: true }, () => { c.write('abc'); c.end(); });
    c.on('data', (b) => { out += b; });
    c.on('close', () => resolve(out));
    setTimeout(() => { c.destroy(); resolve(out); }, 3000);
  });
  assert.equal(reply, 'reply:abc');
  await p.stop(); srv.close();
});
