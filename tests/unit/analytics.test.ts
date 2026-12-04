// Google Analytics runs only on the public website (the pages in the sitemap), never inside the signed-in
// app, and the contact form's demo request is counted as a lead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GA_MEASUREMENT_ID, GA_DISABLE_KEY, isTrackedHost, isTrackedPath, leadEvent } from '../../src/lib/analytics.ts';
import { PUBLIC_PAGES } from '../../src/lib/seo.ts';

test('the measurement id is the Hisho GA4 web stream', () => {
  assert.equal(GA_MEASUREMENT_ID, 'G-P0LP7XTFQL');
  assert.equal(GA_DISABLE_KEY, 'ga-disable-G-P0LP7XTFQL');
});

test('every public page is tracked, with or without a trailing slash', () => {
  for (const p of Object.keys(PUBLIC_PAGES)) {
    assert.equal(isTrackedPath(p), true, p);
    if (p !== '/') assert.equal(isTrackedPath(`${p}/`), true, `${p}/`);
  }
});

test('the signed-in app, sign-in pages and one-off links are never tracked', () => {
  for (const p of [
    '/login', '/signup', '/forgot-password', '/reset-password',
    '/society', '/society/abc/bills', '/resident', '/platform', '/professional', '/onboarding', '/setup',
    '/choose-society', '/bill/123', '/receipt/9', '/join/XYZ', '/api/notify', '/societies-extra', '/contactus',
    '', null, undefined,
  ]) {
    assert.equal(isTrackedPath(p), false, String(p));
  }
});

test('only the live domain is tracked, not local or preview addresses', () => {
  assert.equal(isTrackedHost('hisho.in'), true);
  assert.equal(isTrackedHost('www.hisho.in'), true);
  for (const h of ['localhost', '127.0.0.1', 'hisho.royal-paper-819b.workers.dev', 'sahvaas.vercel.app', 'evil-hisho.in', '', null]) {
    assert.equal(isTrackedHost(h), false, String(h));
  }
});

test('a demo request is sent as the GA4 generate_lead event with the page it came from', () => {
  assert.deepEqual(leadEvent('/contact', 96), ['event', 'generate_lead', { form: 'demo_request', page: '/contact', flats: 96 }]);
  assert.deepEqual(leadEvent('/contact', null), ['event', 'generate_lead', { form: 'demo_request', page: '/contact' }]);
});
