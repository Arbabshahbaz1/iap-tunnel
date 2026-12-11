'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkStart } = require('../src/core/guard');

const prod = { protected: true };
const dev = { protected: false };

test('production tunnels need a reason when the setting is on', () => {
  assert.equal(checkStart(prod, { requireReason: true }, '').ok, false);
  assert.equal(checkStart(prod, { requireReason: true }, undefined).ok, false);
  assert.equal(checkStart(prod, { requireReason: true }, '  ab ').ok, false);
  const ok = checkStart(prod, { requireReason: true }, ' DEVOPS-1 check lag ');
  assert.deepEqual([ok.ok, ok.reason], [true, 'DEVOPS-1 check lag']);
});

test('reason is optional when the setting is off, and ignored for non-production', () => {
  assert.equal(checkStart(prod, { requireReason: false }, '').ok, true);
  assert.equal(checkStart(dev, { requireReason: true }, '').ok, true);
  assert.equal(checkStart(dev, { requireReason: true }, 'x').reason, '');
});

test('reasons are length-limited', () => {
  assert.equal(checkStart(prod, { requireReason: true }, 'x'.repeat(500)).reason.length, 200);
});
