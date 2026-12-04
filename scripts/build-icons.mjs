#!/usr/bin/env node
// Builds the app's PNG icons from the one SVG source, public/icon.svg (Hisho logo D):
//   public/icons/icon-192.png, icon-512.png      the rounded tile as drawn, transparent corners
//   public/icons/apple-touch-icon.png (180)      full-bleed square: the iPhone rounds the corners itself
//   public/icons/icon-maskable-512.png           full-bleed square, the mark scaled down so it sits well inside
//                                                the central 80% safe circle that Android launchers keep
// Run after changing public/icon.svg:  node scripts/build-icons.mjs
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(root, 'public/icon.svg'), 'utf8');
const outDir = join(root, 'public/icons');
mkdirSync(outDir, { recursive: true });

// the source is one <rect> tile followed by the mark; take them apart to draw the full-bleed and maskable variants
const tile = source.match(/<rect\b[^>]*\/>/);
if (!tile) throw new Error('public/icon.svg: no <rect> tile found');
const fill = tile[0].match(/fill="([^"]+)"/)?.[1];
if (!fill) throw new Error('public/icon.svg: the tile has no fill');
const mark = source.slice(source.indexOf(tile[0]) + tile[0].length, source.lastIndexOf('</svg>')).trim();

const svg = (body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">${body}</svg>`;

// The mark reaches at most ~174 units from the centre (the h's top-left round cap); the safe circle is 0.4 × 512 = 204.8.
// 0.82 brings it to ~143, leaving a margin for launchers that crop tighter than the spec.
const MASKABLE_SCALE = 0.82;

const variants = {
  rounded: source,
  fullBleed: svg(`<rect width="512" height="512" fill="${fill}"/>${mark}`),
  maskable: svg(`<rect width="512" height="512" fill="${fill}"/><g transform="translate(256 256) scale(${MASKABLE_SCALE}) translate(-256 -256)">${mark}</g>`),
};

const outputs = [
  ['icon-192.png', 'rounded', 192],
  ['icon-512.png', 'rounded', 512],
  ['apple-touch-icon.png', 'fullBleed', 180],
  ['icon-maskable-512.png', 'maskable', 512],
];

for (const [file, variant, size] of outputs) {
  // render at a high density so the downscale is crisp, then resize to the exact size
  await sharp(Buffer.from(variants[variant]), { density: 384 })
    .resize(size, size)
    .png({ compressionLevel: 9 })
    .toFile(join(outDir, file));
  console.log(`public/icons/${file}  ${size}x${size}  (${variant})`);
}
