import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expenseDate, expensePeriodFilter, isOpenBankLine, isPendingBill, isPendingExpense, isPendingPayment, mergePeriodAndPending, periodTotals } from '../../src/lib/pending.ts';

test('pending rules', () => {
  assert.equal(isPendingBill({ status: 'partially_paid' }), true);
  assert.equal(isPendingBill({ status: 'paid' }), false);
  assert.equal(isPendingPayment({ status: 'pending_verification' }), true);
  assert.equal(isPendingPayment({ status: 'verified', payment_method: 'cheque', cleared_at: null }), true);
  assert.equal(isPendingPayment({ status: 'verified', payment_method: 'upi', cleared_at: null }), false);
  assert.equal(isPendingPayment({ status: 'rejected', payment_method: 'cheque', cleared_at: null }), false);
  assert.equal(isPendingExpense({ status: 'approved' }), true);
  assert.equal(isPendingExpense({ status: 'paid' }), false);
});

test('older pending rows follow the period rows, tagged with their year, once', () => {
  const p = { from: '2026-04-01', to: '2027-03-31' };
  const rows = mergePeriodAndPending(
    [{ id: 'a', d: '2026-05-01' }, { id: 'b', d: '2026-04-02' }],
    [{ id: 'b', d: '2026-04-02' }, { id: 'c', d: '2025-11-10' }],
    r => r.d, p);
  assert.deepEqual(rows.map(r => [r.id, r.yearTag ?? null]), [['a', null], ['b', null], ['c', 'FY 2025-26']]);
});

test('pending rows dated after the period are included and tagged too; a pending row inside the period is not duplicated', () => {
  const p = { from: '2025-04-01', to: '2026-03-31' };
  const rows = mergePeriodAndPending(
    [{ id: 'a', d: '2025-06-01' }],
    [{ id: 'a', d: '2025-06-01' }, { id: 'n', d: '2025-07-15' }, { id: 'f', d: '2026-05-10' }, { id: 'o', d: '2024-12-01' }, { id: 'x', d: '' }],
    r => r.d, p);
  assert.deepEqual(rows.map(r => [r.id, r.yearTag ?? null]), [['a', null], ['f', 'FY 2026-27'], ['o', 'FY 2024-25']]);
});

test('vendor bill date: invoice, else approval, else created (IST)', () => {
  assert.equal(expenseDate({ invoice_date: '2026-03-30', approved_at: null, created_at: '2026-04-02T10:00:00Z' }), '2026-03-30');
  assert.equal(expenseDate({ invoice_date: null, approved_at: '2026-03-31T20:00:00Z', created_at: '2026-03-01T00:00:00Z' }), '2026-04-01');
});

test('period totals: billed and collected are the period; outstanding also counts older unpaid bills', () => {
  const t = periodTotals([
    { total_amount: 1000, amount_paid: 400, balance_due: 600 },
    { total_amount: 1000, amount_paid: 1000, balance_due: 0 },
    { yearTag: 'FY 2024-25', total_amount: 900, amount_paid: 0, balance_due: 900 },
  ]);
  assert.deepEqual(t, { billed: 2000, collected: 1400, outstanding: 1500, otherYearsOutstanding: 900 });
});

test('vendor bill period filter: invoice date in range, or dateless bills by approval or creation in range (IST)', () => {
  const f = expensePeriodFilter({ from: '2026-04-01', to: '2027-03-31' });
  assert.equal(f,
    'and(invoice_date.gte.2026-04-01,invoice_date.lte.2027-03-31),' +
    'and(invoice_date.is.null,approved_at.gte.2026-04-01T00:00:00+05:30,approved_at.lt.2027-04-01T00:00:00+05:30),' +
    'and(invoice_date.is.null,created_at.gte.2026-04-01T00:00:00+05:30,created_at.lt.2027-04-01T00:00:00+05:30)');
});

test('vendor bill period filter ends before the next day starts (month and leap-day edges)', () => {
  const f = expensePeriodFilter({ from: '2024-02-01', to: '2024-02-29' });
  assert.match(f, /approved_at\.lt\.2024-03-01T00:00:00\+05:30/);
  assert.match(f, /created_at\.lt\.2024-03-01T00:00:00\+05:30/);
});

test('bank lines: only a line with no match is still open', () => {
  assert.equal(isOpenBankLine({ match_kind: null }), true);
  assert.equal(isOpenBankLine({ match_kind: 'ignored' }), false);
  assert.equal(isOpenBankLine({ match_kind: 'payment' }), false);
});
