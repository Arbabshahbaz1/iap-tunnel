'use strict';
const fs = require('fs');
const path = require('path');

const clip = (v, n = 300) => (typeof v === 'string' ? v.slice(0, n) : v);

/** Append-only JSONL activity log with simple size-based rotation. */
class AuditLog {
  constructor(file, { maxBytes = 1_000_000 } = {}) {
    this.file = file;
    this.maxBytes = maxBytes;
  }

  record(entry) {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const clean = {};
      for (const [k, v] of Object.entries(entry)) clean[k] = clip(v);
      fs.appendFileSync(this.file, JSON.stringify({ ts: new Date().toISOString(), ...clean }) + '\n', { mode: 0o600 });
      if (fs.statSync(this.file).size > this.maxBytes) fs.renameSync(this.file, `${this.file}.1`);
    } catch { /* auditing must never break tunnels */ }
  }

  /** Newest first. */
  tail(n = 200) {
    const read = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n'); } catch { return []; } };
    const lines = [...read(`${this.file}.1`), ...read(this.file)].filter(Boolean);
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < n; i--) {
      try { out.push(JSON.parse(lines[i])); } catch { /* skip corrupt line */ }
    }
    return out;
  }
}

const CSV_COLUMNS = ['ts', 'event', 'label', 'id', 'group', 'project', 'instance', 'prod', 'port', 'reason', 'detail'];

/** CSV for spreadsheets. Cells starting with = + - @ are prefixed so they can't run as formulas. */
function toCsv(entries) {
  const cell = (v) => {
    let t = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
    return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  return [CSV_COLUMNS.join(','), ...entries.map((e) => CSV_COLUMNS.map((c) => cell(e[c])).join(','))].join('\n') + '\n';
}

module.exports = { AuditLog, toCsv };
