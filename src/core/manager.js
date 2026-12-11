'use strict';
const { EventEmitter } = require('events');
const { buildArgs } = require('./command');
const { diagnose } = require('./diagnose');

const RESET_RETRIES_AFTER_MS = 60_000;
const START_TIMEOUT_MS = 120_000;
const MAX_LOG_CHARS = 20_000;

/**
 * Owns the gcloud child processes. All side effects (spawn, port probing, killing,
 * timing) are injectable so the state machine can be unit-tested.
 *
 * States: stopped | starting | running | reconnecting | stopping | error
 */
class TunnelManager extends EventEmitter {
  constructor(opts) {
    super();
    this.spawn = opts.spawn;
    this.probe = opts.probe;
    this.pickPort = opts.pickPort;
    this.kill = opts.kill;
    this.getEnv = opts.getEnv;
    this.getSettings = opts.getSettings;
    this.getCommand = opts.getCommand || (() => 'gcloud');
    this.fileLog = opts.fileLog || (() => {});
    this.pollMs = opts.pollMs ?? 1000;
    this.minuteMs = opts.minuteMs ?? 60_000;
    this.createProxy = opts.createProxy;
    this.statsMs = opts.statsMs ?? 2000;
    this.health = opts.health || (async () => ({ ok: true, ms: null }));
    this.healthIntervalMs = opts.healthIntervalMs ?? 30_000;
    this.healthFirstMs = opts.healthFirstMs ?? 4_000;
    this.healthFailLimit = opts.healthFailLimit ?? 3;
    this.startTimeoutMs = opts.startTimeoutMs ?? START_TIMEOUT_MS;
    this.backoff = opts.backoff || ((n) => Math.min(2000 * n, 10_000));
    this.runs = new Map();   // id -> active run
    this.states = new Map(); // id -> last public state
    this.logs = new Map();   // id -> last output (kept after a run ends)
  }

  getState(id) { return this.states.get(id) || { id, state: 'stopped' }; }
  allStates() { return Object.fromEntries([...this.states.entries()]); }
  getLog(id) { return this.logs.get(id) || ''; }
  activeCount() { return [...this.states.values()].filter((s) => s.state === 'running' || s.state === 'starting' || s.state === 'reconnecting').length; }

  _set(id, patch) {
    const prev = this.getState(id);
    const next = { ...prev, ...patch, id };
    if (patch.state && patch.state !== prev.state && !('since' in patch)) next.since = Date.now();
    if (patch.state && patch.state !== 'running') next.health = null;
    this.states.set(id, next);
    this.emit('state', next, prev);
  }

  _append(run, text) {
    const id = run.tunnel.id;
    const merged = ((this.logs.get(id) || '') + text).slice(-MAX_LOG_CHARS);
    this.logs.set(id, merged);
    run.output = (run.output + text).slice(-MAX_LOG_CHARS);
    this.fileLog(id, text);
  }

  _finish(run, state, message = '') {
    const id = run.tunnel.id;
    run.timers.forEach((t) => { clearTimeout(t); clearInterval(t); });
    run.timers.clear();
    this._clearHealth(run);
    const proxy = run.proxy;
    run.proxy = null;
    run.statTimer = null;
    // Report the final state only after the listener is really closed, so an immediate
    // restart cannot hit "port already in use".
    const done = () => {
      if (this.runs.get(id) === run) this.runs.delete(id);
      this._set(id, { state, message, stats: null, idleAt: null, localPort: state === 'error' ? run.localPort : null });
    };
    if (proxy) Promise.resolve(proxy.stop()).catch(() => {}).then(done);
    else done();
  }

  async start(tunnel) {
    const id = tunnel.id;
    if (this.runs.has(id)) return;
    const run = { tunnel: { ...tunnel }, proc: null, output: '', stopped: false, retries: 0, timers: new Set(), localPort: 0, runningAt: 0, autoStopArmed: false };
    this.runs.set(id, run);
    this.logs.set(id, '');
    this._set(id, { state: 'starting', message: '', localPort: null, since: Date.now() });
    try {
      if (tunnel.localPort) {
        if (await this.probe(tunnel.localPort)) throw new Error(`Local port ${tunnel.localPort} is already in use`);
        run.localPort = tunnel.localPort;
      } else {
        run.localPort = await this.pickPort();
      }
    } catch (e) {
      return this._finish(run, 'error', e.message);
    }
    if (run.stopped) return this._finish(run, 'stopped');
    try {
      run.internalPort = await this.pickPort();
    } catch (e) {
      return this._finish(run, 'error', e.message);
    }
    if (run.stopped) return this._finish(run, 'stopped');
    this._set(id, { localPort: run.localPort });
    this._launch(run, false);
  }

  _launch(run, reconnect) {
    const id = run.tunnel.id;
    const args = buildArgs(run.tunnel, run.internalPort);
    this._append(run, `\n$ gcloud ${args.join(' ')}\n`);
    let proc;
    try {
      proc = this.spawn(this.getCommand(), args, {
        env: this.getEnv(), detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch (e) {
      return this._finish(run, 'error', e.message);
    }
    run.proc = proc;
    run.exited = false;
    run.failReason = '';
    run.attemptOutput = '';
    const onData = (d) => { run.attemptOutput = (run.attemptOutput + d).slice(-MAX_LOG_CHARS); this._append(run, String(d)); };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);

    const startedAt = Date.now();
    const poll = setInterval(async () => {
      if (run.proc !== proc || run.stopped) return clearInterval(poll);
      if (await this.probe(run.internalPort)) {
        clearInterval(poll);
        if (run.proc !== proc || run.stopped) return;
        try {
          await this._ensureProxy(run);
        } catch (e) {
          run.failReason = e.code === 'EADDRINUSE' ? `Local port ${run.localPort} is already in use` : `Could not listen on port ${run.localPort}: ${e.message}`;
          this.kill(proc, 'SIGTERM');
          return;
        }
        if (run.proc !== proc || run.stopped) return;
        run.runningAt = Date.now();
        this._set(id, { state: 'running', message: '' });
        this._armAutoStop(run);
        this._startHealth(run, proc);
        this._startStats(run);
      } else if (Date.now() - startedAt > this.startTimeoutMs) {
        clearInterval(poll);
        run.failReason = 'Timed out waiting for the tunnel to open';
        this.kill(proc, 'SIGTERM');
      }
    }, this.pollMs);
    run.timers.add(poll);

    proc.on('error', (err) => {
      clearInterval(poll);
      run.exited = true;
      const msg = err.code === 'ENOENT' ? 'gcloud not found. Install the Google Cloud SDK or set its path in Settings.' : err.message;
      this._finish(run, 'error', msg);
    });

    proc.on('exit', (code, sig) => {
      clearInterval(poll);
      run.exited = true;
      run.proc = null;
      this._append(run, `\n[exit code=${code} signal=${sig}]\n`);
      if (run.stopped) return this._finish(run, 'stopped');

      this._clearHealth(run);
      run.proxy?.setReady(false);
      const unhealthy = run.unhealthyKill;
      run.unhealthyKill = false;
      if (!unhealthy && run.runningAt && Date.now() - run.runningAt > RESET_RETRIES_AFTER_MS) run.retries = 0;
      run.runningAt = 0;
      const diag = run.failReason ? { fatal: true, message: run.failReason }
        : unhealthy ? { fatal: false, message: 'Health check failed, restarting the tunnel.' }
        : diagnose(run.attemptOutput);
      const settings = this.getSettings();
      if (diag.fatal || !settings.autoReconnect || run.retries >= settings.maxReconnectAttempts) {
        return this._finish(run, 'error', diag.message || `gcloud exited (${code})`);
      }
      run.retries += 1;
      this._set(id, { state: 'reconnecting', message: `Dropped, reconnecting (${run.retries}/${settings.maxReconnectAttempts}). ${diag.message || 'The tunnel process ended unexpectedly.'}` });
      const t = setTimeout(() => {
        run.timers.delete(t);
        if (!run.stopped) this._launch(run, true);
      }, this.backoff(run.retries));
      run.timers.add(t);
    });
  }

  async _ensureProxy(run) {
    if (!this.createProxy) return;
    if (!run.proxy) {
      const proxy = this.createProxy({ listenPort: run.localPort, targetPort: run.internalPort });
      await proxy.start();
      run.proxy = proxy;
    }
    run.proxy.setReady(true);
  }

  /** Publish connection/traffic stats and enforce the idle limit (no data for N minutes). */
  _startStats(run) {
    if (!run.proxy || run.statTimer) return;
    const id = run.tunnel.id;
    const idleMs = (run.tunnel.idleStopMinutes || 0) * this.minuteMs;
    const since = Date.now();
    run.statTimer = setInterval(() => {
      if (run.stopped || !run.proxy) return;
      const st = run.proxy.stats();
      const last = Math.max(st.lastActivity, since);
      this._set(id, { stats: st, idleAt: idleMs ? last + idleMs : null });
      if (idleMs && Date.now() - last > idleMs) {
        this.emit('idlestop', run.tunnel);
        this.stop(id);
      }
    }, this.statsMs);
    run.timers.add(run.statTimer);
  }

  _clearHealth(run) {
    (run.healthTimers || []).forEach((t) => { clearTimeout(t); clearInterval(t); });
    run.healthTimers = [];
  }

  /** Periodically verify the tunnel really carries traffic; restart it after repeated failures. */
  _startHealth(run, proc) {
    if (!this.getSettings().healthCheck) return;
    const id = run.tunnel.id;
    run.healthFails = 0;
    const stale = () => run.stopped || run.proc !== proc;
    const tick = async () => {
      if (stale()) return;
      let r;
      try { r = await this.health(run.tunnel, run.internalPort); } catch (e) { r = { ok: false, detail: e.message }; }
      if (stale()) return;
      if (r.ok) {
        run.healthFails = 0;
        this._set(id, { health: { ok: true, ms: r.ms ?? null, at: Date.now(), fails: 0 } });
        return;
      }
      run.healthFails += 1;
      this._set(id, { health: { ok: false, detail: r.detail, at: Date.now(), fails: run.healthFails } });
      this._append(run, `\n[health check failed ${run.healthFails}/${this.healthFailLimit}: ${r.detail}]\n`);
      if (run.healthFails >= this.healthFailLimit) {
        run.unhealthyKill = true;
        this._append(run, '\n[restarting tunnel after repeated health check failures]\n');
        this.kill(proc, 'SIGTERM');
      }
    };
    run.healthTimers = [setTimeout(tick, this.healthFirstMs), setInterval(tick, this.healthIntervalMs)];
  }

  _armAutoStop(run) {
    const mins = run.tunnel.autoStopMinutes;
    if (!mins || run.autoStopArmed) return;
    run.autoStopArmed = true;
    const t = setTimeout(() => {
      this.emit('autostop', run.tunnel);
      this.stop(run.tunnel.id);
    }, mins * this.minuteMs);
    run.timers.add(t);
    this._set(run.tunnel.id, { autoStopAt: Date.now() + mins * this.minuteMs });
  }

  stop(id) {
    const run = this.runs.get(id);
    if (!run) return;
    run.stopped = true;
    run.timers.forEach((t) => { clearTimeout(t); clearInterval(t); });
    run.timers.clear();
    this._clearHealth(run);
    run.proxy?.setReady(false);
    if (run.proc && !run.exited) {
      this._set(id, { state: 'stopping', message: '' });
      const proc = run.proc;
      this.kill(proc, 'SIGTERM');
      const t = setTimeout(() => { if (!run.exited) this.kill(proc, 'SIGKILL'); }, 3000);
      t.unref?.();
    } else {
      this._finish(run, 'stopped');
    }
  }

  stopAll() { [...this.runs.keys()].forEach((id) => this.stop(id)); }
}

/** Kill the whole process group (gcloud spawns ssh/python children). */
function killTree(proc, signal = 'SIGTERM') {
  try {
    if (process.platform === 'win32') proc.kill(signal);
    else process.kill(-proc.pid, signal);
  } catch {
    try { proc.kill(signal); } catch { /* already gone */ }
  }
}

module.exports = { TunnelManager, killTree };
