'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AuditLog } = require('../src/core/audit');

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'audit-')), 'audit.jsonl');

test('records entries and returns them newest first', () => {
  const a = new AuditLog(tmp());
  a.record({ event: 'opened', id: 'a' });
  a.record({ event: 'closed', id: 'a', detail: 'x' });
  const t = a.tail();
  assert.deepEqual(t.map((e) => e.event), ['closed', 'opened']);
  assert.ok(t[0].ts);
});

test('tail respects the limit and skips corrupt lines', () => {
  const f = tmp();
  const a = new AuditLog(f);
  for (let i = 0; i < 5; i++) a.record({ event: 'e' + i });
  fs.appendFileSync(f, 'not json\n');
  assert.equal(a.tail(3).length, 3);
  assert.equal(a.tail(100).length, 5);
});

test('rotates when too large and still reads both files', () => {
  const f = tmp();
  const a = new AuditLog(f, { maxBytes: 600 });
  for (let i = 0; i < 12; i++) a.record({ event: 'e' + i, detail: 'padding-padding' });
  assert.ok(fs.existsSync(`${f}.1`));
  assert.ok(a.tail(100).length >= 5);
  assert.equal(a.tail(1)[0].event, 'e11');
});

test('long strings are clipped', () => {
  const a = new AuditLog(tmp());
  a.record({ event: 'x', detail: 'y'.repeat(5000) });
  assert.equal(a.tail(1)[0].detail.length, 300);
});

test('toCsv escapes quotes/commas and neutralises spreadsheet formulas', () => {
  const { toCsv } = require('../src/core/audit');
  const csv = toCsv([{ ts: 't', event: 'opened', label: 'A, "B"', reason: '=HYPERLINK("x")', detail: 'ok' }]);
  const [head, row] = csv.trim().split('\n');
  assert.match(head, /^ts,event,label/);
  assert.ok(row.includes('"A, ""B"""'));
  assert.ok(row.includes("'=HYPERLINK"), 'formula prefixed with a quote');
});
