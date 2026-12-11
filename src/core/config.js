'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Strict patterns: values end up as gcloud arguments, so anything that could be
// parsed as an option (leading "-") or contain whitespace is rejected.
const PATTERNS = {
  project: /^[a-z][a-z0-9.:-]{4,60}$/,
  zone: /^[a-z][a-z0-9-]*-[a-z]$/,
  instance: /^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/,
  host: /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/,
};

const TYPES = {
  postgres: { label: 'PostgreSQL', port: 5432, scheme: 'postgresql' },
  mysql: { label: 'MySQL', port: 3306, scheme: 'mysql' },
  redis: { label: 'Redis', port: 6379, scheme: 'redis' },
  mongodb: { label: 'MongoDB', port: 27017, scheme: 'mongodb' },
  elasticsearch: { label: 'Elasticsearch', port: 9200, scheme: 'http' },
  other: { label: 'Other TCP', port: 0, scheme: '' },
};

const MODES = ['ssh-forward', 'iap-direct'];

const DEFAULT_SETTINGS = Object.freeze({
  forceIPv4: true,
  autoReconnect: true,
  maxReconnectAttempts: 5,
  notifications: true,
  healthCheck: true,
  requireReason: true,
  launchAtLogin: false,
  gcloudPath: '',
});

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'tunnel';
const newId = (label) => `${slug(label)}-${crypto.randomBytes(2).toString('hex')}`;

function int(v) {
  const n = typeof v === 'string' && v.trim() === '' ? NaN : Number(v);
  return Number.isInteger(n) ? n : NaN;
}

/** Validate and normalise one tunnel. Returns { value, errors } (errors keyed by field). */
function validateTunnel(input) {
  const t = input && typeof input === 'object' ? input : {};
  const errors = {};
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const v = {
    id: str(t.id),
    label: str(t.label),
    group: str(t.group) || 'Ungrouped',
    type: str(t.type) || 'other',
    mode: str(t.mode) || 'ssh-forward',
    project: str(t.project),
    zone: str(t.zone),
    instance: str(t.instance),
    remoteHost: str(t.remoteHost),
    remotePort: int(t.remotePort),
    localPort: t.localPort === '' || t.localPort == null ? 0 : int(t.localPort),
    protected: Boolean(t.protected),
    autoStart: Boolean(t.autoStart),
    idleStopMinutes: t.idleStopMinutes === '' || t.idleStopMinutes == null ? 0 : int(t.idleStopMinutes),
    autoStopMinutes: t.autoStopMinutes === '' || t.autoStopMinutes == null ? 0 : int(t.autoStopMinutes),
  };

  if (!v.label || v.label.length > 80) errors.label = 'Required, max 80 characters';
  if (v.group.length > 40) errors.group = 'Max 40 characters';
  if (!TYPES[v.type]) errors.type = 'Unknown type';
  if (!MODES.includes(v.mode)) errors.mode = 'Unknown mode';
  if (!PATTERNS.project.test(v.project)) errors.project = 'Not a valid GCP project ID';
  if (!PATTERNS.zone.test(v.zone)) errors.zone = 'Expected something like us-central1-a';
  if (!PATTERNS.instance.test(v.instance)) errors.instance = 'Not a valid VM instance name';
  if (v.mode === 'ssh-forward') {
    if (!PATTERNS.host.test(v.remoteHost)) errors.remoteHost = 'Enter a hostname or IP address';
  } else {
    v.remoteHost = '';
  }
  if (!(v.remotePort >= 1 && v.remotePort <= 65535)) errors.remotePort = 'Port 1-65535';
  if (!(v.localPort === 0 || (v.localPort >= 1024 && v.localPort <= 65535))) errors.localPort = '0 (auto) or 1024-65535';
  if (!(v.idleStopMinutes >= 0 && v.idleStopMinutes <= 1440)) errors.idleStopMinutes = '0 (off) to 1440';
  if (!(v.autoStopMinutes >= 0 && v.autoStopMinutes <= 1440)) errors.autoStopMinutes = '0 (off) to 1440';
  if (v.autoStart && v.protected) errors.autoStart = 'Production tunnels cannot auto-start';
  if (!v.id) v.id = newId(v.label || 'tunnel');
  else if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(v.id)) errors.id = 'Invalid id';

  return { value: v, errors };
}

function normalizeSettings(raw) {
  const s = { ...DEFAULT_SETTINGS };
  const r = raw && typeof raw === 'object' ? raw : {};
  for (const k of ['forceIPv4', 'autoReconnect', 'notifications', 'healthCheck', 'launchAtLogin', 'requireReason']) if (typeof r[k] === 'boolean') s[k] = r[k];
  const n = int(r.maxReconnectAttempts);
  if (n >= 0 && n <= 50) s.maxReconnectAttempts = n;
  if (typeof r.gcloudPath === 'string' && r.gcloudPath.length < 1024) s.gcloudPath = r.gcloudPath.trim();
  return s;
}

/** Turn arbitrary parsed JSON into a clean config; invalid tunnels are dropped with a warning. */
function normalizeConfig(raw) {
  const warnings = [];
  const r = raw && typeof raw === 'object' ? raw : {};
  const tunnels = [];
  const seen = new Set();
  (Array.isArray(r.tunnels) ? r.tunnels : []).forEach((item, i) => {
    const { value, errors } = validateTunnel(item);
    const bad = Object.keys(errors);
    if (bad.length) {
      warnings.push(`Skipped tunnel #${i + 1} (${value.label || 'unnamed'}): invalid ${bad.join(', ')}`);
      return;
    }
    if (seen.has(value.id)) value.id = newId(value.label);
    seen.add(value.id);
    tunnels.push(value);
  });
  return { config: { version: 1, settings: normalizeSettings(r.settings), tunnels }, warnings };
}

/** Local-port clashes between tunnels (ignores auto ports). */
function portConflict(tunnels, candidate) {
  if (!candidate.localPort) return null;
  return tunnels.find((t) => t.id !== candidate.id && t.localPort === candidate.localPort) || null;
}

class ConfigStore {
  constructor(file) {
    this.file = file;
    this.config = { version: 1, settings: { ...DEFAULT_SETTINGS }, tunnels: [] };
    this.warnings = [];
  }

  load() {
    let text;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') this.warnings.push(`Could not read config: ${e.message}`);
      return this;
    }
    try {
      const { config, warnings } = normalizeConfig(JSON.parse(text));
      this.config = config;
      this.warnings = warnings;
    } catch (e) {
      const backup = `${this.file}.corrupt-${Date.now()}`;
      try { fs.renameSync(this.file, backup); } catch { /* ignore */ }
      this.warnings.push(`Config was not valid JSON; moved to ${path.basename(backup)} and started fresh.`);
    }
    return this;
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.config, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  get tunnels() { return this.config.tunnels; }
  get settings() { return this.config.settings; }
  find(id) { return this.config.tunnels.find((t) => t.id === id); }

  /** Insert or update. Returns { ok, errors?, tunnel? }. */
  upsert(input) {
    const { value, errors } = validateTunnel(input);
    const clash = portConflict(this.tunnels, value);
    if (clash) errors.localPort = `Port already used by "${clash.label}"`;
    if (Object.keys(errors).length) return { ok: false, errors };
    const i = this.tunnels.findIndex((t) => t.id === value.id);
    if (i >= 0) this.tunnels[i] = value;
    else this.tunnels.push(value);
    this.save();
    return { ok: true, tunnel: value };
  }

  remove(id) {
    const i = this.tunnels.findIndex((t) => t.id === id);
    if (i < 0) return false;
    this.tunnels.splice(i, 1);
    this.save();
    return true;
  }

  saveSettings(input) {
    this.config.settings = normalizeSettings({ ...this.config.settings, ...input });
    this.save();
    return this.config.settings;
  }

  exportJson() {
    return JSON.stringify({ version: 1, tunnels: this.tunnels }, null, 2);
  }

  /** Merge tunnels from JSON text. Imported ids that clash get fresh ids; clashing local ports become auto. */
  importJson(text) {
    let parsed;
    try { parsed = JSON.parse(text); } catch { return { ok: false, error: 'File is not valid JSON' }; }
    const { config, warnings } = normalizeConfig(parsed);
    let added = 0;
    for (const t of config.tunnels) {
      if (this.find(t.id)) t.id = newId(t.label);
      if (portConflict(this.tunnels, t)) { t.localPort = 0; warnings.push(`"${t.label}": local port clashed, set to auto`); }
      this.tunnels.push(t);
      added++;
    }
    if (added) this.save();
    return { ok: true, added, warnings };
  }
}

module.exports = { PATTERNS, TYPES, MODES, DEFAULT_SETTINGS, validateTunnel, normalizeConfig, normalizeSettings, ConfigStore, portConflict };
