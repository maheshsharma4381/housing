import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canChangeCommitteeRoles, committeeMode, committeeRow } from '../../src/lib/committee-mode.ts';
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

test('governance follows the role, not the Work switch', async () => {
  const { canGovern } = await import('../../src/lib/committee-mode.ts');
  for (const r of ['society_admin', 'secretary', 'chairman', 'treasurer'] as const) assert.equal(canGovern(r), true);
  for (const r of ['manager', 'committee_member', 'resident_owner'] as const) assert.equal(canGovern(r), false);
  assert.equal(canGovern(undefined), false);
});

test('an ended Manager keeps a row (marked ended); other rows without a society are dropped', async () => {
  const { toMembership } = await import('../../src/lib/memberships.ts');
  const row = (role: string, societies: unknown) => ({ id: 'm', society_id: 's1', user_id: 'u', role, societies, is_primary_contact: false, is_active: true, joined_date: '', created_at: '', updated_at: '' }) as never;
  const ended = toMembership(row('manager', null));
  assert.equal(ended.ended, true);
  assert.equal(ended.society.id, 's1');
  assert.equal(ended.society.is_active, true);
  const live = toMembership(row('manager', { id: 's1', name: 'ABC', is_active: true }));
  assert.equal(live.ended, false);
  assert.equal(live.society.name, 'ABC');
  assert.equal(toMembership(row('secretary', null)).society, null);
});

test('an ended Manager row never hides the user\'s other societies', async () => {
  const { portalFor, liveFirst } = await import('../../src/lib/committee-mode.ts');
  const ended = { role: 'manager' as const, ended: true, id: 'A' };
  const resident = { role: 'resident_owner' as const, id: 'B' };
  const secretary = { role: 'secretary' as const, id: 'C' };
  assert.equal(portalFor([ended]), '/society');
  assert.equal(portalFor([ended, resident]), '/resident');
  assert.equal(portalFor([ended, secretary]), '/society');
  assert.equal(portalFor([resident]), '/resident');
  assert.equal(liveFirst([ended, secretary])[0].id, 'C');
  assert.equal(liveFirst([ended, resident])[0].id, 'B');
});

test('committee roles can be changed by the Society Admin, Secretary or Chairman only', () => {
  assert.deepEqual(['society_admin', 'secretary', 'chairman', 'treasurer', 'committee_member', 'manager', undefined].map(r => canChangeCommitteeRoles(r as never)), [true, true, true, false, false, false, false]);
});
