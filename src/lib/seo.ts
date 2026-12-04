import type { Metadata } from 'next';

// Search and share details for the public website, kept in one place (tests/unit/seo.test.ts).
export const SITE_URL = 'https://hisho.in';

// Same as the pricing page's FALLBACK (the test checks they agree). ₹ per flat per month, before GST.
export const PLAN_PRICES = { basic: 10, pro: 18 } as const;

export const OG_IMAGE = { url: '/og-image.png', width: 1200, height: 630, alt: 'Hisho: housing society management and accounting' };

interface PageSeo { title: string; description: string }

// Titles are shown as "<title> | Hisho" (root layout template), except the home page.
export const PUBLIC_PAGES: Record<string, PageSeo> = {
  '/': {
    title: 'Hisho: Housing Society Management & Accounting App',
    description: 'Run your housing society from your phone: maintenance bills, UPI collection, receipts, notices and double-entry books your CA can trust. 30-day free trial.',
  },
  '/features': {
    title: 'Features: Society Billing, UPI Collection & Books',
    description: 'Maintenance bills by flat or sq ft, UPI collection with UTR check, two-step expense approvals, automatic double-entry books, GSTR-2B matching and tickets.',
  },
  '/societies': {
    title: 'For Society Secretaries, Treasurers & Chairmen',
    description: 'Bills on the 1st, UPI payments matched to the bank, notices with read receipts, NOC requests and approvals from your phone. Built for society committees.',
  },
  '/accountants': {
    title: 'For CAs: Society Audit, GSTR-2B, TDS & Tally Export',
    description: "A portal for the society's CA or auditor: ledgers, I&E, balance sheet, GSTR-2B matching, TDS register and Tally XML export, with only the access you are given.",
  },
  '/security': {
    title: 'Security & Data Protection for Society Records',
    description: "Each society's data is kept separate, every change is logged with a name and date, servers are in Mumbai and GST portal passwords are never stored.",
  },
  '/pricing': {
    title: 'Pricing: From ₹10 per Flat per Month',
    description: "Basic ₹10 and Pro ₹18 per flat per month plus GST. 30-day free trial of every feature: no card, no setup fee and no charge on residents' UPI payments.",
  },
  '/contact': {
    title: 'Book a Demo for Your Housing Society',
    description: 'Book a free demo of Hisho for your managing committee. We help move your existing records and set up your 30-day trial. Based in Thane, Mumbai.',
  },
};

// Sign-in pages: useful to people, not to search results.
const NOINDEX_TITLES: Record<string, string> = {
  '/login': 'Log in',
  '/signup': 'Start your free trial',
  '/forgot-password': 'Forgot password',
  '/reset-password': 'Reset password',
};
export const NOINDEX_PAGES = Object.keys(NOINDEX_TITLES);

// The signed-in app and one-off links (bills, receipts, invites) stay out of search.
// Note: '/society' does not match '/societies' (robots rules are plain prefixes).
export const PRIVATE_PREFIXES = [
  '/society', '/resident', '/platform', '/professional', '/onboarding', '/setup', '/choose-society',
  '/api/', '/bill/', '/receipt/', '/join/',
] as const;

export function pageMetadata(path: string): Metadata {
  const page = PUBLIC_PAGES[path];
  if (page) {
    return {
      title: path === '/' ? { absolute: page.title } : page.title,
      description: page.description,
      alternates: { canonical: path },
      openGraph: {
        url: path,
        title: path === '/' ? page.title : `${page.title} | Hisho`,
        description: page.description,
        type: 'website',
        siteName: 'Hisho',
        locale: 'en_IN',
        images: [OG_IMAGE],
      },
    };
  }
  const title = NOINDEX_TITLES[path];
  if (title) return { title, robots: { index: false, follow: true } };
  throw new Error(`No search details for ${path}: add it to src/lib/seo.ts`);
}

// JSON-LD for the home page. Only facts the website already states: no ratings, reviews or legal name.
export function structuredData(): Array<Record<string, unknown>> {
  return [
    {
      '@context': 'https://schema.org',
      '@type': 'Organization',
      name: 'Hisho',
      url: SITE_URL,
      logo: `${SITE_URL}/icons/icon-512.png`,
      email: 'support@hisho.in',
      address: { '@type': 'PostalAddress', addressLocality: 'Thane', addressRegion: 'Maharashtra', addressCountry: 'IN' },
    },
    {
      '@context': 'https://schema.org',
      '@type': 'SoftwareApplication',
      name: 'Hisho',
      url: SITE_URL,
      applicationCategory: 'BusinessApplication',
      operatingSystem: 'Web browser (Android, iPhone, desktop)',
      description: PUBLIC_PAGES['/'].description,
      offers: [
        { '@type': 'Offer', name: 'Basic', price: String(PLAN_PRICES.basic), priceCurrency: 'INR', description: 'Per flat per month, plus GST. Minimum 20 flats.' },
        { '@type': 'Offer', name: 'Pro', price: String(PLAN_PRICES.pro), priceCurrency: 'INR', description: 'Per flat per month, plus GST. Minimum 20 flats.' },
      ],
    },
  ];
}
