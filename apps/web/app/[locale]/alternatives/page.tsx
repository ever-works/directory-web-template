import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { Link } from '@/i18n/navigation';
import { Container } from '@/components/ui/container';
import { AlternativesBreadcrumb } from '@/components/alternatives/alternatives-breadcrumb';
import { getAlternativeTargets } from '@/lib/item-relations-server';
import { generateListingMetadata } from '@/lib/seo/listing-metadata';
import { getLocalizedUrl } from '@/lib/seo/hreflang';
import { generateBreadcrumbSchema, generateCollectionSchema, jsonLdScript } from '@/lib/seo/schema';
import type { Locale } from '@/lib/constants';

// Rendered per request, never prerendered: the content is cloned at run time, so a copy rendered at
// build time can predate the data's relations. Such a copy is a 404 kept on disk, and the page cache
// (memory only, spec 061) serves it again each time its entry is evicted, long after the data gained
// relations. A route without a dynamic segment of its own cannot opt out of the locale layout's
// `generateStaticParams()`, so it is dynamic instead. The item list it reads has its own cache.
export const dynamic = 'force-dynamic';

type PageParams = Promise<{ locale: string }>;

const TARGET_CARD_CLASS =
	'flex h-full items-center justify-between gap-3 px-4 py-3 rounded-xl bg-white dark:bg-white/3 border border-gray-200 dark:border-white/6 shadow-sm transition-colors duration-200 hover:bg-gray-50 dark:hover:bg-white/5';

export async function generateMetadata({ params }: { params: PageParams }): Promise<Metadata> {
	const { locale } = await params;
	const targets = await getAlternativeTargets(locale);
	if (targets.length === 0) return { robots: { index: false, follow: true } };
	const t = await getTranslations({ locale, namespace: 'itemRelations' });
	return generateListingMetadata({
		title: t('INDEX_TITLE'),
		description: t('INDEX_DESCRIPTION'),
		path: '/alternatives',
		locale,
		itemCount: targets.length
	});
}

/**
 * `/alternatives`: every product the directory lists alternatives for (spec 070), most
 * alternatives first. A directory whose items declare no alternatives answers 404.
 */
export default async function AlternativesIndexPage({ params }: { params: PageParams }) {
	const { locale } = await params;
	setRequestLocale(locale);

	const targets = await getAlternativeTargets(locale);
	if (targets.length === 0) notFound();

	const t = await getTranslations('itemRelations');
	const tCommon = await getTranslations('common');
	const pageUrl = getLocalizedUrl('/alternatives', locale as Locale);
	const collectionSchema = generateCollectionSchema({
		name: t('INDEX_TITLE'),
		description: t('INDEX_DESCRIPTION'),
		url: pageUrl,
		itemCount: targets.length,
		items: targets.map((target) => ({
			name: t('ALTERNATIVES_TO', { name: target.name }),
			url: getLocalizedUrl(`/alternatives/${target.key}`, locale as Locale)
		}))
	});
	const breadcrumbSchema = generateBreadcrumbSchema([
		{ name: tCommon('HOME'), url: getLocalizedUrl('/', locale as Locale) },
		{ name: t('INDEX_TITLE'), url: pageUrl }
	]);

	return (
		<>
			<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(collectionSchema) }} />
			<script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(breadcrumbSchema) }} />
			<Container maxWidth="7xl" padding="default" useGlobalWidth>
				<div className="py-8">
					<AlternativesBreadcrumb homeLabel={tCommon('HOME')} indexLabel={t('INDEX_TITLE')} />
					<header className="mb-8">
						<h1 className="text-2xl sm:text-3xl font-bold text-gray-900 dark:text-white tracking-tight leading-tight mb-3">
							{t('INDEX_TITLE')}
						</h1>
						<p className="text-sm text-gray-600 dark:text-gray-400 max-w-2xl">{t('INDEX_DESCRIPTION')}</p>
					</header>
					<ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
						{targets.map((target) => (
							<li key={target.key}>
								<Link href={`/alternatives/${target.key}`} className={TARGET_CARD_CLASS}>
									<span className="text-sm font-semibold text-gray-900 dark:text-white">
										{t('ALTERNATIVES_TO', { name: target.name })}
									</span>
									<span className="shrink-0 text-xs text-gray-500 dark:text-gray-400">
										{t('ALTERNATIVES_COUNT', { count: target.count })}
									</span>
								</Link>
							</li>
						))}
					</ul>
				</div>
			</Container>
		</>
	);
}
