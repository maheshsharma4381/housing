import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayBookRow, dayBookTotals, sortDayBook, voucherType, isPriorPeriod } from '../../src/lib/day-book.ts';

test('voucher types', () => {
  assert.equal(voucherType('bill.issued'), 'Bill');
  assert.equal(voucherType('payment.verified'), 'Receipt');
  assert.equal(voucherType('expense.approved'), 'Purchase');
  assert.equal(voucherType('vendor_payment.recorded'), 'Payment');
  assert.equal(voucherType('depreciation.run'), 'Depreciation');
  assert.equal(voucherType('import.opening'), 'Opening');
  assert.equal(voucherType('opening_advance.recorded'), 'Opening');
  assert.equal(voucherType('opening_balance.posted'), 'Opening');
  assert.equal(voucherType('advance.received'), 'Receipt');
  assert.equal(voucherType('adjustment.approved'), 'Journal');
  assert.equal(voucherType(null), 'Journal');
  assert.equal(voucherType('something.new'), 'Journal');
});

test('an entry shows its total once, on its side', () => {
  const j = { id: '1', entry_number: 'JV-0412', entry_date: '2026-04-01', reference_event_type: 'bill.issued', narration: 'April bills',
    ledger_entries: [{ id: 'a', amount: 1000, accounts: null }, { id: 'b', amount: 3000, accounts: null }, { id: 'c', amount: -4000, accounts: null }] };
  assert.deepEqual(dayBookRow(j), { id: '1', date: '2026-04-01', particulars: 'April bills', type: 'Bill', number: 'JV-0412', debit: 4000, credit: 0 });
  const pay = { ...j, reference_event_type: 'vendor_payment.recorded' };
  assert.deepEqual([dayBookRow(pay).debit, dayBookRow(pay).credit], [0, 4000]);
  assert.deepEqual(dayBookTotals([dayBookRow(j), dayBookRow(pay)]), { debit: 4000, credit: 4000 });
});

test('empty narration shows a dash', () => {
  const j = { id: '2', entry_number: 'JV-1', entry_date: '2026-04-02', reference_event_type: null, narration: '', ledger_entries: [] };
  assert.equal(dayBookRow(j).particulars, '—');
  assert.equal(dayBookRow(j).type, 'Journal');
});

test('sortDayBook: date, then entry number numeric-aware, then id', () => {
  const r = (id: string, date: string, number: string) => ({ id, date, particulars: '', type: 'Journal' as const, number, debit: 0, credit: 0 });
  const rows = [r('z', '2026-04-02', 'JV-2'), r('b', '2026-04-01', 'JV-10'), r('a', '2026-04-01', 'JV-9'), r('y', '2026-04-01', 'JV-9')];
  assert.deepEqual(sortDayBook(rows).map(x => x.id), ['a', 'y', 'b', 'z']);
  assert.deepEqual(rows.map(x => x.id), ['z', 'b', 'a', 'y'], 'does not mutate its input');
});

test('a prior period entry is a Journal with the chip', () => {
  assert.equal(voucherType('adjustment.prior_period'), 'Journal');
  assert.equal(isPriorPeriod('adjustment.prior_period'), true);
  assert.equal(isPriorPeriod('adjustment.approved'), false);
  assert.equal(isPriorPeriod(null), false);
});
