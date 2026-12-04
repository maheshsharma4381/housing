import { PublicHeader } from '../components/PublicHeader';
import { HomePage } from '../views/public/HomePage';
import { PublicFooter } from '../components/PublicFooter';
import { pageMetadata, structuredData } from '../lib/seo.ts';

export const metadata = pageMetadata('/');

export default function Page() {
  return (
    <div className="flex-1 flex flex-col">
      <script
        type="application/ld+json"
        // static JSON from our own constants (src/lib/seo.ts), not user input
        dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData()) }}
      />
      <PublicHeader />
      <main className="flex-1">
        <HomePage />
      </main>
      <PublicFooter />
    </div>
  );
}
