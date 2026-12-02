import { test } from 'node:test';
import assert from 'node:assert/strict';
import { committeeMode, committeeRow } from '../../src/lib/committee-mode.ts';
import { societyNav } from '../../src/lib/society-nav.ts';

const base = { ticked: false, societyHasWorker: false, planHasManager: false };

test('an approver with no worker keeps full rights and gets the switch', () => {
  assert.deepEqual(committeeMode({ ...base, role: 'secretary' }),
    { landing: 'inbox', canWork: true, canApprove: true, showSwitch: true, viewOnly: false });
  for (const role of ['chairman', 'treasurer', 'society_admin'] as const) {
    assert.equal(committeeMode({ ...base, role }).landing, 'inbox');
  }
});

test('a ticked approver works and approves, with the switch, even when a worker exists', () => {
  assert.deepEqual(committeeMode({ ...base, role: 'treasurer', ticked: true, societyHasWorker: true }),
    { landing: 'inbox', canWork: true, canApprove: true, showSwitch: true, viewOnly: false });
});

test('an approver who is not ticked, with a worker present, approves and views only', () => {
  assert.deepEqual(committeeMode({ ...base, role: 'chairman', societyHasWorker: true }),
    { landing: 'inbox', canWork: false, canApprove: true, showSwitch: false, viewOnly: true });
});

test('a Manager works from the dashboard and cannot approve', () => {
  assert.deepEqual(committeeMode({ ...base, role: 'manager', planHasManager: true }),
    { landing: 'dashboard', canWork: true, canApprove: false, showSwitch: false, viewOnly: false });
});

test('a Manager without a Basic or Pro plan (or after access ended) cannot work', () => {
  assert.deepEqual(committeeMode({ ...base, role: 'manager', societyHasWorker: true }),
    { landing: 'dashboard', canWork: false, canApprove: false, showSwitch: false, viewOnly: false });
});

test('a committee member works with the tick and only views without it', () => {
  assert.deepEqual(committeeMode({ ...base, role: 'committee_member', ticked: true, societyHasWorker: true }),
    { landing: 'dashboard', canWork: true, canApprove: false, showSwitch: false, viewOnly: false });
  assert.deepEqual(committeeMode({ ...base, role: 'committee_member' }),
    { landing: 'dashboard', canWork: false, canApprove: false, showSwitch: false, viewOnly: true });
});

test('the committee row is picked when the same person also owns a flat', () => {
  const rows = [
    { id: 'a', society_id: 's1', role: 'resident_owner' as const, is_active: true },
    { id: 'b', society_id: 's1', role: 'secretary' as const, is_active: true },
    { id: 'c', society_id: 's2', role: 'manager' as const, is_active: true },
  ];
  assert.equal(committeeRow(rows, 's1')?.id, 'b');
  assert.equal(committeeRow(rows, 's2')?.id, 'c');
  assert.equal(committeeRow(rows, 's3'), undefined);
  assert.equal(committeeRow(rows, null), undefined);
  assert.equal(committeeRow(rows.filter(r => r.role !== 'secretary'), 's1'), undefined);
});

test('the menu hides approvals, settings, CA & auditor and plan in Work mode', () => {
  const ids = (mode: 'approve' | 'work') => societyNav({ isAccountant: false, mode }).map(i => i.id);
  for (const hidden of ['approvals', 'settings', 'professionals', 'plan']) {
    assert.ok(ids('approve').includes(hidden as never), `${hidden} shows in Approve mode`);
    assert.ok(!ids('work').includes(hidden as never), `${hidden} hidden in Work mode`);
  }
  assert.ok(ids('work').includes('audittrail'));
  assert.ok(ids('work').includes('billing'));
});
