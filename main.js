'use strict';
const { app, BrowserWindow, ipcMain, dialog, clipboard, Notification, Tray, Menu, nativeImage, shell } = require('electron');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { ConfigStore, TYPES, MODES, PATTERNS } = require('./src/core/config');
const { connectionStrings } = require('./src/core/command');
const { TunnelManager, killTree } = require('./src/core/manager');
const { probePort, freePort } = require('./src/core/ports');
const { checkTunnel } = require('./src/core/health');
const { AuditLog, toCsv } = require('./src/core/audit');
const { TunnelProxy } = require('./src/core/proxy');
const { checkStart } = require('./src/core/guard');

if (!app.requestSingleInstanceLock()) app.quit();

const userData = app.getPath('userData');
const LOG_DIR = process.platform === 'darwin'
  ? path.join(app.getPath('home'), 'Library', 'Logs', 'IAP Tunnel')
  : path.join(userData, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'tunnel.log');
const store = new ConfigStore(path.join(userData, 'config.json'));
const audit = new AuditLog(path.join(userData, 'audit.jsonl'));
let win = null;
let tray = null;
let quitting = false;

function fileLog(id, text) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const stamp = new Date().toISOString();
    fs.appendFileSync(LOG_FILE, String(text).split('\n').filter(Boolean).map((l) => `${stamp} [${id}] ${l}\n`).join(''));
  } catch { /* logging must never break tunnels */ }
}

// ---- environment for gcloud -------------------------------------------------
const home = app.getPath('home');
const EXTRA_PATHS = process.platform === 'win32' ? [] : [
  '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin',
  `${home}/google-cloud-sdk/bin`, '/usr/local/share/google-cloud-sdk/bin', '/opt/homebrew/share/google-cloud-sdk/bin',
  '/snap/bin',
];

// Workaround: forcing gcloud's Python onto IPv4 fixes random "Errno 51 Network is
// unreachable" failures when IPv6 to tunnel.cloudproxy.app is broken (common with VPNs).
function ensureIPv4Shim() {
  const dir = path.join(userData, 'v4');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'sitecustomize.py'), [
    'import socket',
    '_orig = socket.getaddrinfo',
    'def _v4(host, port, family=0, type=0, proto=0, flags=0):',
    '    return _orig(host, port, socket.AF_INET, type, proto, flags)',
    'socket.getaddrinfo = _v4',
    '',
  ].join('\n'));
  return dir;
}

function buildEnv() {
  const env = { ...process.env, PATH: [...EXTRA_PATHS, process.env.PATH || ''].join(path.delimiter) };
  if (store.settings.forceIPv4) {
    env.PYTHONPATH = [ensureIPv4Shim(), process.env.PYTHONPATH].filter(Boolean).join(path.delimiter);
    env.CLOUDSDK_PYTHON_SITEPACKAGES = '1';
  }
  return env;
}

const gcloudCmd = () => store.settings.gcloudPath || 'gcloud';

const manager = new TunnelManager({
  spawn, probe: probePort, pickPort: freePort, kill: killTree,
  getEnv: buildEnv, getSettings: () => store.settings, getCommand: gcloudCmd, fileLog,
  health: (t, port) => checkTunnel(t.type, port),
  createProxy: (o) => new TunnelProxy(o),
});

// ---- notifications, tray ------------------------------------------------------
function notify(title, body) {
  if (!store.settings.notifications || !Notification.isSupported()) return;
  new Notification({ title, body }).show();
}

const labelOf = (id) => store.find(id)?.label || id;

const openedAt = new Map();
const reasons = new Map(); // tunnel id -> reason given when opening a production tunnel

function auditTransition(next, prev) {
  if (next.state === prev.state) return;
  const t = store.find(next.id);
  const base = { id: next.id, label: t?.label || next.id, group: t?.group, project: t?.project, instance: t?.instance, prod: !!t?.protected };
  if (next.state === 'running') {
    if (prev.state === 'reconnecting') audit.record({ ...base, event: 'restored', port: next.localPort });
    else { openedAt.set(next.id, Date.now()); audit.record({ ...base, event: 'opened', port: next.localPort, reason: reasons.get(next.id) }); reasons.delete(next.id); }
    if (!openedAt.has(next.id)) openedAt.set(next.id, Date.now());
  } else if (next.state === 'reconnecting' && prev.state === 'running') {
    audit.record({ ...base, event: 'dropped', detail: next.message });
  } else if (next.state === 'error') {
    audit.record({ ...base, event: 'failed', detail: next.message });
    openedAt.delete(next.id);
  } else if (next.state === 'stopped' && openedAt.has(next.id)) {
    const secs = Math.round((Date.now() - openedAt.get(next.id)) / 1000);
    openedAt.delete(next.id);
    audit.record({ ...base, event: 'closed', detail: `open for ${secs}s` });
  }
}

manager.on('state', (next, prev) => {
  win?.webContents.send('state', next);
  updateTray();
  auditTransition(next, prev);
  if (prev.state === 'running' && next.state === 'reconnecting') notify('Tunnel dropped', `${labelOf(next.id)}: reconnecting…`);
  if (next.state === 'error' && prev.state !== 'error') notify('Tunnel failed', `${labelOf(next.id)}: ${next.message}`);
  if (prev.state === 'reconnecting' && next.state === 'running') notify('Tunnel restored', labelOf(next.id));
});
manager.on('idlestop', (t) => {
  audit.record({ event: 'idle-closed', id: t.id, label: t.label, project: t.project, detail: `no traffic for ${t.idleStopMinutes} minutes`, prod: !!t.protected });
  notify('Tunnel closed (idle)', `${t.label} had no traffic for ${t.idleStopMinutes} minutes.`);
});
manager.on('autostop', (t) => {
  audit.record({ event: 'auto-closed', id: t.id, label: t.label, project: t.project, detail: `${t.autoStopMinutes} minute limit`, prod: !!t.protected });
  notify('Tunnel closed automatically', `${t.label} reached its ${t.autoStopMinutes} minute limit.`);
});

function updateTray() {
  if (!tray) return;
  const running = [...Object.values(manager.allStates())].filter((s) => s.state === 'running');
  if (process.platform === 'darwin') tray.setTitle(running.length ? ` ${running.length}` : '');
  tray.setToolTip(running.length ? `${running.length} tunnel(s) open` : 'IAP Tunnel');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show IAP Tunnel', click: showWindow },
    { type: 'separator' },
    ...(running.length
      ? running.map((s) => ({ label: `Stop ${labelOf(s.id)} (:${s.localPort})`, click: () => manager.stop(s.id) }))
      : [{ label: 'No tunnels open', enabled: false }]),
    ...(running.length ? [{ label: 'Stop all', click: () => manager.stopAll() }] : []),
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]));
}

function showWindow() {
  if (!win) return createWindow(true);
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow(show = true) {
  win = new BrowserWindow({
    show,
    width: 820, height: 800, minWidth: 560, minHeight: 420, title: 'IAP Tunnel',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', (e) => {
    if (quitting || manager.activeCount() === 0) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question', buttons: ['Keep running in menu bar', 'Close tunnels and quit', 'Cancel'], defaultId: 0, cancelId: 2,
      message: `${manager.activeCount()} tunnel(s) are open.`,
    });
    if (choice === 2) return e.preventDefault();
    if (choice === 0) { e.preventDefault(); win.hide(); }
    else quitting = true;
  });
  win.on('closed', () => { win = null; });
}

// ---- IPC ----------------------------------------------------------------------
const trusted = (e) => e.senderFrame && e.senderFrame.url.startsWith('file://');
function handle(channel, fn) {
  ipcMain.handle(channel, async (e, ...args) => {
    if (!trusted(e)) throw new Error('Untrusted sender');
    return fn(...args);
  });
}

const publicTypes = () => Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [k, { label: v.label, port: v.port }]));

handle('init', () => ({
  tunnels: store.tunnels, settings: store.settings, warnings: store.warnings,
  states: manager.allStates(), types: publicTypes(), modes: MODES, platform: process.platform, version: app.getVersion(),
}));
handle('tunnel:save', (t) => { const r = store.upsert(t); return r.ok ? { ok: true, tunnels: store.tunnels } : r; });
handle('tunnel:delete', (id) => { manager.stop(id); return { ok: store.remove(id), tunnels: store.tunnels }; });
function startTunnel(t, reason) {
  const g = checkStart(t, store.settings, reason);
  if (!g.ok) return g;
  if (g.reason) reasons.set(t.id, g.reason);
  manager.start(t);
  return { ok: true };
}
handle('tunnel:start', (id, reason) => { const t = store.find(id); return t ? startTunnel(t, reason) : { ok: false, error: 'Unknown tunnel' }; });
handle('tunnel:stop', (id) => manager.stop(id));
handle('group:start', (group, reason) => {
  const results = store.tunnels.filter((t) => t.group === group).map((t) => startTunnel(t, reason));
  return results.find((r) => !r.ok) || { ok: true };
});
handle('group:stop', (group) => store.tunnels.filter((t) => t.group === group).forEach((t) => manager.stop(t.id)));
handle('all:stop', () => manager.stopAll());
handle('tunnel:log', (id) => manager.getLog(id));
handle('tunnel:strings', (id) => {
  const t = store.find(id); const s = manager.getState(id);
  return t && s.localPort ? connectionStrings(t, s.localPort) : null;
});
handle('clipboard', (text) => { clipboard.writeText(String(text)); });
handle('settings:save', (input) => {
  const before = store.settings.launchAtLogin;
  const out = store.saveSettings(input);
  if (out.launchAtLogin !== before && app.isPackaged) app.setLoginItemSettings({ openAtLogin: out.launchAtLogin, openAsHidden: true });
  return out;
});
handle('logs:open', () => { fs.mkdirSync(LOG_DIR, { recursive: true }); shell.openPath(LOG_DIR); });

handle('config:export', async () => {
  const r = await dialog.showSaveDialog(win, { defaultPath: 'iap-tunnels.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (r.canceled || !r.filePath) return { ok: false };
  fs.writeFileSync(r.filePath, store.exportJson());
  return { ok: true, file: r.filePath };
});
handle('config:import', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
  const stat = fs.statSync(r.filePaths[0]);
  if (stat.size > 1_000_000) return { ok: false, error: 'File is too large' };
  const res = store.importJson(fs.readFileSync(r.filePaths[0], 'utf8'));
  return { ...res, tunnels: store.tunnels };
});

const run = (cmd, args, timeout = 20000) => new Promise((resolve) =>
  execFile(cmd, args, { env: buildEnv(), timeout, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) =>
    resolve({ err, out: String(stdout || '').trim(), stderr: String(stderr || '').trim() })));

handle('preflight', async () => {
  const v = await run(gcloudCmd(), ['--version']);
  if (v.err && v.err.code === 'ENOENT') return { installed: false };
  if (v.err) return { installed: true, error: String(v.err.message).split('\n')[0].slice(0, 200) };
  const a = await run(gcloudCmd(), ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)']);
  return { installed: true, version: v.out.split('\n')[0], account: a.err ? '' : a.out };
});
handle('gcp:projects', async () => {
  const r = await run(gcloudCmd(), ['projects', 'list', '--format=json', '--limit=500', '--sort-by=projectId'], 60000);
  if (r.err) return { ok: false, error: (r.stderr || r.err.message).split('\n').pop().slice(0, 200) };
  try { return { ok: true, projects: JSON.parse(r.out || '[]').map((p) => p.projectId).filter((id) => PATTERNS.project.test(id)) }; }
  catch { return { ok: false, error: 'Unexpected gcloud output' }; }
});
handle('gcp:instances', async (project) => {
  if (!PATTERNS.project.test(String(project || ''))) return { ok: false, error: 'Enter a valid project ID first' };
  const r = await run(gcloudCmd(), ['compute', 'instances', 'list', `--project=${project}`, '--format=json', '--limit=500'], 60000);
  if (r.err) return { ok: false, error: (r.stderr || r.err.message).split('\n').pop().slice(0, 200) };
  try {
    const instances = JSON.parse(r.out || '[]').map((i) => ({
      name: i.name, zone: String(i.zone || '').split('/').pop(), status: i.status,
      ip: i.networkInterfaces?.[0]?.networkIP || '',
    })).filter((i) => PATTERNS.instance.test(i.name) && PATTERNS.zone.test(i.zone));
    return { ok: true, instances };
  } catch { return { ok: false, error: 'Unexpected gcloud output' }; }
});
handle('tunnel:openClient', async (id) => {
  const t = store.find(id); const st = manager.getState(id);
  if (!t || st.state !== 'running' || !st.localPort) return false;
  const { url } = connectionStrings(t, st.localPort);
  if (!/^(postgresql|mysql|redis|mongodb|http):\/\/localhost:\d+$/.test(url)) return false;
  await shell.openExternal(url);
  return true;
});
handle('audit:tail', () => audit.tail(300));
handle('audit:export', async () => {
  const r = await dialog.showSaveDialog(win, { defaultPath: 'iap-tunnel-activity.csv', filters: [{ name: 'CSV', extensions: ['csv'] }] });
  if (r.canceled || !r.filePath) return { ok: false };
  fs.writeFileSync(r.filePath, toCsv(audit.tail(100000).reverse()));
  return { ok: true, file: r.filePath };
});
handle('audit:open', () => shell.showItemInFolder(path.join(userData, 'audit.jsonl')));
handle('login', () => new Promise((resolve) => {
  const p = spawn(gcloudCmd(), ['auth', 'login'], { env: buildEnv(), stdio: 'ignore' });
  p.on('exit', () => resolve(true));
  p.on('error', () => resolve(false));
}));

// ---- lifecycle ----------------------------------------------------------------
app.on('second-instance', showWindow);
app.on('activate', showWindow);
app.on('before-quit', () => { quitting = true; manager.stopAll(); });
app.on('window-all-closed', () => { if (!tray || manager.activeCount() === 0) app.quit(); });

app.whenReady().then(() => {
  store.load();
  const icon = nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.png'));
  if (!icon.isEmpty()) {
    tray = new Tray(icon.resize({ width: 18, height: 18 }));
    tray.on('click', showWindow);
    updateTray();
  }
  const hidden = process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin;
  createWindow(!hidden);
  store.tunnels.filter((t) => t.autoStart && !t.protected).forEach((t) => manager.start(t));
});
