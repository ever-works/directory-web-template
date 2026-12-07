import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { ExternalLink } from 'lucide-react';
import { Link } from '@/i18n/navigation';
import { Container } from '@/components/ui/container';
import { AlternativesGrid } from '@/components/alternatives/alternatives-grid';
import { AlternativesBreadcrumb } from '@/components/alternatives/alternatives-breadcrumb';
import { getAlternativesPage, isAlternativesKey } from '@/lib/item-relations-server';
import { generateListingMetadata } from '@/lib/seo/listing-metadata';
import { getLocalizedUrl } from '@/lib/seo/hreflang';
import { generateBreadcrumbSchema, generateCollectionSchema, jsonLdScript } from '@/lib/seo/schema';
import { getItemPath } from '@/lib/utils';
import type { ItemData } from '@/lib/content';
import type { Locale } from '@/lib/constants';

// Rendered on demand and revalidated at most every 10 minutes, like the item pages (the item list it
// reads has its own, shorter cache): the content is cloned at runtime, so nothing is prerendered.
export const revalidate = 600;
export const dynamicParams = true;

export async function generateStaticParams() {
	return [];
}

/** Names of the first alternatives quoted in the meta description. */
const META_DESCRIPTION_NAMES = 5;

const TARGET_LINK_CLASS =
	'inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 transition-colors duration-200 hover:bg-gray-50 dark:hover:bg-white/5';

type PageParams = Promise<{ locale: string; slug: string }>;

async function loadPage(slug: string, locale: string) {
	if (!isAlternativesKey(slug)) return null;
	return getAlternativesPage(slug, locale);
}

export async function generateMetadata({ params }: { params: PageParams }): Promise<Metadata> {
	const { locale, slug } = await params;
	const page = await loadPage(slug, locale);
	if (!page) return { robots: { index: false, follow: true } };
	const t = await getTranslations({ locale, namespace: 'itemRelations' });
	const name = page.target.name;
	const names = page.items
		.slice(0, META_DESCRIPTION_NAMES)
		.map((item) => item.name)
		.join(', ');
	return generateListingMetadata({
		title: t('ALTERNATIVES_TO', { name }),
		description: t('PAGE_META_DESCRIPTION', { name, names }),
		path: `/alternatives/${slug}`,
		locale,
		itemCount: page.items.length
	});
}

interface AlternativesGroup {
	id: string;
	/** Set, with its element id, only when the page shows two groups. */
	heading?: { text: string; id: string };
	items: ItemData[];
}

export default async function AlternativesPage({ params }: { params: PageParams }) {
	const { locale, slug } = await params;
	setRequestLocale(locale);

	const page = await loadPage(slug, locale);
	if (!page || page.items.length === 0) notFound();

	const t = await getTranslations('itemRelations');
	const tCommon = await getTranslations('common');
	const name = page.target.name;

	// Open-source alternatives get their own heading when the page lists both kinds.
	const openSourceSlugs = new Set(page.alternatives.filter((entry) => entry.openSource).map((entry) => entry.slug));
	const openSourceItems = page.items.filter((item) => openSourceSlugs.has(item.slug));
	const otherItems = page.items.filter((item) => !openSourceSlugs.has(item.slug));
	const listsBothKinds = openSourceItems.length > 0 && otherItems.length > 0;
	let groups: AlternativesGroup[] = [{ id: 'all', items: page.items }];
	if (listsBothKinds) {
		groups = [
			{
				id: 'open-source',
				heading: { text: t('OPEN_SOURCE_ALTERNATIVES_TO', { name }), id: 'alternatives-open-source' },
				items: openSourceItems
			},
			{
				id: 'other',
				heading: { text: t('OTHER_ALTERNATIVES'), id: 'alternatives-other' },
				items: otherItems
			}
		];
	}

	let outsideWebsite: string | undefined;
	if (!page.targetItem) outsideWebsite = page.target.url;

	const pageUrl = getLocalizedUrl(`/alternatives/${slug}`, locale as Locale);
	const collectionSchema = generateCollectionSchema({
		name: t('ALTERNATIVES_TO', { name }),
		description: t('PAGE_INTRO', { name }),
		url: pageUrl,
		itemCount: page.items.length,
		items: page.items.map((item) => ({
			name: item.name,
			url: getLocalizedUrl(getItemPath(item.slug), locale as Locale)
		}))
	});
	const breadcrumbSchema = generateBreadcrumbSchema([
		{ name: tCommon('HOME'), url: getLocalizedUrl('/', locale as Locale) },
		{ name: t('INDEX_TITLE'), url: getLocalizedUrl('/alternatives', locale as Locale) },
		{ name, url: pageUrl }
	]);

	return (
		<>
			<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(collectionSchema) }} />
			<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(breadcrumbSchema) }} />
			<Container maxWidth="7xl" padding="default" useGlobalWidth>
				<div className="py-8">
					<AlternativesBreadcrumb
						homeLabel={tCommon('HOME')}
						indexLabel={t('INDEX_TITLE')}
						currentLabel={name}
					/>
					<header className="mb-8">
						<h1 className="text-2xl sm:text-3xl font-bold text-gray-900 dark:text-white tracking-tight leading-tight mb-3">
							{t('ALTERNATIVES_TO', { name })}
						</h1>
						<p className="text-sm text-gray-600 dark:text-gray-400 max-w-2xl">{t('PAGE_INTRO', { name })}</p>
						<p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
							{t('ALTERNATIVES_COUNT', { count: page.items.length })}
						</p>
						<div className="mt-4 flex flex-wrap items-center gap-3">
							{page.targetItem && (
								<Link href={getItemPath(page.targetItem.slug)} className={TARGET_LINK_CLASS}>
									{t('VIEW_ITEM', { name })}
								</Link>
							)}
							{outsideWebsite && (
								<a
									href={outsideWebsite}
									target="_blank"
									rel="nofollow noopener noreferrer"
									className={TARGET_LINK_CLASS}
								>
									{t('VISIT_WEBSITE_OF', { name })}
									<ExternalLink className="w-4 h-4" aria-hidden={true} />
								</a>
							)}
						</div>
					</header>
					{groups.map((group) => (
						<section key={group.id} aria-labelledby={group.heading?.id} className="mb-10">
							{group.heading && (
								<h2 id={group.heading.id} className="text-lg font-semibold text-gray-900 dark:text-white mb-4">
									{group.heading.text}
								</h2>
							)}
							<AlternativesGrid items={group.items} />
						</section>
					))}
				</div>
			</Container>
		</>
	);
}
