import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  openLine, itemTab, itemGoTo, markBlock, quarterEnd, quarterLabel, unrecordedQuarterLine, lastEndedFyEnd, splitPriorPeriod,
  ITEM_LABELS, STATE_LABELS, PRIOR_PERIOD_CODE, LEGACY_LOCK_LINE,
  type Checklist, type ChecklistItem,
} from '../../src/lib/year-close.ts';

const item = (o: Partial<ChecklistItem> & Pick<ChecklistItem, 'key'>): ChecklistItem => ({ state: 'open', count: 1, amount: null, let_go: null, ...o });

test('labels are the spec names', () => {
  assert.equal(ITEM_LABELS.payments, 'Payments verified');
  assert.equal(ITEM_LABELS.tds_returns, 'TDS returns filed');
  assert.equal(ITEM_LABELS.vendor_bills, 'No vendor bill stuck');
  assert.equal(ITEM_LABELS.decisions, 'No decision pending');
  assert.deepEqual(STATE_LABELS, { done: 'Done', open: 'Open', not_needed: 'Not needed', let_go: 'Let go' });
});

test('open lines name what is left', () => {
  const fy = '2026-03-31';
  assert.equal(openLine(item({ key: 'payments', count: 2 }), fy), '2 payments to verify');
  assert.equal(openLine(item({ key: 'payments', count: 1 }), fy), '1 payment to verify');
  assert.equal(openLine(item({ key: 'bank', count: 1 }), fy), '1 bank line not matched');
  assert.equal(openLine(item({ key: 'bank', count: 3 }), fy), '3 bank lines not matched');
  assert.equal(openLine(item({ key: 'bank', count: 0 }), fy), 'Confirm the bank is reconciled');
  assert.equal(openLine(item({ key: 'depreciation' }), fy), 'Depreciation for FY 2025-26 not posted');
  assert.equal(openLine(item({ key: 'tds_deposit', amount: 4500 }), fy), '₹4,500 still in TDS payable');
  assert.equal(openLine(item({ key: 'tds_returns', count: 3 }), fy), '3 returns not recorded');
  assert.equal(openLine(item({ key: 'vendor_bills', count: 2 }), fy), '2 vendor bills not settled');
  assert.equal(openLine(item({ key: 'vendor_bills', count: 1 }), fy), '1 vendor bill not settled');
  assert.equal(openLine(item({ key: 'decisions', count: 1 }), fy), '1 waiting for a decision');
  assert.equal(openLine(item({ key: 'decisions', count: 4 }), fy), '4 waiting for a decision');
});

test('each item points at its screen', () => {
  assert.equal(itemTab('payments', 'society'), 'payments');
  assert.equal(itemTab('bank', 'professional'), 'bank');
  assert.equal(itemTab('depreciation', 'society'), 'assets');
  assert.equal(itemTab('tds_deposit', 'society'), 'expenses');
  assert.equal(itemTab('vendor_bills', 'professional'), 'expenses');
  assert.equal(itemTab('decisions', 'society'), 'approvals');
  assert.equal(itemTab('decisions', 'professional'), 'adjustments');
  assert.equal(itemTab('tds_returns', 'society'), null);
});

test('a go-to button only for a tab that can be opened and is not this one', () => {
  assert.equal(itemGoTo('payments', 'society'), 'payments');
  assert.equal(itemGoTo('payments', 'professional', { canOpen: () => false }), null);
  assert.equal(itemGoTo('bank', 'professional', { canOpen: t => t === 'bank' }), 'bank');
  assert.equal(itemGoTo('decisions', 'professional', { currentTab: 'adjustments' }), null);
  assert.equal(itemGoTo('decisions', 'society', { currentTab: 'audit' }), 'approvals');
  assert.equal(itemGoTo('tds_returns', 'society'), null);
});

const base = (o: Record<string, unknown> = {}): Checklist => ({
  fy_end: '2026-03-31', ended: true, locked: false, clear: true, items: [],
  bank: { statement_match: false, lines: 0, confirmed_by: null, confirmed_at: null },
  tds_returns: [], required_quarters: [], auditor: null, audit: null, lock: null, legacy_lock: null,
  can: { keep_books: true, let_go: true, mark: true, self_approve_lock: false },
  ...o,
} as Checklist);

test('mark is blocked for the first reason that applies', () => {
  assert.equal(markBlock(base({ locked: true })), 'FY 2025-26 is locked');
  assert.equal(markBlock(base({ ended: false, fy_end: '2027-03-31' })), 'FY 2026-27 ends on 31 Mar 2027');
  // a lock proposed before Audit complete (053) waits: the committee rejects it first
  assert.equal(markBlock(base({ legacy_lock: { id: 'p1', proposal_number: 'AP-0001' } })), LEGACY_LOCK_LINE);
  assert.equal(LEGACY_LOCK_LINE, 'A lock proposed earlier is waiting — the committee should reject it, then mark the audit complete.');
  assert.equal(markBlock(base({ audit: { status: 'waiting' } })), 'Waiting for the committee to approve the lock');
  assert.equal(markBlock(base({ clear: false })), 'Finish the checklist first');
  assert.equal(markBlock(base({ auditor: { name: 'A' }, can: { keep_books: true, let_go: true, mark: false } })), 'The auditor marks this in the CA portal');
  assert.equal(markBlock(base({ can: { keep_books: true, let_go: false, mark: false } })), 'Only the Secretary can mark this');
  assert.equal(markBlock(base()), null);
});

test('quarters end on 30 Jun, 30 Sep, 31 Dec and 31 Mar', () => {
  assert.deepEqual([1, 2, 3, 4].map(q => quarterEnd('2026-03-31', q as 1)), ['2025-06-30', '2025-09-30', '2025-12-31', '2026-03-31']);
  assert.equal(quarterLabel(1), 'Q1 (Apr–Jun)');
  assert.equal(quarterLabel(2), 'Q2 (Jul–Sep)');
  assert.equal(quarterLabel(3), 'Q3 (Oct–Dec)');
  assert.equal(quarterLabel(4), 'Q4 (Jan–Mar)');
});

test('a quarter without a return: Not recorded only when TDS was deducted in it', () => {
  const today = '2026-12-03';
  assert.equal(unrecordedQuarterLine('2026-03-31', 4, [4], today), 'Not recorded');
  assert.equal(unrecordedQuarterLine('2026-03-31', 1, [4], today), 'Not needed');
  assert.equal(unrecordedQuarterLine('2026-03-31', 2, [], today), 'Not needed');
  assert.equal(unrecordedQuarterLine('2027-03-31', 3, [3], today), 'Quarter ends on 31 Dec 2026');
  assert.equal(unrecordedQuarterLine('2027-03-31', 1, [1], today), 'Not recorded');
});

test('the last financial year that has ended', () => {
  assert.equal(lastEndedFyEnd('2026-12-03'), '2026-03-31');
  assert.equal(lastEndedFyEnd('2026-04-01'), '2026-03-31');
  assert.equal(lastEndedFyEnd('2026-03-31'), '2025-03-31');
  assert.equal(lastEndedFyEnd('2027-01-15'), '2026-03-31');
});

test('prior period rows leave the expenditure list', () => {
  assert.equal(PRIOR_PERIOD_CODE, '5950');
  const r = splitPriorPeriod([{ code: '5000', current: 10, previous: 0 }, { code: '5950', current: '-2500', previous: 0 }]);
  assert.deepEqual(r.rest.map(x => x.code), ['5000']);
  assert.deepEqual(r.prior, { cur: -2500, prev: 0 });
  assert.equal(splitPriorPeriod([{ code: '5000', current: 1, previous: 1 }]).prior, null);
});
