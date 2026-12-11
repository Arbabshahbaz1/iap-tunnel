'use strict';
const net = require('net');
const { EventEmitter } = require('events');

/**
 * Tiny TCP proxy that sits between the user's local port and gcloud's internal port.
 * It exists to give the app real numbers (open connections, bytes, last activity) that
 * `ssh -L` cannot provide, and to keep the user-facing port stable across reconnects.
 */
class TunnelProxy extends EventEmitter {
  constructor({ listenPort, targetPort, host = '127.0.0.1' }) {
    super();
    this.listenPort = listenPort;
    this.targetPort = targetPort;
    this.host = host;
    this.ready = false;
    this.servers = [];
    this.sockets = new Set();
    this.connections = 0;
    this.total = 0;
    this.bytesIn = 0;   // from the remote service to the client
    this.bytesOut = 0;  // from the client to the remote service
    this.lastActivity = Date.now();
  }

  async start() {
    await this._listen('127.0.0.1', true);
    await this._listen('::1', false); // best effort so "localhost" resolving to IPv6 also works
  }

  _listen(host, required) {
    return new Promise((resolve, reject) => {
      const srv = net.createServer({ allowHalfOpen: true }, (c) => this._onClient(c));
      srv.once('error', (e) => (required ? reject(e) : resolve()));
      srv.listen(this.listenPort, host, () => {
        srv.removeAllListeners('error');
        srv.on('error', () => {});
        this.servers.push(srv);
        resolve();
      });
    });
  }

  /** While false (tunnel reconnecting) new clients are dropped immediately. */
  setReady(v) { this.ready = v; if (!v) this.dropAll(); }

  _onClient(client) {
    if (!this.ready) return client.destroy();
    const up = net.connect({ host: this.host, port: this.targetPort, allowHalfOpen: true });
    this.sockets.add(client).add(up);
    this.connections += 1;
    this.total += 1;
    this.lastActivity = Date.now();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      this.connections -= 1;
      this.lastActivity = Date.now();
      client.destroy();
      up.destroy();
      this.sockets.delete(client);
      this.sockets.delete(up);
    };
    client.setKeepAlive(true, 30_000);
    up.setKeepAlive(true, 30_000);
    up.once('connect', () => {
      client.pipe(up);
      up.pipe(client);
      client.on('data', (b) => { this.bytesOut += b.length; this.lastActivity = Date.now(); });
      up.on('data', (b) => { this.bytesIn += b.length; this.lastActivity = Date.now(); });
    });
    client.on('error', close); up.on('error', close);
    client.on('close', close); up.on('close', close);
  }

  dropAll() { for (const s of this.sockets) s.destroy(); }

  stats() {
    return { connections: this.connections, total: this.total, bytesIn: this.bytesIn, bytesOut: this.bytesOut, lastActivity: this.lastActivity };
  }

  async stop() {
    this.ready = false;
    this.dropAll();
    await Promise.all(this.servers.map((s) => new Promise((r) => s.close(r))));
    this.servers = [];
  }
}

module.exports = { TunnelProxy };
