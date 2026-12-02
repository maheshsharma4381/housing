import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flatRow } from '../../src/lib/add-flat.ts';

const flats = [{ unit_number: 'T-101', wing_name: 'A' }, { unit_number: '201', wing_name: 'B' }];

test('one flat becomes one import row, with only what was given', () => {
  assert.deepEqual(flatRow({ number: ' T-104 ' }, flats), { row: { unit_number: 'T-104' } });
  assert.deepEqual(flatRow({ number: '305', wing: 'C', type: '3BHK', area: '1050' }, flats),
    { row: { unit_number: '305', wing: 'C', unit_type: '3BHK', carpet_area_sqft: '1050' } });
});

test('a flat already there, a missing number or a bad area is refused', () => {
  assert.deepEqual(flatRow({ number: 't-101' }, flats), { error: 'Flat t-101 is already there.' });
  assert.deepEqual(flatRow({ number: '201', wing: 'b' }, flats), { error: 'Flat 201 is already there.' });
  assert.ok('row' in flatRow({ number: '201', wing: 'C' }, flats), 'the same number in another wing is a new flat');
  assert.deepEqual(flatRow({ number: '  ' }, flats), { error: 'Enter the flat number.' });
  assert.deepEqual(flatRow({ number: '9', area: 'big' }, flats), { error: 'Carpet area must be a number of sq ft.' });
});
