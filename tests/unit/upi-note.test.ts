import { test } from 'node:test';
import assert from 'node:assert/strict';
import { upiNote } from '../../src/lib/upi-note.ts';

test('the note leads with the pay code, then the flat, then the bill', () => {
  assert.equal(upiNote({ payCode: 'SV7K3Q', flatNumber: 'T-101', billNumber: 'B-12' }), 'SV7K3Q Flat T-101 B-12');
  assert.equal(upiNote({ payCode: 'SV7K3Q', flatNumber: 'T-101' }), 'SV7K3Q Flat T-101');
});

test('missing parts are left out', () => {
  assert.equal(upiNote({ flatNumber: 'T-101', billNumber: 'B-12' }), 'Flat T-101 B-12');
  assert.equal(upiNote({ payCode: null, flatNumber: null, billNumber: null }), '');
});

test('a long note is cut to 50 characters and keeps the code whole', () => {
  const note = upiNote({ payCode: 'SV7K3Q', flatNumber: 'A'.repeat(60) });
  assert.ok(note.startsWith('SV7K3Q '));
  assert.ok(note.length <= 50);
  assert.equal(upiNote({ payCode: 'SV7K3Q', flatNumber: 'T-101', billNumber: 'B'.repeat(70) }).slice(0, 6), 'SV7K3Q');
});
