import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flatPatch, deleteBlocker } from '../../src/lib/edit-flat.ts';

const flat = { id: 'a1', wing_id: 'wA', unit_number: 'A-101', unit_type: '2BHK', carpet_area_sqft: 0, occupancy_status: 'owner_occupied' };
const flats = [flat,
  { id: 'a2', wing_id: 'wA', unit_number: 'A-102' },
  { id: 'b1', wing_id: 'wB', unit_number: 'B-101' }];

test('only the changed fields are saved', () => {
  assert.deepEqual(flatPatch({ number: ' A-101 ', type: '2BHK', area: '650', occupancy: 'owner_occupied' }, flat, flats),
    { patch: { carpet_area_sqft: 650 } });
  assert.deepEqual(flatPatch({ number: 'A-105', type: '3BHK', area: '0', occupancy: 'vacant' }, flat, flats),
    { patch: { unit_number: 'A-105', unit_type: '3BHK', occupancy_status: 'vacant' } });
  assert.deepEqual(flatPatch({ number: 'A-101', type: '2BHK', area: '', occupancy: 'owner_occupied' }, flat, flats),
    { patch: {} }, 'an empty area keeps the old one');
});

test('a bad number, a taken number or a bad area is refused', () => {
  assert.deepEqual(flatPatch({ number: '  ', type: '2BHK', area: '', occupancy: 'owner_occupied' }, flat, flats),
    { error: 'Enter the flat number.' });
  assert.deepEqual(flatPatch({ number: 'a-102', type: '2BHK', area: '', occupancy: 'owner_occupied' }, flat, flats),
    { error: 'Flat a-102 is already there.' });
  assert.ok('patch' in flatPatch({ number: 'B-101', type: '2BHK', area: '', occupancy: 'owner_occupied' }, flat, flats),
    'the same number in another wing is allowed');
  assert.deepEqual(flatPatch({ number: 'A-101', type: '2BHK', area: '-5', occupancy: 'owner_occupied' }, flat, flats),
    { error: 'Carpet area must be a number of sq ft.' });
  assert.deepEqual(flatPatch({ number: 'A-101', type: '2BHK', area: '1e9', occupancy: 'owner_occupied' }, flat, flats),
    { error: 'Carpet area must be a number of sq ft.' });
  assert.deepEqual(flatPatch({ number: 'A-101', type: '2BHK', area: '', occupancy: 'sold' }, flat, flats),
    { error: 'Pick who lives in the flat.' });
});

test('a flat with books or people on it cannot be deleted, and the message says why', () => {
  const none = { bills: 0, payments: 0, advances: 0, members: 0, owners: 0 };
  assert.equal(deleteBlocker('A-101', none), null);
  assert.equal(deleteBlocker('A-101', { ...none, bills: 3, members: 1 }),
    'Flat A-101 cannot be deleted: it has 3 bills and 1 member. Flats with bills, payments or people stay in the books.');
  assert.equal(deleteBlocker('A-101', { ...none, payments: 1, advances: 2, owners: 1 }),
    'Flat A-101 cannot be deleted: it has 1 payment, 2 opening advances and 1 owner record. Flats with bills, payments or people stay in the books.');
});
