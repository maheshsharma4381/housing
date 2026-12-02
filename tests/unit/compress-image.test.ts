import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitWithin, shouldCompress, jpegName, TARGET_BYTES } from '../../src/lib/compress-image.ts';

test('a photo is scaled to fit 1600 px on its longer side, keeping its shape; small ones are not enlarged', () => {
  assert.deepEqual(fitWithin(4000, 3000), { width: 1600, height: 1200 });
  assert.deepEqual(fitWithin(3000, 4000), { width: 1200, height: 1600 });
  assert.deepEqual(fitWithin(1200, 900), { width: 1200, height: 900 });
  assert.deepEqual(fitWithin(4001, 3001), { width: 1600, height: 1200 });
});

test('only big photos are shrunk: PDFs and already-small images go up as they are', () => {
  assert.equal(shouldCompress('image/jpeg', 3_000_000), true);
  assert.equal(shouldCompress('image/png', 900_000), true);
  assert.equal(shouldCompress('image/webp', 2_000_000), true);
  assert.equal(shouldCompress('image/jpeg', TARGET_BYTES), false);
  assert.equal(shouldCompress('application/pdf', 5_000_000), false);
  assert.equal(shouldCompress('image/gif', 5_000_000), false);
});

test('the shrunk file keeps its name with a .jpg ending', () => {
  assert.equal(jpegName('IMG_2041.HEIC.png'), 'IMG_2041.HEIC.jpg');
  assert.equal(jpegName('bill photo.jpeg'), 'bill photo.jpg');
  assert.equal(jpegName('scan'), 'scan.jpg');
});
