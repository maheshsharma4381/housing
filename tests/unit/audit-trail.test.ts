import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditActionLabel, auditDetails } from '../../src/lib/audit-trail.ts';

test('actions read as words', () => {
  assert.equal(auditActionLabel('expense.payment_recorded'), 'Expense payment recorded');
  assert.equal(auditActionLabel('member.removed'), 'Member removed');
});

test('details show what changed, then one-sided values', () => {
  assert.equal(auditDetails({ old_value: { rate: 10, name: 'Lift' }, new_value: { rate: 15, name: 'Lift' } }), 'rate: 10 → 15');
  assert.equal(auditDetails({ old_value: null, new_value: { sale: 2000, gain: -500 } }), 'sale: 2000 · gain: -500');
  assert.equal(auditDetails({ old_value: { status: 'approved' }, new_value: null }), 'status: approved');
  assert.equal(auditDetails({ old_value: null, new_value: { a: 1, b: 2, c: 3 } }, 2), 'a: 1 · b: 2 · +1 more');
});
