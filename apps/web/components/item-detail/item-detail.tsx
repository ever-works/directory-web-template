'use client';
import { Suspense, use } from 'react';
import { ItemBreadcrumb } from './breadcrumb';
import { ItemIcon } from './item-icon';
import { getVideoEmbedUrl, toTitleCase, slugify, cn } from '@/lib/utils';
// ShareButton and VoteButton replaced by compact, inline actions in this view
import { Globe, Share2, ThumbsUp } from 'lucide-react';
import { toast } from 'sonner';
import { useItemVote } from '@/hooks/use-item-vote';
import { CommentsSection } from './comments-section';
// VoteButton replaced by CompactVote in this file
import { RatingDisplay } from './rating-display';
import ReportButton from '../report-button';
import { PromoCode } from '@/lib/content';
import { PromoCodeComponent } from '../promo-code/promo-code';
import { FavoriteButton } from '../favorite-button';
import type { ItemData } from '@/lib/content';
import type { ItemLocationData } from '@/lib/types/item';
import { ItemStatsSection } from './item-stats-section';
import dynamic from 'next/dynamic';
import { Link } from '@/i18n/navigation';
import { tagLabel, tagPath } from '@/lib/utils/tag-path';
import { itemPriceFullText } from '@/lib/item-price';

// Server-rendered (no `ssr: false`) so the similar items' links are in the HTML:
// they are the item page's internal links to related items (Spec 062). Still a
// separate chunk; the carousel only measures its container in effects.
const ItemsCarousel = dynamic(
	() => import('@/components/shared/items-carousel').then((m) => ({ default: m.ItemsCarousel })),
	{ loading: () => null }
);
import { LocationSection } from './LocationSection';
import { UserSurveySection } from '@/components/surveys/user-survey-section';
import { useTranslations } from 'next-intl';
import { generateProductSchema, generateBreadcrumbSchema, jsonLdScript, BreadcrumbItem } from '@/lib/seo/schema';
import { ratingWhenEnabled, type RatingSummary } from '@/lib/seo/aggregate-rating';
import { useFeatureFlagsWithSimulation } from '@/hooks/use-feature-flags-with-simulation';
import { useParams } from 'next/navigation';
import { siteConfig } from '@/lib/config/client';
import { DEFAULT_LOCALE } from '@/lib/constants';
// ItemCTAButton not used in compact layout
import { useCategoriesEnabled } from '@/hooks/use-categories-enabled';
import { useSurveysEnabled } from '@/hooks/use-surveys-enabled';
import { useTagsEnabled } from '@/hooks/use-tags-enabled';
import { ItemDetailSkeleton } from '@/components/ui/skeleton';
import { Container, useContainerWidth } from '../ui/container';
import { SidebarSponsor, useSponsorAdsContext } from '@/components/sponsor-ads';
import { StickyMobileCTA } from './sticky-mobile-cta';
import { TableOfContents } from './table-of-contents';
import type { TocHeading } from '@/lib/utils/extract-headings';
import type { RelationSection } from '@/lib/item-relation-index';
import { ItemRelations } from './item-relations';

export interface ItemDetailProps {
	meta: {
		name: string;
		description: string;
		category: any;
		icon_url?: string;
		updated_at?: string;
		source_url?: string;
		tags?: Array<string | { name: string; id: string }>;
		video_url?: string;
		slug?: string;
		promo_code?: PromoCode;
		/** Display text as the data repository states it (spec 064); read through `itemPriceFullText` (the page shows it whole). */
		price?: string | number;
		allItems?: ItemData[];
		action?: 'visit-website' | 'start-survey' | 'buy';
		showSurveys?: boolean;
		publisher?: string;
		location?: ItemLocationData;
	};
	renderedContent: React.ReactNode;
	categoryName: string;
	/**
	 * Promise of the "Similar Products" items, streamed from the server so the
	 * page's first paint doesn't block on the full-catalogue similarity scan.
	 * Consumed below via React 19 `use()` inside a dedicated Suspense boundary.
	 * When absent, the component falls back to the eager `meta.allItems`.
	 */
	similarItemsPromise?: Promise<ItemData[]>;
	/** Headings extracted from the MDX content for the Table of Contents sidebar card. */
	headings?: TocHeading[];
	/** Review rating summary computed on the server; feeds the Product `aggregateRating` JSON-LD. */
	rating?: RatingSummary | null;
	/**
	 * Public origin resolved on the server (getBaseUrl()). The build-time
	 * `siteConfig.url` names the fallback origin on images built without
	 * NEXT_PUBLIC_APP_URL, so the JSON-LD URLs use this when given.
	 */
	siteUrl?: string;
	/**
	 * Relation cards built on the server from the directory's items (spec 070), streamed like the
	 * similar items so the catalogue-wide read never blocks the first paint. None renders as before.
	 */
	relationSectionsPromise?: Promise<RelationSection[]>;
}

/** An absolute http(s) URL for an item image, or undefined. */
function absoluteImage(url: string | undefined, origin: string): string | undefined {
	if (!url) return undefined;
	try {
		const resolved = new URL(url, `${origin}/`);
		return resolved.protocol === 'http:' || resolved.protocol === 'https:' ? resolved.toString() : undefined;
	} catch {
		return undefined;
	}
}

/** The item's own `brand` (a string or `{ name }`), or undefined. */
function brandNameOf(brand: unknown): string | undefined {
	const name = typeof brand === 'string' ? brand : (brand as { name?: unknown } | null | undefined)?.name;
	return typeof name === 'string' && name.trim() ? name.trim() : undefined;
}

function ItemDetailContent({
	meta,
	renderedContent,
	categoryName,
	similarItemsPromise,
	headings = [],
	rating,
	siteUrl,
	relationSectionsPromise
}: ItemDetailProps) {
	const t = useTranslations();
	const params = useParams();
	const locale = params.locale as string;
	const { categoriesEnabled } = useCategoriesEnabled();
	const { surveysEnabled } = useSurveysEnabled();
	const { tagsEnabled } = useTagsEnabled();
	const { sponsors } = useSponsorAdsContext();
	// The rating badge (RatingDisplay) hides when the viewer's flags turn ratings off, database
	// simulation "disabled" included; the markup follows it (spec 057 R4). While the flags are
	// still loading (server render, hydration) the server's rating is kept.
	const { features, isPending: featureFlagsPending } = useFeatureFlagsWithSimulation();
	const containerWidth = useContainerWidth();
	const isFluid = containerWidth === 'fluid';
	const price = itemPriceFullText(meta.price);
	// Tags without text or a usable path are left out rather than linked to `/tags/`.
	const tagLinks = (Array.isArray(meta.tags) ? meta.tags : []).flatMap((tag) => {
		const label = tagLabel(tag);
		const href = tagPath(tag);
		return label && href ? [{ label, href }] : [];
	});
	const firstCategory = Array.isArray(meta.category) ? meta.category[0] : meta.category;
	const rawCategoryId = typeof firstCategory === 'string'
		? firstCategory
		: (firstCategory as { id?: string })?.id;
	const encodedCategory = encodeURIComponent(slugify(rawCategoryId || categoryName));
	const localePrefix = locale === DEFAULT_LOCALE ? '' : `/${locale}`;

	const origin = (siteUrl || siteConfig.url).replace(/\/+$/, '');

	// Product schema for SEO: the item's own data only. No Offer (an item's
	// `price`, spec 064, is display text with no amount or currency to publish)
	// and no brand unless the item names one: before Spec 062 the directory's
	// own brand was published as every item's brand.
	const productSchema = generateProductSchema({
		name: meta.name,
		description: meta.description,
		image: absoluteImage(meta.icon_url, origin),
		url: `${origin}${localePrefix}/items/${meta.slug}`,
		category: categoryName,
		sourceUrl: meta.source_url,
		brandName: brandNameOf((meta as { brand?: unknown }).brand),
		rating: ratingWhenEnabled(rating, featureFlagsPending || features.ratings)
	});

	// Generate Breadcrumb schema for SEO
	const breadcrumbItems: BreadcrumbItem[] = [
		{
			name: t('common.HOME'),
			url: `${origin}${localePrefix || '/'}`
		}
	];

	// Add category breadcrumb if categories are enabled and category exists
	if (categoriesEnabled && categoryName) {
		breadcrumbItems.push({
			name: toTitleCase(categoryName),
			url: `${origin}${localePrefix}/categories/${encodedCategory}`
		});
	}

	// Add current item
	breadcrumbItems.push({
		name: meta.name,
		url: `${origin}${localePrefix}/items/${meta.slug}`
	});

	const breadcrumbSchema = generateBreadcrumbSchema(breadcrumbItems);

	return (
		<div className="min-h-screen bg-gray-50/40 dark:bg-transparent pb-10 lg:pb-20">
			{/* Product Schema JSON-LD */}
			<script
				type="application/ld+json"
				dangerouslySetInnerHTML={{ __html: jsonLdScript(productSchema) }}
			/>
			{/* Breadcrumb Schema JSON-LD */}
			<script
				type="application/ld+json"
				dangerouslySetInnerHTML={{ __html: jsonLdScript(breadcrumbSchema) }}
			/>
			<Container maxWidth="7xl" padding="default" useGlobalWidth className="py-8 lg:py-12">
				{/* Breadcrumb row */}
				<div className="mb-8">
					<ItemBreadcrumb name={meta.name} category={meta.category} categoryName={categoryName} />
				</div>

				<div className={`flex flex-col lg:flex-row ${isFluid ? 'gap-8 lg:gap-16 lg:w-[92%] lg:mx-auto' : 'gap-10 lg:gap-14'}`}>
					{/* ── Left column ─────────────────────────────────────── */}
					<div className={isFluid ? 'lg:w-[65%] min-w-0' : 'lg:w-2/3 min-w-0'}>

						{/* Hero header */}
						<div className="flex items-start gap-5 mb-6">
							<div className="shrink-0 mt-0.5">
								<ItemIcon iconUrl={meta.icon_url} name={meta.name} />
							</div>
							<div className="flex-1 min-w-0">
								<h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-gray-900 dark:text-white leading-tight mb-2">
									{meta.name}
								</h1>
								{/* Price (spec 064): only when the item has one, so a page without it is unchanged */}
								{price && (
									<p className="text-lg font-semibold tabular-nums text-foreground break-words mb-2">
										{price}
									</p>
								)}
								<p className="text-sm text-gray-500 dark:text-gray-400 leading-relaxed line-clamp-2">
									{meta.description}
								</p>
							</div>
						</div>

						{/* Action bar */}
						<div className="flex items-center gap-2 mb-8 pb-8 border-b border-gray-200 dark:border-white/8">
							<a
								href={meta.source_url || '#'}
								target="_blank"
								rel="noreferrer"
								title={t('common.VISIT_WEBSITE')}
								className="inline-flex items-center gap-2 h-9 px-4 text-xs font-semibold rounded-lg bg-gray-900 dark:bg-white text-white dark:text-gray-900 hover:bg-gray-700 dark:hover:bg-gray-100 transition-colors duration-150 shadow-sm"
							>
								<Globe className="w-3.5 h-3.5" />
								{t('common.VISIT_WEBSITE')}
							</a>

							<div className="h-5 w-px bg-gray-200 dark:bg-white/10 mx-1" />

							<FavoriteButton
								itemSlug={meta.slug || ''}
								itemName={meta.name}
								itemIconUrl={meta.icon_url}
								itemCategory={
									Array.isArray(meta.category)
										? typeof meta.category[0] === 'string'
											? meta.category[0]
											: meta.category[0]?.name
										: typeof meta.category === 'string'
											? meta.category
											: meta.category?.name
								}
								variant="heart"
								size="sm"
								showText={false}
								className="w-9 h-9 p-0 rounded-lg border border-gray-200 dark:border-white/8 bg-white dark:bg-white/3 hover:bg-gray-50 dark:hover:bg-white/6 transition-colors"
							/>

							<button
								type="button"
								title={t('common.SHARE')}
								onClick={async (e) => {
									e.preventDefault();
									try {
										await navigator.clipboard.writeText(meta.source_url || window.location.href);
										toast.success(t('common.LINK_COPIED'));
									} catch {
										toast.error(t('common.SHARE_ERROR'));
									}
								}}
								className="w-9 h-9 inline-flex items-center justify-center rounded-lg bg-white dark:bg-white/3 text-gray-500 dark:text-gray-400 border border-gray-200 dark:border-white/8 hover:bg-gray-50 dark:hover:bg-white/6 hover:text-gray-700 dark:hover:text-gray-200 transition-colors duration-150"
							>
								<Share2 className="w-4 h-4" />
							</button>

							<CompactVote itemId={meta.slug || meta.name} />
						</div>

						{/* Video embed */}
						{meta.video_url && (
							<div className="mb-10">
								<div className="relative pb-[56.25%] h-0 overflow-hidden rounded-2xl border border-gray-200 dark:border-white/8 shadow-sm">
									<iframe
										src={getVideoEmbedUrl(meta.video_url)}
										title={`Video Demo for ${meta.name}`}
										frameBorder="0"
										allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
										allowFullScreen
										className="absolute top-0 left-0 w-full h-full"
									/>
								</div>
							</div>
						)}

						{/* Main content body */}
						<div className="prose-container">
							{renderedContent}
							<div className="flex justify-start mt-8 pt-6 border-t border-gray-100 dark:border-white/6">
								<ReportButton contentType="item" contentId={meta.slug || meta.name} />
							</div>
						</div>

						{/* Location */}
						<div className="mt-10">
							<LocationSection location={meta.location} itemName={meta.name} itemSlug={meta.slug || ''} />
						</div>

						{/* Surveys */}
						{meta.showSurveys !== false && surveysEnabled && (
							<div className="mt-10">
								<UserSurveySection item={meta} />
							</div>
						)}

						{/* Comments */}
						<div className="mt-10 relative z-40">
							<CommentsSection itemId={meta.slug || meta.name} />
						</div>
					</div>

					{/* Right column */}
					<div className={`${isFluid ? 'lg:w-[25%] lg:shrink-0' : 'lg:w-1/3'} space-y-6 relative`}>
						<div className="bg-white dark:bg-white/3 rounded-xl p-4 border border-gray-200 dark:border-white/6 shadow-sm">
							<div className="flex items-center gap-4 mb-6">
								<div className="p-1.5 bg-linear-to-br from-emerald-100 to-teal-100 dark:from-emerald-900/30 dark:to-teal-900/30 rounded-xl">
									<svg
										className="w-4 h-4 text-emerald-600 dark:text-emerald-400"
										fill="none"
										stroke="currentColor"
										viewBox="0 0 24 24"
										xmlns="http://www.w3.org/2000/svg"
									>
										<path
											strokeLinecap="round"
											strokeLinejoin="round"
											strokeWidth="2"
											d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
										></path>
									</svg>
								</div>
							<h2 className="text-sm font-semibold text-gray-900 dark:text-white">
									{t('itemDetail.INFORMATION')}
								</h2>
							</div>
							<div className="space-y-3">
								<RatingDisplay itemId={meta.slug || meta.name} />

								{/* Publisher - Only show if defined */}
								{meta.publisher && (
									<div className="flex justify-between items-center py-3 border-b border-gray-100 dark:border-white/6">
										<span className="text-sm text-gray-600 dark:text-gray-400">
											{t('itemDetail.PUBLISHER')}
										</span>
										<span className="text-sm font-medium text-gray-900 dark:text-white">{meta.publisher}</span>
									</div>
								)}
								{/* Website - Only show if source_url exists */}
								{meta.source_url && (
									<div className="flex text-xs justify-between items-center py-3 border-b border-gray-100 dark:border-white/6">
										<span className="text-xs text-gray-600 dark:text-gray-400">
											{t('itemDetail.WEBSITE')}
										</span>
										{(() => {
											try {
												const hostname = new URL(meta.source_url).hostname;
												return (
													<a
														href={meta.source_url}
														target="_blank"
														rel="noopener noreferrer"
														className="text-xs font-medium text-theme-primary-600 hover:text-theme-primary-700 dark:text-theme-primary-500 dark:hover:text-theme-primary-400"
													>
														{hostname}
													</a>
												);
											} catch {
												return (
													<span className="text-xs font-medium text-gray-400 dark:text-gray-600 cursor-not-allowed">
														N/A
													</span>
												);
											}
										})()}
									</div>
								)}
								<div className="flex justify-between items-center py-3">
									<span className="text-xs text-gray-600 dark:text-gray-400">
										{t('itemDetail.LAST_UPDATED')}
									</span>
									<span className="text-xs font-medium text-gray-900 dark:text-white">
										{meta.updated_at
											? new Date(meta.updated_at).toLocaleDateString('en-US', {
												year: 'numeric',
												month: 'short',
												day: 'numeric'
											})
											: 'N/A'}
									</span>
								</div>
							</div>
						</div>

						{/* Promo Code Section */}
						{meta.promo_code && (
							<div className="bg-white dark:bg-white/3 rounded-xl p-6 border border-gray-200 dark:border-white/6 shadow-sm">
								<h2 className="text-sm font-semibold text-gray-900 dark:text-white mb-4">
									{t('itemDetail.PROMO_CODE')}
								</h2>
								<PromoCodeComponent
									promoCode={meta.promo_code}
									variant="featured"
									showDescription={true}
									showTerms={true}
									onCodeCopied={(code) => {
										if (typeof window !== 'undefined' && (window as any).gtag) {
											(window as any).gtag('event', 'promo_code_copied', {
												event_category: 'engagement',
												event_label: code,
												item_name: meta.name,
												page_location: window.location.href
											});
										}
									}}
								/>
							</div>
						)}

						{/* Sponsor Ads Section */}
						{sponsors.length > 0 && (
							<SidebarSponsor sponsors={sponsors} rotationInterval={5000} />
						)}

						{/* Categories - Only show if categories enabled and category exists */}
						{categoriesEnabled && categoryName && (
							<div className="bg-white dark:bg-white/3 rounded-xl p-3 border border-gray-200 dark:border-white/6 shadow-sm">
								<div className="flex justify-between">
									<div className="flex items-center gap-4 mb-6">
										<div className="p-1.5 bg-linear-to-br from-green-100 to-emerald-100 dark:from-green-900/30 dark:to-emerald-900/30 rounded-xl">
											<svg
												className="w-4 h-4 text-green-600 dark:text-green-400"
												fill="none"
												stroke="currentColor"
												viewBox="0 0 24 24"
											>
												<path
													strokeLinecap="round"
													strokeLinejoin="round"
													strokeWidth="2"
													d="M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a2 2 0 01-2.828 0l-7-7A1.994 1.994 0 013 12V7a4 4 0 014-4z"
												/>
											</svg>
										</div>
									<h2 className="text-sm font-semibold text-gray-900 dark:text-white">
											{t('common.CATEGORY')}
										</h2>
									</div>
									<span className="text-xs text-gray-500">
										1 {t('common.ITEM')}
									</span>
								</div>
								<div className="flex flex-wrap gap-2">
									<Link
										href={`/categories/${encodedCategory}`}
										className="inline-flex items-center px-3 py-1 text-xs font-semibold rounded-full bg-white dark:bg-white/5 text-gray-700 dark:text-gray-500 border border-gray-200 dark:border-white/8 transition-all duration-300 hover:bg-gray-50 dark:hover:bg-white/8 capitalize"
									>
										{toTitleCase(categoryName)}
									</Link>
								</div>
							</div>
						)}

						{/* Tags - Only show if tags exist and tags are enabled */}
						{tagsEnabled && tagLinks.length > 0 && (
							<div className="bg-white dark:bg-white/3 rounded-xl p-3 border border-gray-200 dark:border-white/6 shadow-sm">
								<div className="flex justify-between mb-4">
									<div className="flex items-center gap-4">
										<div className="p-1.5 bg-linear-to-br from-cyan-100 to-blue-100 dark:from-cyan-900/30 dark:to-blue-900/30 rounded-xl">
											<svg
												className="w-4 h-4 text-cyan-600 dark:text-cyan-400"
												fill="none"
												stroke="currentColor"
												viewBox="0 0 24 24"
												xmlns="http://www.w3.org/2000/svg"
											>
												<path
													strokeLinecap="round"
													strokeLinejoin="round"
													strokeWidth="2"
													d="M7 20l4-16m2 16l4-16M6 9h14M4 15h14"
												></path>
											</svg>
										</div>
										<h2 className="text-sm font-semibold text-gray-900 dark:text-white">
											{t('listing.TAGS')}
										</h2>
									</div>
									<span className="text-xs text-gray-500">
										{tagLinks.length} {tagLinks.length === 1 ? t('common.ITEM') : t('common.ITEMS')}
									</span>
								</div>
								<div className="flex flex-wrap gap-1">
									{tagLinks.map((tag, index) => (
										<Link
											key={index}
											href={tag.href}
											className="inline-flex items-center px-2 py-1 text-xs font-medium text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200 rounded-md hover:bg-gray-100 dark:hover:bg-white/6 transition-all duration-300"
										>
											#{tag.label}
										</Link>
									))}
								</div>
							</div>
						)}

						{meta.slug && relationSectionsPromise && (
							<Suspense fallback={null}>
								<StreamedItemRelations
									promise={relationSectionsPromise}
									itemName={meta.name}
									itemSlug={meta.slug}
								/>
							</Suspense>
						)}

						<ItemStatsSection itemSlug={meta.slug || meta.name} publishedAt={meta.updated_at} />
					</div>
				</div>

				{/* Similar Products — full-width carousel like /favorites.
				    Streamed behind its own Suspense boundary so the catalogue-wide
				    similarity scan never blocks the page's first paint. */}
				<Suspense fallback={<SimilarProductsSkeleton />}>
					<SimilarProductsSection
						promise={similarItemsPromise}
						fallbackItems={meta.allItems ?? []}
						relationSectionsPromise={relationSectionsPromise}
						max={12}
						itemName={meta.name}
					/>
				</Suspense>
			</Container>

			{/* Floating ToC — fixed to the right viewport edge, hidden on mobile */}
			<div className="hidden lg:block">
				<TableOfContents headings={headings} />
			</div>

			<StickyMobileCTA sourceUrl={meta.source_url} name={meta.name} />
		</div>
	);
}

export function ItemDetail({
	meta,
	renderedContent,
	categoryName,
	similarItemsPromise,
	headings,
	rating,
	siteUrl,
	relationSectionsPromise
}: ItemDetailProps) {
	return (
		<Suspense fallback={<ItemDetailSkeleton />}>
			<ItemDetailContent
				meta={meta}
				renderedContent={renderedContent}
				categoryName={categoryName}
				similarItemsPromise={similarItemsPromise}
				headings={headings}
				rating={rating}
				siteUrl={siteUrl}
				relationSectionsPromise={relationSectionsPromise}
			/>
		</Suspense>
	);
}

/**
 * Presentational "Similar Products" rail. Renders nothing when there are no
 * items, so an empty similarity result simply omits the section (same as the
 * previous `meta.allItems.length > 0` guard).
 */
function SimilarProductsView({ items, max = 12, itemName }: { items: ItemData[]; max?: number; itemName?: string }) {
	const t = useTranslations();
	if (!items || items.length === 0) {
		return null;
	}
	return (
		<div className="mt-16 pt-8 border-t border-gray-200 dark:border-white/10">
			<div className="mb-6">
				<h2 className="text-2xl font-bold text-gray-900 dark:text-white">
					{/* "Alternatives to <item>" (Spec 062): the phrase people search for. */}
					{itemName
						? t('itemDetail.ALTERNATIVES_TO', { name: itemName })
						: t('itemDetail.SIMILAR_PRODUCTS', { defaultValue: 'Similar Products' })}
				</h2>
				<p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
					{t('itemDetail.SIMILAR_PRODUCTS_DESCRIPTION', {
						defaultValue: 'Explore more items related to this one'
					})}
				</p>
			</div>
			<ItemsCarousel items={items} max={max} />
		</div>
	);
}

/**
 * The rail is titled "Alternatives to <item>" (spec 062). When the data lists the item's
 * alternatives (spec 070), the sidebar card carries that title and the rail goes back to
 * "Similar Products".
 */
function similarRailItemName(itemName: string | undefined, sections: RelationSection[]): string | undefined {
	const listsAlternatives = sections.some((section) => section.kind === 'ALTERNATIVES');
	if (listsAlternatives) return undefined;
	return itemName;
}

/**
 * Suspense child that unwraps the streamed similar-items promise with `use()`, or shows the
 * eager `fallbackItems` without one, and the relation sections that pick the rail's title.
 * Suspends only this subtree (the bottom carousel), not the whole page.
 */
function SimilarProductsSection({
	promise,
	fallbackItems,
	relationSectionsPromise,
	max = 12,
	itemName
}: {
	promise?: Promise<ItemData[]>;
	fallbackItems: ItemData[];
	relationSectionsPromise?: Promise<RelationSection[]>;
	max?: number;
	itemName?: string;
}) {
	let items = fallbackItems;
	if (promise) items = use(promise);
	let sections: RelationSection[] = [];
	if (relationSectionsPromise) sections = use(relationSectionsPromise);
	return <SimilarProductsView items={items} max={max} itemName={similarRailItemName(itemName, sections)} />;
}

/** Suspense child that unwraps the streamed relation sections into the sidebar cards. */
function StreamedItemRelations({
	promise,
	itemName,
	itemSlug
}: {
	promise: Promise<RelationSection[]>;
	itemName: string;
	itemSlug: string;
}) {
	const sections = use(promise);
	return <ItemRelations sections={sections} itemName={itemName} itemSlug={itemSlug} />;
}

/** Lightweight skeleton shown while the similar-items rail streams in. */
function SimilarProductsSkeleton() {
	return (
		<div className="mt-16 pt-8 border-t border-gray-200 dark:border-white/10">
			<div className="mb-6 space-y-2">
				<div className="h-7 w-48 rounded-md bg-gray-200 dark:bg-white/10 animate-pulse" />
				<div className="h-4 w-72 rounded bg-gray-100 dark:bg-white/5 animate-pulse" />
			</div>
			<div className="flex gap-4 overflow-hidden">
				{Array.from({ length: 4 }).map((_, i) => (
					<div
						key={i}
						className="h-44 w-64 shrink-0 rounded-xl bg-gray-100 dark:bg-white/5 animate-pulse"
					/>
				))}
			</div>
		</div>
	);
}

function CompactVote({ itemId }: { itemId: string }) {
	const { userVote, isLoading, handleVote } = useItemVote(itemId);
	const isVoted = userVote === 'up';

	const onClick = async (e: React.MouseEvent) => {
		e.preventDefault();
		if (isLoading) return;
		try {
			await handleVote('up');
		} finally {
			// animation handled by CSS transition
		}
	};

	return (
		<button
			onClick={onClick}
			disabled={isLoading}
			title={isVoted ? 'Remove upvote' : 'Upvote'}
			className={cn(
				'w-9 h-9 inline-flex items-center justify-center rounded-lg transition-colors duration-150',
				'bg-white dark:bg-white/3 border border-gray-200 dark:border-white/8 hover:bg-gray-50 dark:hover:bg-white/6',
				isVoted
					? 'bg-theme-primary-600 dark:bg-theme-primary-600 border-theme-primary-600 dark:border-theme-primary-500 text-white hover:bg-theme-primary-700 dark:hover:bg-theme-primary-700'
					: 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200'
			)}
		>
			<ThumbsUp className="w-4 h-4" />
		</button>
	);
}
