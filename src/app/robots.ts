import type { MetadataRoute } from 'next';
import { PRIVATE_PREFIXES, SITE_URL } from '../lib/seo.ts';

// /robots.txt: crawl the public website, not the signed-in app. (Cloudflare may add its own
// "content signals" comments above these lines; they do not change the rules.)
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: '*', allow: '/', disallow: [...PRIVATE_PREFIXES] }],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
