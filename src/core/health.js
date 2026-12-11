'use strict';
const net = require('net');

// Protocol-aware probes. A plain TCP connect to an `ssh -L` listener always succeeds locally, even
// when the far side is dead, so a real health check has to see the remote end answer.
const PROBES = {
  postgres: { send: Buffer.from([0, 0, 0, 8, 4, 0xd2, 0x16, 0x2f]), accept: (b) => b[0] === 0x53 || b[0] === 0x4e }, // SSLRequest -> 'S' | 'N'
  redis: { send: 'PING\r\n', accept: (b) => b[0] === 0x2b || b[0] === 0x2d },                                  // +PONG | -NOAUTH …
  mysql: { send: null, accept: (b) => b.length >= 5 && (b[4] === 0x0a || b[4] === 0xff) },                     // server greeting
  elasticsearch: { send: 'GET / HTTP/1.0\r\n\r\n', accept: (b) => b.toString('latin1', 0, 5) === 'HTTP/' },
};

/**
 * Check a tunnel end to end. Resolves { ok, ms, detail } and never rejects.
 * ms is the round-trip through the tunnel for protocols we can talk; null otherwise.
 * Unknown protocols: healthy if the connection stays open for `settleMs` (remote refused => closes at once).
 */
function checkTunnel(type, port, { host = '127.0.0.1', timeout = 4000, settleMs = 700 } = {}) {
  return new Promise((resolve) => {
    const probe = PROBES[type];
    let done = false;
    let t0 = 0;
    let acc = Buffer.alloc(0);
    let settle = null;
    const s = net.connect({ host, port });
    const timer = setTimeout(() => finish(false, 'timeout'), timeout);

    function finish(ok, detail, ms = null) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(settle);
      s.destroy();
      resolve({ ok, ms, detail });
    }

    s.once('connect', () => {
      t0 = Date.now();
      if (probe && probe.send) s.write(probe.send);
      if (!probe) settle = setTimeout(() => finish(true, 'open'), settleMs);
    });
    s.on('data', (b) => {
      if (!probe) return finish(true, 'data');
      acc = Buffer.concat([acc, b]);
      if (probe.accept(acc)) finish(true, 'ok', Date.now() - t0);
      else if (acc.length >= 64) finish(false, 'unexpected response');
    });
    s.once('close', () => finish(false, 'closed by remote'));
    s.once('error', (e) => finish(false, e.code || e.message));
  });
}

module.exports = { checkTunnel };
