import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ownFlatInvite } from '../../src/lib/own-flat.ts';

const base = { societyId: 's1', unitId: 'u2', role: 'resident_owner' as const, invitedBy: 'me', heldUnitIds: [] as string[], phoneLoginOn: false };

test('a committee member with an email gets an owner invite for the chosen flat', () => {
  const r = ownFlatInvite({ email: ' Chair@Example.com ', phone: null }, base);
  assert.deepEqual(r, {
    row: { society_id: 's1', email: 'chair@example.com', mobile: null, full_name: null, role: 'resident_owner', unit_id: 'u2', invited_by: 'me' },
  });
});

test('a tenant invite carries the tenant role', () => {
  const r = ownFlatInvite({ email: 'a@b.in' }, { ...base, role: 'resident_tenant' });
  assert.ok('row' in r);
  assert.equal(r.row.role, 'resident_tenant');
});

test('no flat chosen asks for one', () => {
  assert.deepEqual(ownFlatInvite({ email: 'a@b.in' }, { ...base, unitId: '' }), { error: 'Choose the flat.' });
});

test('a flat the person already has is refused', () => {
  assert.deepEqual(ownFlatInvite({ email: 'a@b.in' }, { ...base, heldUnitIds: ['u2'] }), { error: 'They already have this flat.' });
});

test('with no email, the mobile is used only when mobile login is on', () => {
  assert.deepEqual(ownFlatInvite({ email: null, phone: '+91 98765 43210' }, base),
    { error: 'This member has no email to send the invite to.' });
  const r = ownFlatInvite({ email: '', phone: '+91 98765 43210' }, { ...base, phoneLoginOn: true });
  assert.ok('row' in r);
  assert.equal(r.row.email, null);
  assert.equal(r.row.mobile, '919876543210');
});
