import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickerEntries, needsPicker, filterEntries } from '../../src/lib/society-picker.ts';

test('one row per society; the society role wins over a CA grant and over a flat', () => {
  const m = [
    { society_id: 'A', role: 'manager', is_active: true, is_accountant: false, ended: false, society: { name: 'Green Valley CHS' } },
    { society_id: 'B', role: 'secretary', is_active: true, is_accountant: false, ended: false, society: { name: 'lake View' } },
    { society_id: 'B', role: 'resident_owner', is_active: true, is_accountant: false, ended: false, society: { name: 'lake View' } },
  ];
  const g = [{ society_id: 'A', society: { name: 'Green Valley CHS' } }, { society_id: 'C', society: { name: 'Anand Nagar' } }];
  assert.deepEqual(pickerEntries(m, g).map(e => [e.societyId, e.portal]), [['C', '/professional'], ['A', '/society'], ['B', '/society']]);
});

test('ended Manager societies go last, under the plan-ended label', () => {
  const m = [
    { society_id: 'Z', role: 'manager', is_active: true, is_accountant: false, ended: true, society: { name: 'Society' } },
    { society_id: 'A', role: 'manager', is_active: true, is_accountant: false, ended: false, society: { name: 'Zen Towers' } },
  ];
  const e = pickerEntries(m, []);
  assert.deepEqual(e.map(x => [x.name, x.ended]), [['Zen Towers', false], ['Plan ended — ask the committee', true]]);
});

test('the list shows only for two or more societies with at least one work role', () => {
  const row = (id: string, role: string, tick = false) => ({ society_id: id, role, is_active: true, is_accountant: tick, ended: false, society: { name: id } });
  assert.equal(needsPicker([row('A', 'manager')], []), false);
  assert.equal(needsPicker([row('A', 'secretary'), row('B', 'resident_owner')], []), false);
  assert.equal(needsPicker([row('A', 'manager'), row('B', 'resident_owner')], []), true);
  assert.equal(needsPicker([row('A', 'committee_member', true), row('B', 'resident_tenant')], []), true);
  assert.equal(needsPicker([row('A', 'resident_owner')], [{ society_id: 'C', society: { name: 'C' } }]), true);
});

test('search filters by name, any case', () => {
  const e = pickerEntries([], [{ society_id: '1', society: { name: 'Green Valley' } }, { society_id: '2', society: { name: 'Greenwood' } }, { society_id: '3', society: { name: 'Lake View' } }]);
  assert.deepEqual(filterEntries(e, 'GRE').map(x => x.name), ['Green Valley', 'Greenwood']);
});

test('inactive rows are absent; a live row beats an ended one; residents open the resident portal', () => {
  const m = [
    { society_id: 'A', role: 'manager', is_active: false, society: { name: 'Gone' } },
    { society_id: 'B', role: 'manager', ended: true, society: { name: 'Society' } },
    { society_id: 'B', role: 'resident_owner', society: { name: 'Bee' } },
  ];
  assert.deepEqual(pickerEntries(m, []).map(e => [e.societyId, e.portal, e.ended]), [['B', '/resident', false]]);
});

test('an ended Manager row does not hide a live CA grant for the same society: the grant opens the CA portal', () => {
  const m = [{ society_id: 'A', role: 'manager', is_active: true, is_accountant: false, ended: true, society: { name: 'Society' } }];
  const g = [{ society_id: 'A', society: { name: 'Green Valley CHS' } }];
  assert.deepEqual(pickerEntries(m, g).map(e => [e.societyId, e.name, e.portal, e.ended]), [['A', 'Green Valley CHS', '/professional', false]]);
});

test('filterEntries keeps ended rows last, also after a search', () => {
  const e = (societyId: string, name: string, ended: boolean) => ({ societyId, name, portal: '/society' as const, ended });
  const entries = [e('A', 'Alpha Heights', false), e('B', 'Plan ended — ask the committee', true), e('C', 'Alpha Court', false)];
  assert.deepEqual(filterEntries(entries, '').map(x => x.societyId), ['A', 'C', 'B']);
  assert.deepEqual(filterEntries([entries[1], entries[0], entries[2]], 'a').map(x => x.societyId), ['A', 'C', 'B']);
  assert.deepEqual(filterEntries(entries, 'court').map(x => x.societyId), ['C']);
});

test('needsPicker with an ended Manager row and a resident row', () => {
  const m = [
    { society_id: 'A', role: 'manager', is_active: true, ended: true, society: { name: 'A' } },
    { society_id: 'B', role: 'resident_owner', is_active: true, ended: false, society: { name: 'B' } },
  ];
  // two societies and a Manager row (even an ended one) keep the list so the ended society stays visible
  assert.equal(needsPicker(m, []), true);
  assert.equal(needsPicker([m[1]], []), false);
});
