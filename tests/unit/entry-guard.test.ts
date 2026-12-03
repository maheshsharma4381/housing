import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guardDate, invoiceDateNote } from '../../src/lib/entry-guard.ts';
import { entryDateBlock } from '../../src/lib/period.ts';

const locked = { lockedUntil: '2025-03-31', importedUntil: null };

test('a date inside a locked year is refused with the lock copy', () => {
  const msg = guardDate('2025-03-15', locked);
  assert.equal(msg, entryDateBlock('2025-03-15', locked));
  assert.match(msg ?? '', /is locked — choose a date after 31 Mar 2025/);
});

test('a date after the lock is allowed', () => {
  assert.equal(guardDate('2026-12-03', locked), null);
});

test('a date before the imported books is refused with the import copy', () => {
  const msg = guardDate('2025-01-10', { lockedUntil: null, importedUntil: '2025-03-31' });
  assert.match(msg ?? '', /is before your imported books/);
});

test('an empty or blank date is left to the form', () => {
  assert.equal(guardDate('', locked), null);
  assert.equal(guardDate('  ', locked), null);
});

test('no locks allows everything', () => {
  assert.equal(guardDate('2020-01-01', { lockedUntil: null, importedUntil: null }), null);
});

test('invoice date note: a date in a locked year is kept, with a note on when it reaches the books', () => {
  assert.equal(invoiceDateNote('2025-03-15', locked), 'FY 2024-25 is locked — this bill goes into the books on 1 Apr 2025.');
});

test('invoice date note: a date before the imported books names the import', () => {
  assert.equal(invoiceDateNote('2025-01-10', { lockedUntil: null, importedUntil: '2025-03-31' }),
    'FY 2024-25 is before your imported books — this bill goes into the books on 1 Apr 2025.');
});

test('invoice date note: the books date is the day after the later of the two blocks', () => {
  assert.equal(invoiceDateNote('2024-02-10', { lockedUntil: '2024-03-31', importedUntil: '2025-03-31' }),
    'FY 2023-24 is locked — this bill goes into the books on 1 Apr 2025.');
});

test('invoice date note: none for an open date, a blank date or no locks', () => {
  assert.equal(invoiceDateNote('2025-04-01', locked), null);
  assert.equal(invoiceDateNote('', locked), null);
  assert.equal(invoiceDateNote('2020-01-01', { lockedUntil: null, importedUntil: null }), null);
});
