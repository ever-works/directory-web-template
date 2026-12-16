import type { Metadata } from 'next';
import { Providers } from './providers';
import { getCachedConfig } from '@/lib/content';
import { getCachedContentSignals } from '@/lib/content-signals';
import { notFound } from 'next/navigation';
import { routing } from '@/i18n/routing';
import { getMessages, setRequestLocale } from 'next-intl/server';
import { NextIntlClientProvider } from 'next-intl';
import { Toaster } from 'sonner';
import { PHProvider } from './integration/posthog/provider';
import PostHogPageView from './integration/posthog/page-view';
import { Locale } from '@/lib/constants';
import { Suspense } from 'react';
import Script from 'next/script';
import { ConditionalLayout } from '@/components/layout/conditional-layout';
import { DocumentShell } from '@/components/layout/document-shell';
import { siteConfig } from '@/lib/config';
import { getSiteName, getSiteTagline, getSiteDescription } from '@/lib/seo/site-identity';
import { generateOrganizationSchema, generateWebSiteSchema } from '@/lib/seo/schema';
import { SpeedInsights } from './integration/speed-insights';
import { Analytics, ThirdPartyAnalytics } from './integration/analytics';
import { SettingsProvider } from '@/components/providers/settings-provider';
import { SettingsModalProvider } from '@/components/providers/settings-modal-provider';
import { SettingsModal } from '@/components/settings-modal';
import { getChatSurface } from '@/components/ai/AiChatMount';
import { NavigationLoadingBar } from '@/components/navigation-loading-bar';
import {
	getCategoriesEnabled,
	getTagsEnabled,
	getCompaniesEnabled,
	getSurveysEnabled,
	getHeaderSubmitEnabled,
	getHeaderPricingEnabled,
	getHeaderLayoutEnabled,
	getHeaderLanguageEnabled,
	getHeaderThemeEnabled,
	getHeaderMoreEnabled,
	getHeaderSettingsEnabled,
	getHeaderMapEnabled,
	getHeaderLayoutDefault,
	getHeaderPaginationDefault,
	getHeaderThemeDefault,
	getLocationSettings,
	getFooterSubscribeEnabled,
	getFooterVersionEnabled,
	getFooterThemeSelectorEnabled,
	getAnalyticsSettings,
	getLocaleDetection
} from '@/lib/utils/settings';
import { LocaleSuggestionBanner } from '@/components/i18n/locale-suggestion-banner';
import { getBaseUrl } from '@/lib/utils/url-cleaner';
import { buildAgentSearchMeta } from '@/lib/agent-access/agent-search';
import { text as configText } from '@/lib/agent-access/dataset';
import { generateHreflangAlternates } from '@/lib/seo/hreflang';
import { DEFAULT_LOCALE } from '@/lib/constants';
import { analyticsConfig } from '@/lib/config/config-service';

const appUrl = getBaseUrl();

export const dynamicParams = true;

// No locale is prerendered at build: every page below renders on its first request, then the page
// cache (spec 061) keeps it. Builds have no content (the image is built without DATA_REPOSITORY and
// the content is cloned at run time), so a build-time copy of `/en/about`, `/en/map`, … is the
// no-data version. The page cache is memory only: whenever an entry is missing (a new pod, or
// evicted under crawler traffic) Next read that copy back from disk and served it `STALE`, a 404
// on `/alternatives` and `/map`, generic text on the others (all 15 classic sites, 2026-12-10).
// With nothing on disk a missing entry renders again instead.
export async function generateStaticParams() {
	return [];
}

/**
 * Generate metadata dynamically using siteConfig
 */
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
	const { locale } = await params;
	const siteName = await getSiteName();
	const siteTitle = `${siteName} | ${await getSiteTagline()}`;
	const siteDescription = await getSiteDescription();
	return {
		metadataBase: new URL(appUrl),
		title: siteTitle,
		description: siteDescription,
		keywords: siteConfig.keywords,
		// Override the root layout's `robots: 'noindex'` (which is
		// scoped to `not-found.tsx`) so public listing/detail pages
		// are indexable by default. Individual pages can still set
		// their own `robots` via their own `generateMetadata`.
		robots: { index: true, follow: true },
		openGraph: {
			title: siteTitle,
			description: siteDescription,
			type: 'website',
			siteName
		},
		alternates: {
			canonical: locale === DEFAULT_LOCALE ? '/' : `/${locale}`,
			languages: generateHreflangAlternates('/')
			// NOTE: feed autodiscovery <link rel="alternate"> tags are emitted
			// directly in JSX below — placing them in `alternates.types` here
			// would be replaced by any child page that defines its own
			// `alternates` (Next.js does not deep-merge `alternates`).
		}
	};
}

export default async function RootLayout({
	children,
	params
}: Readonly<{
	children: React.ReactNode;
	params: Promise<{ locale: string }>;
}>) {
	const { locale } = await params;

	if (!routing.locales.includes(locale as Locale)) {
		notFound();
	}

	// Ensure server-side i18n helpers use the current route locale
	// Next.js 16 / next-intl: unstable_setRequestLocale renamed to setRequestLocale
	setRequestLocale(locale);

	// Only getChatSurface() may publish validated chat settings. Keep the raw
	// block out of client providers even when a configured URL is rejected.
	const config = { ...(await getCachedConfig()), aiChat: undefined };
	const messages = await getMessages();

	// Read settings server-side for instant availability
	const categoriesEnabled = getCategoriesEnabled();
	const tagsEnabled = getTagsEnabled();
	const companiesEnabled = getCompaniesEnabled();
	const surveysEnabled = getSurveysEnabled();

	const { hasCategories, hasTags, hasCollections, hasComparisons, hasPosts } =
		await getCachedContentSignals(locale);

	const hasGlobalSurveys = false;

	const headerSettings = {
		submitEnabled: getHeaderSubmitEnabled(),
		pricingEnabled: getHeaderPricingEnabled(),
		layoutEnabled: getHeaderLayoutEnabled(),
		languageEnabled: getHeaderLanguageEnabled(),
		themeEnabled: getHeaderThemeEnabled(),
		moreEnabled: getHeaderMoreEnabled(),
		settingsEnabled: getHeaderSettingsEnabled(),
		mapEnabled: getHeaderMapEnabled(),
		layoutDefault: getHeaderLayoutDefault(),
		paginationDefault: getHeaderPaginationDefault(),
		themeDefault: getHeaderThemeDefault()
	};

	const footerSettings = {
		subscribeEnabled: getFooterSubscribeEnabled(),
		versionEnabled: getFooterVersionEnabled(),
		themeSelectorEnabled: getFooterThemeSelectorEnabled()
	};

	// Read location settings server-side
	const locationSettings = getLocationSettings();

	// Locale-detection strategy. `client-banner` (default) shows a small
	// dismissible banner suggesting the visitor's browser language while
	// keeping `/` edge-cacheable. `none` disables auto-detection entirely.
	// `server-redirect` (Pattern C) is opted into via the `LOCALE_DETECTION_MODE`
	// env var, not this YAML setting. See `docs/performance/locale-detection.md`
	// and Spec 019.
	const localeDetection = getLocaleDetection();

	// Generate structured data schemas for SEO
	// The directory's own identity, resolved on the server (Spec 042 / 062): the
	// build-time siteConfig defaults named every directory "Ever Works".
	const siteName = await getSiteName();
	const siteDescription = await getSiteDescription();
	const organizationSchema = generateOrganizationSchema({ name: siteName, url: appUrl, description: siteDescription });
	const websiteSchema = generateWebSiteSchema(locale, { name: siteName, description: siteDescription, url: appUrl });

	// Agent search (Spec 069): the `agent:*` meta tags advertise `/.well-known/search`
	// on every page. Same URLs as `buildDirectoryInfo()` (lib/agent-access/dataset.ts).
	// `works.yml` values are not type-checked: `text()` reads a number as its digits and anything
	// else that is not a string as empty, as `buildDirectoryInfo()` does, instead of throwing here.
	const agentBase = appUrl.replace(/\/+$/, '');
	const agentSearch = buildAgentSearchMeta({
		name: configText(config.company_name) || siteName,
		items_name: configText(config.items_name) || 'Items',
		endpoints: { search: `${agentBase}/.well-known/search?q={query}`, llms: `${agentBase}/llms.txt` }
	});

	// The document shell (html lang/dir, fonts, theme providers) is rendered here, with the
	// locale from the route, rather than in the root layout (Spec 061; see DocumentShell).
	return (
		<DocumentShell locale={locale}>
			{/*
				Feed autodiscovery. React + Next.js hoists these <link>
				tags into <head> automatically. Emitted in JSX (not via
				`alternates.types`) because Next.js replaces — never
				deep-merges — `alternates` when a child page defines it.
			*/}
			<link rel="alternate" type="application/rss+xml" href={`${appUrl}/rss.xml`} />
			<link rel="alternate" type="application/rss+xml" title="RSS" href={`${appUrl}/feed.xml`} />
			<link rel="alternate" type="application/atom+xml" href={`${appUrl}/atom.xml`} />
			<link rel="alternate" type="application/feed+json" href={`${appUrl}/feed.json`} />
			{/*
				Agent discovery (Agent Access Contract v1, Spec 062): the JSON Read
				API, its OpenAPI description and llms.txt, so an agent that lands on
				any page finds the machine-readable surface without scraping.
			*/}
			<link rel="alternate" type="application/json" title="Items (JSON)" href={`${appUrl}/data/items.json`} />
			<link rel="service-desc" type="application/openapi+json" href={`${appUrl}/data/openapi.json`} />
			<link rel="alternate" type="text/plain" title="llms.txt" href={`${appUrl}/llms.txt`} />
			{/*
				Agent search (Spec 069): the `agent:*` meta tags of the Search for
				Agents convention point at `/.well-known/search`, which answers
				Markdown. React hoists these <meta> tags into <head>.
			*/}
			{agentSearch ? (
				<>
					<meta name="agent:instructions" content={agentSearch.instructions} />
					<meta name="agent:endpoint" content={agentSearch.endpoint} />
					<meta name="agent:method" content={agentSearch.method} />
					<meta name="agent:documentation" content={agentSearch.documentation} />
				</>
			) : null}
			{/* Organization and WebSite JSON-LD schemas for Knowledge Panel and search features */}
			<script
				type="application/ld+json"
				dangerouslySetInnerHTML={{
					__html: JSON.stringify(organizationSchema).replace(/</g, '\\u003c')
				}}
			/>
			<script
				type="application/ld+json"
				dangerouslySetInnerHTML={{
					__html: JSON.stringify(websiteSchema).replace(/</g, '\\u003c')
				}}
			/>
			<Script src="https://assets.lemonsqueezy.com/lemon.js" strategy="afterInteractive" />
			<PHProvider>
				<Suspense fallback={null}>
					<PostHogPageView />
				</Suspense>
				<NextIntlClientProvider messages={messages}>
					<Toaster position="bottom-right" richColors />
					<SettingsProvider
						categoriesEnabled={categoriesEnabled}
						tagsEnabled={tagsEnabled}
						companiesEnabled={companiesEnabled}
						surveysEnabled={surveysEnabled}
						hasCategories={hasCategories}
						hasTags={hasTags}
						hasCollections={hasCollections}
						hasComparisons={hasComparisons}
						hasPosts={hasPosts}
						hasGlobalSurveys={hasGlobalSurveys}
						headerSettings={headerSettings}
						footerSettings={footerSettings}
						locationSettings={locationSettings}
					>
						<SettingsModalProvider>
							<Providers config={config}>
								{/* Global navigation loading bar */}
								<NavigationLoadingBar />
								<ConditionalLayout chatSurface={await getChatSurface()}>{children}</ConditionalLayout>
								{/* Settings Modal - Shared by header button */}
								<SettingsModal />
								{/* Locale suggestion banner — Pattern A from Spec 019. */}
								{localeDetection === 'client-banner' && <LocaleSuggestionBanner />}
							</Providers>
						</SettingsModalProvider>
					</SettingsProvider>
				</NextIntlClientProvider>
			</PHProvider>
			{/*
				Vercel Speed Insights Integration
				- Automatically detects Vercel environment and Speed Insights availability
				- Gracefully degrades when not enabled or not on a paid plan
				- Supports environment variable configuration (NEXT_PUBLIC_SPEED_INSIGHTS_ENABLED, NEXT_PUBLIC_SPEED_INSIGHTS_SAMPLE_RATE)
				- See: app/[locale]/integration/speed-insights/
			*/}
			<Suspense fallback={null}>
				<SpeedInsights />
			</Suspense>
			{/*
				Vercel Analytics Integration
				- Automatically detects Vercel environment and Analytics availability
				- Gracefully degrades when not enabled or not on a paid plan
				- Supports environment variable configuration (NEXT_PUBLIC_ANALYTICS_ENABLED, NEXT_PUBLIC_ANALYTICS_SAMPLE_RATE)
				- See: app/[locale]/integration/analytics/
			*/}
			<Suspense fallback={null}>
				<Analytics />
			</Suspense>
			{/* Merge environment config with UI-based settings */}
			{(() => {
				const uiSettings = getAnalyticsSettings();
				const mergedConfig = { ...analyticsConfig };
				
				// Deep merge known providers to preserve env vars (like IDs) if only toggled in UI
				const providers = ['googleAnalytics', 'plausible', 'dataFast', 'jitsu', 'segment', 'posthog', 'sentry', 'recaptcha'];
				providers.forEach(p => {
					if ((uiSettings as any)[p]) {
						(mergedConfig as any)[p] = { 
							...((analyticsConfig as any)[p] || {}), 
							...(uiSettings as any)[p] 
						};
					}
				});

				return <ThirdPartyAnalytics config={mergedConfig} />;
			})()}
		</DocumentShell>
	);
}
