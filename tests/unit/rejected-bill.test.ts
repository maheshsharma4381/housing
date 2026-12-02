import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rejectedBillPatch, type RejectedBillForm } from '../../src/lib/rejected-bill.ts';
import type { TdsSuggestion } from '../../src/types/database.ts';

const bill = { subtotal: 50000, invoice_date: '2026-11-30', tds_suggested: 1000 };
const keyed = (suggestion: TdsSuggestion, subtotal = 40000, invoiceDate = '2026-11-30') => ({ subtotal, invoiceDate, suggestion });
const form = (over: Partial<RejectedBillForm> = {}): RejectedBillForm =>
  ({ title: 'Guard service', invoiceNumber: 'INV-1', invoiceDate: '2026-11-30', subtotal: 40000, gst: 0, tds: 800, tdsReason: '', ...over });
const suggestion = { applies: true, nature: 'contract', section: '194C', rate: 2, amount: 800, rule_id: 'r1', reason: 'single_bill' } as TdsSuggestion;

test('an amount-only change takes the new suggestion into every TDS column', () => {
  const r = rejectedBillPatch(bill, form(), keyed(suggestion)) as { patch: Record<string, unknown> };
  assert.equal(r.patch.tds_amount, 800);
  assert.equal(r.patch.tds_suggested, 800);
  assert.equal(r.patch.tds_section, '194C');
  assert.equal(r.patch.tds_rate, 2);
  assert.equal(r.patch.tds_rule_id, 'r1');
  assert.equal(r.patch.tds_override_reason, null);
});

test('a TDS that differs from the suggestion needs a reason, and sends it', () => {
  assert.deepEqual(rejectedBillPatch(bill, form({ tds: 500 }), keyed(suggestion)), { error: 'You changed the TDS — add a reason.' });
  const r = rejectedBillPatch(bill, form({ tds: 500, tdsReason: ' Lower certificate ' }), keyed(suggestion)) as { patch: Record<string, unknown> };
  assert.equal(r.patch.tds_override_reason, 'Lower certificate');
  assert.equal(r.patch.tds_suggested, 800);
});

test('below the threshold the suggestion is 0 and the TDS columns are cleared', () => {
  const none = { applies: false, nature: 'contract', rate: 0, amount: 0, reason: 'below_limits' } as TdsSuggestion;
  const r = rejectedBillPatch(bill, form({ tds: 0, subtotal: 40000 }), keyed(none)) as { patch: Record<string, unknown> };
  assert.equal(r.patch.tds_section, null);
  assert.equal(r.patch.tds_rate, null);
  assert.equal(r.patch.tds_suggested, 0);
});

test('a changed amount or date with no matching suggestion is refused', () => {
  const wait = { error: 'TDS is still being worked out for the new amount. Wait a moment and try again.' };
  assert.deepEqual(rejectedBillPatch(bill, form(), null), wait);
  assert.deepEqual(rejectedBillPatch(bill, form({ tds: 1000 }), keyed(suggestion, 45000)), wait);
  assert.deepEqual(rejectedBillPatch(bill, form(), keyed(suggestion, 40000, '2026-12-01')), wait);
});

test('an unchanged amount and date saves without a new suggestion, checking the stored one', () => {
  const same = form({ subtotal: 50000, tds: 1000 });
  const r = rejectedBillPatch(bill, same, null) as { patch: Record<string, unknown> };
  assert.equal('tds_suggested' in r.patch, false);
  assert.deepEqual(rejectedBillPatch(bill, form({ subtotal: 50000, tds: 800 }), null), { error: 'You changed the TDS — add a reason.' });
});

test('a title or amount that is missing is refused', () => {
  assert.deepEqual(rejectedBillPatch(bill, form({ subtotal: 0 }), keyed(suggestion, 0)), { error: 'Add what the bill is for and the amount.' });
});
