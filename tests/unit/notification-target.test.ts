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
