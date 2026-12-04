import type { MetadataRoute } from 'next';
import { PUBLIC_PAGES, SITE_URL } from '../lib/seo.ts';

// /sitemap.xml: the public website only (the signed-in app is private).
export default function sitemap(): MetadataRoute.Sitemap {
  return Object.keys(PUBLIC_PAGES).map((path) => ({
    url: path === '/' ? SITE_URL : SITE_URL + path,
    changeFrequency: 'monthly',
    priority: path === '/' ? 1 : 0.8,
  }));
}
