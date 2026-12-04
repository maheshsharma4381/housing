'use client';

import { useEffect, useState } from 'react';
import Script from 'next/script';
import { usePathname } from 'next/navigation';
import { GA_DISABLE_KEY, GA_MEASUREMENT_ID, isTrackedHost, isTrackedPath } from '../lib/analytics.ts';

type GtagWindow = Window & { dataLayer?: unknown[]; gtag?: (...args: unknown[]) => void } & Record<string, unknown>;

/**
 * Google Analytics for the public website only. The script loads the first time someone opens a public page
 * on hisho.in; on every other page (sign-in, the society app, bills, receipts) GA is switched off with
 * Google's ga-disable flag, so nothing from inside the app is sent. Page views are sent here, one per public
 * page, not by GA's automatic history tracking.
 */
export function PublicAnalytics() {
  const pathname = usePathname();
  const [load, setLoad] = useState(false);

  useEffect(() => {
    const w = window as unknown as GtagWindow;
    const tracked = isTrackedHost(w.location.hostname) && isTrackedPath(pathname);
    w[GA_DISABLE_KEY] = !tracked;
    if (!tracked) return;
    if (!w.gtag) {
      w.dataLayer = w.dataLayer || [];
      // gtag.js reads the arguments object itself, as in Google's own snippet
      w.gtag = function gtag() {
        // eslint-disable-next-line prefer-rest-params
        w.dataLayer!.push(arguments);
      };
      w.gtag('js', new Date());
      w.gtag('config', GA_MEASUREMENT_ID, { send_page_view: false });
      setLoad(true);
    }
    w.gtag('event', 'page_view', { page_location: w.location.href, page_path: pathname });
  }, [pathname]);

  return load ? (
    <Script src={`https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}`} strategy="afterInteractive" />
  ) : null;
}
