import { pageMetadata } from '../../lib/seo.ts';

// The page itself is a client component; its search details (noindex) live here.
export const metadata = pageMetadata('/forgot-password');

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
