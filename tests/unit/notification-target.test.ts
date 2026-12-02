import { test } from 'node:test';
import assert from 'node:assert/strict';
import { targetFor, findInboxItem } from '../../src/lib/notification-target.ts';
import type { InboxItem } from '../../src/lib/inbox.ts';

test('an approver on the committee Home opens the item', () => {
  assert.deepEqual(targetFor('expenses', 'e1', true), { to: 'inbox', refId: 'e1' });
  assert.deepEqual(targetFor('approvals', 'a1', true), { to: 'inbox', refId: 'a1' });
  assert.deepEqual(targetFor('requests', 'r1', true), { to: 'inbox', refId: 'r1' });
});

test('work mode and the Manager go to the tab, a bill is focused', () => {
  assert.deepEqual(targetFor('expenses', 'e1', false), { to: 'tab', link: 'expenses', focusId: 'e1' });
  assert.deepEqual(targetFor('approvals', 'a1', false), { to: 'tab', link: 'approvals' });
});

test('no ref id or another link is today\'s tab navigation', () => {
  assert.deepEqual(targetFor('expenses', null, true), { to: 'tab', link: 'expenses' });
  assert.deepEqual(targetFor('complaints', 'c1', true), { to: 'tab', link: 'complaints' });
});

test('findInboxItem matches by id and misses a decided item', () => {
  const items = [{ kind: 'vendor_bank', id: 'v1' }, { kind: 'expense', id: 'e1' }] as InboxItem[];
  assert.equal(findInboxItem(items, 'e1')?.kind, 'expense');
  assert.equal(findInboxItem(items, 'zz'), undefined);
});

test('societyRoute: here, switch, resident, no-access', async () => {
  const { societyRoute } = await import('../../src/lib/notification-target.ts');
  const mine = [{ society_id: 's1', committee: true }, { society_id: 's2', committee: true }, { society_id: 's4', committee: false }];
  assert.equal(societyRoute('s1', 's1', mine), 'here');
  assert.equal(societyRoute(null, 's1', mine), 'here');
  assert.equal(societyRoute('s2', 's1', mine), 'switch');
  assert.equal(societyRoute('s4', 's1', mine), 'resident');
  assert.equal(societyRoute('s3', 's1', mine), 'no-access');
});

test('queuedReady waits for the society and its mode', async () => {
  const { queuedReady } = await import('../../src/lib/notification-target.ts');
  assert.equal(queuedReady('s2', 's2', 's2'), true);
  assert.equal(queuedReady('s2', 's1', 's1'), false);
  assert.equal(queuedReady('s2', 's2', null), false);
  assert.equal(queuedReady('s2', 's2', 's1'), false);
});

test('only a bill miss means already done', async () => {
  const { missMeansDone } = await import('../../src/lib/notification-target.ts');
  assert.equal(missMeansDone('expenses'), true);
  assert.equal(missMeansDone('approvals'), false);
  assert.equal(missMeansDone('requests'), false);
});
