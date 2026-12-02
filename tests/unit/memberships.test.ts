import { test } from 'node:test';
import assert from 'node:assert/strict';
import { membershipSelect, readMemberships, toMembership, type MembershipRow } from '../../src/lib/memberships.ts';

const row = (extra: Partial<MembershipRow>): MembershipRow => ({
  id: 'm1', society_id: 's1', user_id: 'u1', role: 'treasurer', is_primary_contact: false, is_active: true,
  joined_date: '2026-11-01', created_at: '2026-11-01', updated_at: '2026-11-01',
  societies: { id: 's1', name: 'Test Heights', is_active: true } as MembershipRow['societies'],
  ...extra,
});

test('the Accountant switch reaches the app', () => {
  assert.equal(toMembership(row({ is_accountant: true })).is_accountant, true);
  assert.equal(toMembership(row({})).is_accountant, false);
  assert.equal(toMembership(row({})).society?.name, 'Test Heights');
});

test('before 052 (no access_until column) the memberships are read again without it, not lost', async () => {
  const asked: string[] = [];
  const rows = await readMemberships<{ id: string }>(async (columns) => {
    asked.push(columns);
    return columns.includes('access_until')
      ? { data: null, error: { message: 'column society_memberships.access_until does not exist' } }
      : { data: [{ id: 'm1' }], error: null };
  });
  assert.deepEqual(rows, [{ id: 'm1' }]);
  assert.equal(asked.length, 2);
  assert.match(asked[0], /is_accountant, access_until, is_active/);
  assert.doesNotMatch(asked[1], /access_until/);
  assert.match(asked[1], /is_accountant, is_active, .*societies:society_id \(\*\)$/);
});

test('after 052 the memberships are read once, with access_until', async () => {
  let calls = 0;
  const rows = await readMemberships<{ id: string }>(async () => { calls += 1; return { data: [{ id: 'm1' }, { id: 'm2' }], error: null }; });
  assert.equal(rows.length, 2);
  assert.equal(calls, 1);
  assert.match(membershipSelect(), /access_until/);
});
