import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fyFor, fyLabel, periodLabel, periodDates, yearOptions, isReadOnly,
  defaultEntryDate, entryDateBlock, readPeriod, locksFrom,
} from '../../src/lib/period.ts';

test('fyFor and labels', () => {
  assert.deepEqual(fyFor('2026-12-03'), { from: '2026-04-01', to: '2027-03-31' });
  assert.deepEqual(fyFor('2027-03-31'), { from: '2026-04-01', to: '2027-03-31' });
  assert.deepEqual(fyFor('2026-04-01'), { from: '2026-04-01', to: '2027-03-31' });
  assert.equal(fyLabel({ from: '2025-04-01', to: '2026-03-31' }), 'FY 2025-26');
  assert.equal(periodLabel({ from: '2026-04-01', to: '2027-03-31' }), 'FY 2026-27');
  assert.equal(periodLabel({ from: '2026-04-01', to: '2026-06-30' }), '1 Apr 2026 – 30 Jun 2026');
  assert.equal(periodDates({ from: '2026-04-01', to: '2027-03-31' }), '1 Apr 2026 – 31 Mar 2027');
});

test('year options run newest first with their status', () => {
  const ys = yearOptions({ firstDate: '2023-09-10', today: '2026-12-03', lockedUntil: '2024-03-31', importedUntil: '2025-03-31' });
  assert.deepEqual(ys.map(y => [y.label, y.status]), [
    ['FY 2026-27', 'current'], ['FY 2025-26', 'open'], ['FY 2024-25', 'imported'], ['FY 2023-24', 'locked'],
  ]);
  assert.deepEqual(yearOptions({ firstDate: null, today: '2026-12-03', lockedUntil: null, importedUntil: null }).map(y => y.label), ['FY 2026-27']);
});

test('read-only only when the whole period is locked or imported', () => {
  const locks = { lockedUntil: '2025-03-31', importedUntil: null };
  assert.equal(isReadOnly({ from: '2024-04-01', to: '2025-03-31' }, locks), true);
  assert.equal(isReadOnly({ from: '2025-01-01', to: '2025-06-30' }, locks), false);
});

test('default entry date stays inside the period and out of a locked part', () => {
  const none = { lockedUntil: null, importedUntil: null };
  assert.equal(defaultEntryDate({ from: '2026-04-01', to: '2027-03-31' }, '2026-12-03', none), '2026-12-03');
  assert.equal(defaultEntryDate({ from: '2025-04-01', to: '2026-03-31' }, '2026-12-03', none), '2026-03-31');
  assert.equal(defaultEntryDate({ from: '2025-01-01', to: '2025-06-30' }, '2026-12-03', { lockedUntil: '2025-03-31', importedUntil: null }), '2025-06-30');
  assert.equal(defaultEntryDate({ from: '2025-01-01', to: '2025-06-30' }, '2025-02-10', { lockedUntil: '2025-03-31', importedUntil: null }), '2025-04-01');
});

test('a date in a locked or imported year is refused with the year and the date', () => {
  assert.equal(entryDateBlock('2025-03-15', { lockedUntil: '2025-03-31', importedUntil: null }),
    'FY 2024-25 is locked — choose a date after 31 Mar 2025');
  assert.equal(entryDateBlock('2025-03-15', { lockedUntil: null, importedUntil: '2025-03-31' }),
    'FY 2024-25 is before your imported books — choose a date after 31 Mar 2025');
  assert.equal(entryDateBlock('2025-04-01', { lockedUntil: '2025-03-31', importedUntil: null }), null);
});

test('remembered period: valid one comes back, anything else is the current FY', () => {
  const store = (v: string | null) => ({ getItem: () => v });
  const cur = { from: '2026-04-01', to: '2027-03-31' };
  assert.deepEqual(readPeriod('u', 's', '2026-12-03', store('{"from":"2025-04-01","to":"2026-03-31"}')), { from: '2025-04-01', to: '2026-03-31' });
  for (const bad of [null, 'garbage', '{"from":"2026-05-01"}', '{"from":"2026-07-01","to":"2026-06-01"}', '{"from":"x","to":"y"}'])
    assert.deepEqual(readPeriod('u', 's', '2026-12-03', store(bad)), cur);
});

test('an approved import blocks everything up to its as_of', () => {
  const l = locksFrom(null, { as_of: '2025-03-31' });
  assert.equal(l.importedUntil, '2025-03-31');
  assert.equal(entryDateBlock('2025-03-15', l), 'FY 2024-25 is before your imported books — choose a date after 31 Mar 2025');
  assert.equal(entryDateBlock('2025-04-01', l), null);
  assert.equal(locksFrom('2025-03-31', null).importedUntil, null);
});
