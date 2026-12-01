import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchAll } from '../../src/lib/fetch-all.ts';

const source = (n: number) => Array.from({ length: n }, (_, i) => i);
const pager = (rows: number[], calls: [number, number][]) => async (from: number, to: number) => {
  calls.push([from, to]);
  return { data: rows.slice(from, to + 1), error: null };
};

test('reads every page until a short one comes back', async () => {
  const calls: [number, number][] = [];
  const r = await fetchAll(pager(source(2501), calls), 1000);
  assert.equal(r.data!.length, 2501);
  assert.deepEqual(r.data!.slice(-2), [2499, 2500]);
  assert.deepEqual(calls, [[0, 999], [1000, 1999], [2000, 2999]]);
});

test('an exact multiple of the page size reads one more (empty) page', async () => {
  const calls: [number, number][] = [];
  const r = await fetchAll(pager(source(2000), calls), 1000);
  assert.equal(r.data!.length, 2000);
  assert.equal(calls.length, 3);
});

test('an error on any page is returned and no rows are', async () => {
  let n = 0;
  const r = await fetchAll(async () => (++n === 2 ? { data: null, error: { message: 'boom' } } : { data: source(10), error: null }), 10);
  assert.deepEqual(r, { data: null, error: { message: 'boom' } });
});
