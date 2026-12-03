import { test } from 'node:test';
import assert from 'node:assert/strict';
import { societyNav, societyTabFor, PHONE_BAR, MONEY_TABS, CA_PERIOD_TABS } from '../../src/lib/society-nav.ts';

test('the secretary menu: Home and Approvals, then Money, Society and Settings (spec 9.3)', () => {
  const nav = societyNav({ isAccountant: false });
  const by = (g: string) => nav.filter(i => i.group === g).map(i => i.label);
  assert.deepEqual(by('top'), ['Home', 'Approvals']);
  assert.deepEqual(by('money'), ['Maintenance bills', 'Payments received', 'Vendor bills', 'Reports']);
  assert.deepEqual(by('society'), ['Flats & residents', 'Notices', 'Polls', 'Staff', 'Requests & NOCs', 'Complaints', 'Documents']);
  assert.deepEqual(by('settings'), ['Society settings', 'CA & auditor', 'Audit trail', 'Plan & billing']);
  for (const moved of ['assets', 'bank', 'ledgers', 'billtypes', 'opening', 'members']) assert.ok(!nav.some(i => i.id === moved), moved);
});

test('the accountant sees the Accounts group last', () => {
  const nav = societyNav({ isAccountant: true });
  assert.deepEqual(nav.filter(i => i.group === 'accounts').map(i => i.id), ['ledgers', 'billtypes', 'opening', 'assets', 'bank', 'audit']);
  assert.equal(nav.findIndex(i => i.group === 'accounts'), nav.length - 6);
});

test('old links and notification links open the right screen', () => {
  assert.equal(societyTabFor('members'), 'flats');
  assert.equal(societyTabFor('bills'), 'billing');
  assert.equal(societyTabFor('approvals'), 'approvals');
  assert.equal(societyTabFor('nonsense'), 'home');
  assert.equal(societyTabFor(null), 'home');
  assert.equal(societyTabFor('polls'), 'polls');
  assert.equal(societyTabFor('staff'), 'staff');
  assert.equal(societyTabFor('requests'), 'requests');
});

test('the phone bar', () => {
  assert.deepEqual(PHONE_BAR, ['home', 'billing', 'payments', 'complaints']);
});

test('the period button shows only on the screens that follow the period', () => {
  assert.deepEqual(MONEY_TABS, ['billing', 'payments', 'expenses', 'reports', 'ledgers', 'assets', 'bank', 'audit']);
  assert.deepEqual(CA_PERIOD_TABS, ['payments', 'financials', 'ledgers', 'expenses', 'assets', 'bank', 'adjustments', 'gst']);
});

test('a plain committee member (cannot govern) has no settings, CA & auditor or plan screens', () => {
  const ids = (n: ReturnType<typeof societyNav>) => n.map(i => i.id);
  const plain = ids(societyNav({ isAccountant: false, canGovern: false }));
  for (const gone of ['settings', 'professionals', 'plan']) assert.ok(!plain.includes(gone as never), gone);
  assert.ok(plain.includes('approvals') && plain.includes('audittrail'));
  assert.ok(ids(societyNav({ isAccountant: false })).includes('settings'), 'default keeps them');
  assert.ok(ids(societyNav({ isAccountant: true, canGovern: false })).includes('audit'), 'Accounts group stays');
});

test('the committee sees Audit & Year Close without the accountant tick', () => {
  assert.ok(societyNav({ isAccountant: false, mode: 'approve' }).some(i => i.id === 'audit'));
  assert.ok(!societyNav({ isAccountant: false, mode: 'work' }).some(i => i.id === 'audit'));
  assert.equal(societyNav({ isAccountant: true }).filter(i => i.id === 'audit').length, 1);
});
