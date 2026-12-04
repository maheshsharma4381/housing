// Search engines: every public page has its own title and description, a canonical URL, a share
// image, a sitemap and robots rules that keep the private app out of search.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  SITE_URL, PUBLIC_PAGES, NOINDEX_PAGES, PRIVATE_PREFIXES, PLAN_PRICES, OG_IMAGE, pageMetadata, structuredData,
} from '../../src/lib/seo.ts';
import sitemap from '../../src/app/sitemap.ts';
import robots from '../../src/app/robots.ts';

const paths = Object.keys(PUBLIC_PAGES);

test('the site URL is the live domain, without a trailing slash', () => {
  assert.equal(SITE_URL, 'https://hisho.in');
});

test('every public page has its own title and description', () => {
  assert.deepEqual(paths.sort(), ['/', '/accountants', '/contact', '/features', '/pricing', '/security', '/societies']);
  const titles = paths.map((p) => PUBLIC_PAGES[p].title);
  const descriptions = paths.map((p) => PUBLIC_PAGES[p].description);
  assert.equal(new Set(titles).size, titles.length, 'titles are unique');
  assert.equal(new Set(descriptions).size, descriptions.length, 'descriptions are unique');
  for (const p of paths) {
    const { title, description } = PUBLIC_PAGES[p];
    const shown = p === '/' ? title : `${title} | Hisho`;
    assert.ok(shown.length <= 65, `${p} title fits in a search result (${shown.length})`);
    assert.ok(description.length >= 70 && description.length <= 160, `${p} description 70–160 chars (${description.length})`);
  }
});

test('page metadata carries the canonical URL and share details', () => {
  for (const p of paths) {
    const m = pageMetadata(p);
    assert.equal((m.alternates as { canonical: string }).canonical, p);
    const og = m.openGraph as { url: string; title: string; description: string };
    assert.equal(og.url, p);
    assert.equal(og.description, PUBLIC_PAGES[p].description);
  }
  // the home page title is used as written; the others get "| Hisho" from the root layout's template
  assert.deepEqual(pageMetadata('/').title, { absolute: PUBLIC_PAGES['/'].title });
  assert.equal(pageMetadata('/pricing').title, PUBLIC_PAGES['/pricing'].title);
});

test('sign-in pages are kept out of search results', () => {
  assert.deepEqual([...NOINDEX_PAGES].sort(), ['/forgot-password', '/login', '/reset-password', '/signup']);
  for (const p of NOINDEX_PAGES) {
    const m = pageMetadata(p);
    assert.deepEqual(m.robots, { index: false, follow: true });
  }
});

test('an unknown path is refused, so a typo cannot ship a blank title', () => {
  assert.throws(() => pageMetadata('/nope'));
});

test('the sitemap lists exactly the public pages on the live domain', () => {
  const urls = sitemap().map((e) => e.url).sort();
  assert.deepEqual(urls, paths.map((p) => (p === '/' ? SITE_URL : SITE_URL + p)).sort());
});

test('robots allows the public site, blocks the private app and points to the sitemap', () => {
  const r = robots();
  const rule = Array.isArray(r.rules) ? r.rules[0] : r.rules;
  assert.equal(rule.userAgent, '*');
  assert.equal(rule.allow, '/');
  const disallow = rule.disallow as string[];
  for (const prefix of ['/society', '/resident', '/platform', '/professional', '/api/', '/bill/', '/receipt/', '/join/']) {
    assert.ok(disallow.includes(prefix), `${prefix} is blocked`);
  }
  assert.deepEqual(disallow, [...PRIVATE_PREFIXES]);
  for (const p of paths) assert.ok(!disallow.some((d) => p !== '/' && p.startsWith(d)), `${p} stays crawlable`);
  assert.equal(r.sitemap, `${SITE_URL}/sitemap.xml`);
});

test('structured data prices match the pricing page', () => {
  const pricing = readFileSync('src/views/public/PricingPage.tsx', 'utf8');
  const rate = (tier: string) => Number(new RegExp(`tier_code: '${tier}'[^}]*?monthly_rate_per_unit_inr: (\\d+)`).exec(pricing)?.[1]);
  assert.equal(PLAN_PRICES.basic, rate('basic'));
  assert.equal(PLAN_PRICES.pro, rate('pro'));

  const [org, app] = structuredData();
  assert.equal(org['@type'], 'Organization');
  assert.equal(org.url, SITE_URL);
  assert.equal(org.email, 'support@hisho.in');
  assert.equal(app['@type'], 'SoftwareApplication');
  const offers = app.offers as Array<{ price: string; priceCurrency: string; name: string }>;
  assert.deepEqual(offers.map((o) => [o.name, o.price, o.priceCurrency]), [
    ['Basic', String(PLAN_PRICES.basic), 'INR'],
    ['Pro', String(PLAN_PRICES.pro), 'INR'],
  ]);
  // no unproven claims in the structured data: no ratings, reviews or a legal company name yet
  const json = JSON.stringify(structuredData());
  assert.ok(!/aggregateRating|review|legalName/i.test(json));
});

test('the share image exists at 1200 × 630', () => {
  assert.equal(OG_IMAGE.url, '/og-image.png');
  const file = `public${OG_IMAGE.url}`;
  assert.ok(existsSync(file));
  const png = readFileSync(file);
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 630);
});

test('every public page file uses its own metadata', () => {
  const files: Record<string, string> = {
    '/': 'src/app/page.tsx',
    '/features': 'src/app/features/page.tsx',
    '/societies': 'src/app/societies/page.tsx',
    '/accountants': 'src/app/accountants/page.tsx',
    '/security': 'src/app/security/page.tsx',
    '/pricing': 'src/app/pricing/page.tsx',
    '/contact': 'src/app/contact/page.tsx',
  };
  for (const [p, f] of Object.entries(files)) {
    const src = readFileSync(f, 'utf8');
    assert.ok(!src.startsWith("'use client'"), `${f} is a server component, so it can export metadata`);
    assert.ok(src.includes(`pageMetadata('${p}')`), `${f} exports pageMetadata('${p}')`);
  }
  for (const p of NOINDEX_PAGES) {
    assert.ok(readFileSync(`src/app${p}/layout.tsx`, 'utf8').includes(`pageMetadata('${p}')`), `${p} has a noindex layout`);
  }
  assert.ok(readFileSync('src/app/page.tsx', 'utf8').includes('application/ld+json'), 'home page carries the structured data');
});

test('the footer makes no compliance guarantee', () => {
  const footer = readFileSync('src/components/PublicFooter.tsx', 'utf8');
  assert.ok(!footer.includes('Model Bye-laws Compliant'));
  assert.ok(footer.includes('Built around model bye-laws'));
});
