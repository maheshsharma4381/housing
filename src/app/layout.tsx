import type { Metadata, Viewport } from 'next';
import { Inter } from 'next/font/google';
import './globals.css';
import { AuthProvider } from '../context/AuthContext';
import { RouterProvider } from '../router/RouterContext';
import { OfflineIndicator } from '../components/OfflineIndicator';
import { NamePrompt } from '../components/NamePrompt';
import { AddMobilePrompt } from '../components/AddMobilePrompt';
import { ServiceWorkerRegister } from '../components/ServiceWorkerRegister';
import { FeedbackHost } from '../components/ui/feedback';
import { PublicAnalytics } from '../components/PublicAnalytics';
import { OG_IMAGE, SITE_URL } from '../lib/seo.ts';

const inter = Inter({ subsets: ['latin'], display: 'swap', variable: '--font-inter' });

export const viewport: Viewport = {
  // the Hisho brand orange (--brand); the app has no dark mode switch yet, so one colour
  themeColor: '#c2410c',
  width: 'device-width',
  initialScale: 1,
};

// Defaults for every page; public pages set their own title, description and canonical (src/lib/seo.ts)
export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: { default: 'Hisho - Housing Society Management', template: '%s | Hisho' },
  description: 'Maintenance bills, UPI payments, receipts, notices and complaints for housing societies, with double-entry books your CA can trust.',
  openGraph: {
    title: 'Hisho - Housing Society Management',
    description: 'Maintenance bills, UPI payments, receipts, notices and complaints for housing societies, with double-entry books your CA can trust.',
    type: 'website',
    siteName: 'Hisho',
    locale: 'en_IN',
    images: [OG_IMAGE],
  },
  twitter: { card: 'summary_large_image' },
  appleWebApp: {
    capable: true,
    // 'default': a light status bar; the page starts below it (translucent would put the header under the clock and notch)
    statusBarStyle: 'default',
    title: 'Hisho',
  },
  icons: {
    icon: [{ url: '/icon.svg', type: 'image/svg+xml' }, { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
    // the iPhone Home Screen ignores SVG
    apple: [{ url: '/icons/apple-touch-icon.png', sizes: '180x180' }],
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className={inter.variable}>
      <body className="bg-canvas text-fg antialiased selection:bg-brand-soft min-h-screen flex flex-col font-sans">
        <RouterProvider>
          <AuthProvider>
            <div className="flex-1 flex flex-col">
              {children}
            </div>
            <OfflineIndicator />
            <NamePrompt />
            <AddMobilePrompt />
            <ServiceWorkerRegister />
            <FeedbackHost />
            <PublicAnalytics />
          </AuthProvider>
        </RouterProvider>
      </body>
    </html>
  );
}
