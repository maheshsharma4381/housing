import { test } from 'node:test';
import assert from 'node:assert/strict';
import { itemLabel, progressText, createUndoQueue, bankWarning, type InboxItem } from '../../src/lib/inbox.ts';

const item = (over: Partial<InboxItem>): InboxItem => ({
  kind: 'expense', id: 'a', title: 'Lift repair', subtitle: 'EXP-1 · Otis', amount: 1180, made_by: 'Ravi',
  made_at: '2026-12-01T10:00:00Z', attachment: null, approvals: 0, required: 1, pay: null, ...over,
});

test('progressText says how many approvals are in', () => {
  assert.equal(progressText(1, 2), '1 of 2 approved');
  assert.equal(progressText(0, 1), '0 of 1 approved');
});

test('itemLabel tags a bill to approve and a bill to pay', () => {
  assert.deepEqual(itemLabel(item({})), { tag: 'Approve', title: 'Lift repair', line: 'EXP-1 · Otis' });
  assert.equal(itemLabel(item({ kind: 'to_pay' })).tag, 'To pay');
});

test('itemLabel names the other kinds in plain words', () => {
  assert.equal(itemLabel(item({ kind: 'join_request', title: 'Asha', subtitle: 'Flat A-101' })).line, 'Wants to join · Flat A-101');
  assert.equal(itemLabel(item({ kind: 'vendor_bank', title: 'Otis' })).line.startsWith('New bank details'), true);
  assert.equal(itemLabel(item({ kind: 'books_import' })).tag, 'Approve');
});

test('undo inside the delay means nothing is sent', async () => {
  const sent: string[] = [];
  const q = createUndoQueue(async k => { sent.push(k); }, 20);
  q.approve('x');
  assert.equal(q.undo('x'), true);
  await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(sent, []);
  assert.equal(q.undo('x'), false);
});

test('waiting out the delay sends once', async () => {
  const sent: string[] = [];
  const q = createUndoQueue(async k => { sent.push(k); }, 20);
  q.approve('x');
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(sent, ['x']);
  assert.equal(q.undo('x'), false);
});

test('flush sends every waiting approval at once, once', async () => {
  const sent: string[] = [];
  const q = createUndoQueue(async k => { sent.push(k); }, 10_000);
  q.approve('x');
  q.approve('y');
  await q.flush();
  assert.deepEqual(sent.sort(), ['x', 'y']);
  await q.flush();
  assert.equal(sent.length, 2);
});

import { fyRange, REVIEW_TAB } from '../../src/lib/inbox.ts';

test('fyRange gives the April to March year of a bill date', () => {
  assert.deepEqual(fyRange('2026-12-02'), { start: '2026-04-01', end: '2027-04-01' });
  assert.deepEqual(fyRange('2027-03-31'), { start: '2026-04-01', end: '2027-04-01' });
  assert.deepEqual(fyRange('2026-04-01'), { start: '2026-04-01', end: '2027-04-01' });
});

test('adjustments go to a review screen, bills and bank changes decide inline', () => {
  assert.equal(REVIEW_TAB.adjustment, 'approvals');
  assert.equal(REVIEW_TAB.expense, undefined);
  assert.equal(REVIEW_TAB.vendor_bank, undefined);
});

const pay = (over: Partial<NonNullable<InboxItem['pay']>>) => ({
  net: 1000, vendor: 'Otis', bank_name: 'HDFC', account_number: '123', ifsc: 'HDFC0001', bank_pending: false,
  bank_changed_at: null, bank_changed_by: null, ...over,
});
const now = new Date('2026-12-02T12:00:00Z');

test('bankWarning: waiting for approval hides the details', () => {
  assert.deepEqual(bankWarning(pay({ bank_pending: true }), now), { pending: true, text: 'Bank details waiting for approval' });
});

test('bankWarning: a change in the last 30 days names the days and the person', () => {
  const p = pay({ bank_changed_at: '2026-11-29T12:00:00Z', bank_changed_by: 'Ravi' });
  assert.deepEqual(bankWarning(p, now), { pending: false, text: 'Bank details changed 3 days ago by Ravi' });
});

test('bankWarning: no name when the platform made the change, singular for one day', () => {
  assert.equal(bankWarning(pay({ bank_changed_at: '2026-11-29T12:00:00Z' }), now).text, 'Bank details changed 3 days ago');
  assert.equal(bankWarning(pay({ bank_changed_at: '2026-12-01T12:00:00Z' }), now).text, 'Bank details changed 1 day ago');
});

test('bankWarning: an old change or none shows nothing', () => {
  assert.deepEqual(bankWarning(pay({ bank_changed_at: '2026-11-01T12:00:00Z', bank_changed_by: 'Ravi' }), now), { pending: false, text: null });
  assert.deepEqual(bankWarning(pay({}), now), { pending: false, text: null });
});
