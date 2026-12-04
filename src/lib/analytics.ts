import { PUBLIC_PAGES } from './seo.ts';

// Google Analytics 4 for the public website only (tests/unit/analytics.test.ts). The id is public: it is in
// every tracked page's HTML anyway.
export const GA_MEASUREMENT_ID = 'G-P0LP7XTFQL';

// Google's documented switch: while window[GA_DISABLE_KEY] is true, gtag sends nothing.
export const GA_DISABLE_KEY = `ga-disable-${GA_MEASUREMENT_ID}`;

/** True only for the public pages in the sitemap. The signed-in app, sign-in pages and one-off links are never tracked. */
export function isTrackedPath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  return Object.prototype.hasOwnProperty.call(PUBLIC_PAGES, path);
}

/** Only the live site counts: not localhost, preview builds or the old workers.dev / vercel.app addresses. */
export function isTrackedHost(hostname: string | null | undefined): boolean {
  return hostname === 'hisho.in' || hostname === 'www.hisho.in';
}

/** The gtag call for a demo request from the contact form (GA4's recommended lead event). No name, email or phone. */
export function leadEvent(page: string, flats: number | null): [string, string, Record<string, string | number>] {
  return ['event', 'generate_lead', { form: 'demo_request', page, ...(flats ? { flats } : {}) }];
}

type Gtag = (...args: unknown[]) => void;

/** Sends a gtag call if analytics is loaded on this page; does nothing elsewhere. */
export function sendToAnalytics(args: unknown[]): void {
  if (typeof window === 'undefined') return;
  const gtag = (window as unknown as { gtag?: Gtag }).gtag;
  if (typeof gtag === 'function') gtag(...args);
}
