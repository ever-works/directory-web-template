export const revalidate = 3600;

import { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { DocsPageContent } from './docs-page-content';
import { getBaseUrl } from '@/lib/utils/url-cleaner';
import { generateHreflangAlternates, getLocalizedUrl } from '@/lib/seo/hreflang';
import { getSiteName } from '@/lib/seo/site-identity';
import { Locale } from '@/lib/constants';

// Public origin: NEXT_PUBLIC_CANONICAL_URL when pinned (and valid), else the
// app URL. getBaseUrl() validates both, so a malformed pin cannot make
// `new URL(appUrl)` below throw.
const appUrl = getBaseUrl();

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale });

  return {
    metadataBase: new URL(appUrl),
    // The configured site name, not the template's own brand.
    title: `${t('help.DOCS_PAGE_TITLE')} | ${await getSiteName()}`,
    description: t('help.DOCS_PAGE_DESCRIPTION'),
    alternates: {
      canonical: getLocalizedUrl('/docs', locale as Locale),
      languages: generateHreflangAlternates('/docs')
    }
  };
}

export default async function DocsPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  // Sets the request locale for next-intl's server helpers, so they do not read it from the request
  // headers: a cached render that reads headers fails (spec 061).
  setRequestLocale(locale);
  return <DocsPageContent />;
}
