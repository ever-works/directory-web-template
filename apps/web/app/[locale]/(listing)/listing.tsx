import { getTranslations, getLocale } from 'next-intl/server';
import { Category, ItemData, Tag, getCachedHeroContent } from '@/lib/content';
import GlobalsClient from './globals-client';
import Hero from '@/components/hero';
import CustomHero from '@/components/custom-hero';
import { ListingFilterScope } from './listing-filter-scope';
import { configManager } from '@/lib/config-manager';
import { getHeroBadgeText, getHeroTitle, getHeroTitleGradient, getHeroDescription } from '@/lib/utils/settings';
import { BreadcrumbJsonLd } from '@/components/seo/breadcrumb-json-ld';
import { DEFAULT_LOCALE } from '@/lib/constants';
import type { ListingPageStyle } from '@/lib/utils/listing-page-href';

type ListingProps = {
	total: number;
	start: number;
	page: number;
	basePath: string;
	categories: Category[];
	tags: Tag[];
	items: ItemData[];
	initialTag?: string | null;
	initialCategory?: string | null;
	/** Query string (without `?`) of a filtered listing rendered per request. */
	search?: string;
	/** Where the route reads its page number (`'query'`: `/categories/<id>?page=<n>`; default `<basePath>/<n>`). */
	pageStyle?: ListingPageStyle;
	/**
	 * Emit the BreadcrumbList JSON-LD for this listing (default). Pages that
	 * emit their own trail (category, tag) pass `false`, so a page carries
	 * one BreadcrumbList, not two.
	 */
	emitBreadcrumbJsonLd?: boolean;
	/**
	 * A layout above the page already renders the `ListingFilterScope` (`discover/[page]/layout.tsx`,
	 * `tags/[tag]/layout.tsx`, `categories/[category]/layout.tsx`), so the filter state survives the
	 * switch between a cached twin and its dynamic route (Spec 061).
	 */
	filterScopeInLayout?: boolean;
};

export default async function Listing(props: ListingProps) {
	const t = await getTranslations('listing');
	const tCommon = await getTranslations('common');
	const locale = await getLocale();
	const config = configManager.getConfig();
	const homepageSettings = config.settings?.homepage;
	const heroEnabled = homepageSettings?.hero_enabled ?? true;
	const searchEnabled = homepageSettings?.search_enabled ?? true;
	const defaultView = homepageSettings?.default_view ?? 'classic';

	// Hero text: use settings values with translation fallback
	const heroBadgeText = getHeroBadgeText() ?? t('INTRODUCING_EVER_WORKS');
	const heroTitle = getHeroTitle() ?? t('THE_BEST');
	const heroTitleGradient = getHeroTitleGradient() ?? t('DIRECTORY_WEBSITE_TEMPLATE');
	const heroDescription = getHeroDescription() ?? t('DEMO_DESCRIPTION');

	// Check for custom hero configuration
	const customHeroConfig = config.custom_hero;
	const customHeroEnabled = customHeroConfig?.enabled && customHeroConfig?.source;

	// Fetch custom hero content if enabled
	let customHeroContent = null;
	if (customHeroEnabled) {
		customHeroContent = await getCachedHeroContent(customHeroConfig.source, locale);
	}

	// Determine which hero to render
	const shouldShowCustomHero = customHeroEnabled && customHeroContent;

	const filterProviderKey = `${locale}:${props.basePath}:${props.initialCategory ?? ''}:${props.initialTag ?? ''}`;

	// Build a BreadcrumbList trail for whichever listing variant is being rendered.
	// Home (basePath '/'), discover, and category/tag-filtered listings all
	// expose useful structure to AI/search agents.
	const localePrefix = locale === DEFAULT_LOCALE ? '' : `/${locale}`;
	const breadcrumbItems: { name: string; url?: string }[] = [
		{ name: tCommon('HOME'), url: `${localePrefix || '/'}` }
	];
	if (props.initialCategory) {
		breadcrumbItems.push({ name: tCommon('CATEGORIES'), url: `${localePrefix}/categories` });
		breadcrumbItems.push({ name: props.initialCategory });
	} else if (props.initialTag) {
		breadcrumbItems.push({ name: tCommon('TAGS'), url: `${localePrefix}/tags` });
		breadcrumbItems.push({ name: props.initialTag });
	} else if (props.basePath === '/discover') {
		breadcrumbItems.push({ name: tCommon('DISCOVER'), url: `${localePrefix}/discover` });
	}

	const listing = (
		<>
			{props.emitBreadcrumbJsonLd !== false && <BreadcrumbJsonLd items={breadcrumbItems} />}
			{shouldShowCustomHero && customHeroContent ? (
				<CustomHero
					content={customHeroContent.content}
					frontmatter={customHeroContent.frontmatter}
					className="min-h-screen"
				>
					<GlobalsClient {...props} searchEnabled={searchEnabled} defaultView={defaultView} />
				</CustomHero>
			) : heroEnabled ? (
				<Hero
					badgeText={heroBadgeText}
					title={
						<div className=" font-bold text-balance text-2xl sm:text-3xl md:text-4xl text-center">
							{heroTitle} <br className="hidden md:block" />
							<span className="bg-linear-to-r from-theme-primary-500 via-purple-500 to-theme-primary-600 bg-clip-text text-transparent">
								{heroTitleGradient}
							</span>
						</div>
					}
					description={heroDescription}
					className="min-h-screen text-center"
				>
					<GlobalsClient {...props} searchEnabled={searchEnabled} defaultView={defaultView} />
				</Hero>
			) : (
				<div className="min-h-screen pt-24">
					<GlobalsClient {...props} searchEnabled={searchEnabled} defaultView={defaultView} />
				</div>
			)}
		</>
	);

	if (props.filterScopeInLayout) {
		return listing;
	}
	return (
		<ListingFilterScope key={filterProviderKey} initialTag={props.initialTag} initialCategory={props.initialCategory}>
			{listing}
		</ListingFilterScope>
	);
}

export type { ListingProps };
