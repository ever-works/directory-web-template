'use client';

import type { ComponentType, ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { ExternalLink, GitFork, Layers, Link2, Plug, Repeat, Shuffle, Swords } from 'lucide-react';
import { Link } from '@/i18n/navigation';
import { getItemPath } from '@/lib/utils';
import type { RelationLink, RelationSection, RelationSectionKind } from '@/lib/item-relation-index';

/** Links shown per card; the alternatives card links its full page below them. */
const MAX_LINKS_PER_SECTION = 12;

const SECTION_ICONS: Record<RelationSectionKind, ComponentType<{ className?: string; 'aria-hidden'?: boolean }>> = {
	ALTERNATIVES: Shuffle,
	ALTERNATIVE_TO: Shuffle,
	OPEN_SOURCE_ALTERNATIVE_TO: Shuffle,
	COMPETITORS: Swords,
	INTEGRATES_WITH: Plug,
	BUILT_ON: Layers,
	BUILT_ON_ITEM: Layers,
	FORK_OF: GitFork,
	FORKS_OF_ITEM: GitFork,
	REPLACES: Repeat,
	REPLACED_BY: Repeat,
	RELATED: Link2
};

/** `itemRelations` message key of each section heading; `{name}` is the item's name. */
const SECTION_HEADINGS: Record<RelationSectionKind, string> = {
	ALTERNATIVES: 'ALTERNATIVES_TO',
	ALTERNATIVE_TO: 'ALTERNATIVE_TO',
	OPEN_SOURCE_ALTERNATIVE_TO: 'OPEN_SOURCE_ALTERNATIVE_TO',
	COMPETITORS: 'COMPETITORS',
	INTEGRATES_WITH: 'INTEGRATES_WITH',
	BUILT_ON: 'BUILT_ON',
	BUILT_ON_ITEM: 'BUILT_ON_ITEM',
	FORK_OF: 'FORK_OF',
	FORKS_OF_ITEM: 'FORKS_OF_ITEM',
	REPLACES: 'REPLACES',
	REPLACED_BY: 'REPLACED_BY',
	RELATED: 'RELATED'
};

const CHIP_CLASS =
	'inline-flex items-center gap-1.5 px-3 py-1 text-xs font-semibold rounded-full bg-white dark:bg-white/5 text-gray-700 dark:text-gray-300 border border-gray-200 dark:border-white/8 transition-colors duration-200 hover:bg-gray-50 dark:hover:bg-white/8';

const WEBSITE_ICON_LINK_CLASS =
	'inline-flex items-center p-1 rounded-full text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white transition-colors duration-200';

/** Outside websites are not vouched for: no ranking credit, no referrer. */
const OUTSIDE_LINK_REL = 'nofollow noopener noreferrer';

/** An alternative-type target opens its alternatives page; another item opens its own page. */
function internalHref(link: RelationLink): string | null {
	if (link.alternativesKey) return `/alternatives/${encodeURIComponent(link.alternativesKey)}`;
	if (link.itemSlug) return getItemPath(link.itemSlug);
	return null;
}

function linkKey(link: RelationLink): string {
	return link.itemSlug ?? link.alternativesKey ?? link.name;
}

function RelationChip({ link }: { link: RelationLink }) {
	const t = useTranslations('itemRelations');
	const href = internalHref(link);
	const websiteUrl = link.itemSlug ? undefined : link.url;
	const label: ReactNode = (
		<>
			<span>{link.name}</span>
			{link.openSource && (
				<span className="font-normal text-gray-500 dark:text-gray-400">{t('OPEN_SOURCE')}</span>
			)}
		</>
	);

	if (href) {
		return (
			<span className="inline-flex items-center gap-1">
				<Link href={href} className={CHIP_CLASS}>
					{label}
				</Link>
				{websiteUrl && (
					<a
						href={websiteUrl}
						target="_blank"
						rel={OUTSIDE_LINK_REL}
						className={WEBSITE_ICON_LINK_CLASS}
						aria-label={t('VISIT_WEBSITE_OF', { name: link.name })}
					>
						<ExternalLink className="w-4 h-4" aria-hidden={true} />
					</a>
				)}
			</span>
		);
	}

	if (websiteUrl) {
		return (
			<a href={websiteUrl} target="_blank" rel={OUTSIDE_LINK_REL} className={CHIP_CLASS}>
				{label}
				<ExternalLink className="w-4 h-4 opacity-70" aria-hidden={true} />
			</a>
		);
	}

	return <span className={CHIP_CLASS}>{label}</span>;
}

function RelationCard({ section, itemName, itemSlug }: { section: RelationSection; itemName: string; itemSlug: string }) {
	const t = useTranslations('itemRelations');
	const Icon = SECTION_ICONS[section.kind];
	const headingId = `item-relations-${section.kind.toLowerCase()}`;
	const shownLinks = section.links.slice(0, MAX_LINKS_PER_SECTION);
	const isAlternatives = section.kind === 'ALTERNATIVES';

	return (
		<section
			aria-labelledby={headingId}
			className="bg-white dark:bg-white/3 rounded-xl p-3 border border-gray-200 dark:border-white/6 shadow-sm"
		>
			<div className="flex items-center gap-4 mb-4">
				<div className="p-1.5 rounded-xl bg-gray-100 dark:bg-white/6">
					<Icon className="w-4 h-4 text-gray-600 dark:text-gray-300" aria-hidden={true} />
				</div>
				<h2 id={headingId} className="text-sm font-semibold text-gray-900 dark:text-white">
					{t(SECTION_HEADINGS[section.kind], { name: itemName })}
				</h2>
			</div>
			<ul className="flex flex-wrap gap-2">
				{shownLinks.map((link) => (
					<li key={linkKey(link)}>
						<RelationChip link={link} />
					</li>
				))}
			</ul>
			{isAlternatives && (
				<Link
					href={`/alternatives/${encodeURIComponent(itemSlug)}`}
					className="mt-3 inline-flex text-xs font-medium text-theme-primary hover:underline"
				>
					{t('SEE_ALL_ALTERNATIVES')}
				</Link>
			)}
		</section>
	);
}

/**
 * The item page's relation cards (spec 070), one per section, in the sidebar next to the
 * category and tag cards. Renders nothing for an item without relations.
 */
export function ItemRelations({
	sections,
	itemName,
	itemSlug
}: {
	sections: RelationSection[];
	itemName: string;
	itemSlug: string;
}) {
	if (sections.length === 0) return null;
	return (
		<>
			{sections.map((section) => (
				<RelationCard key={section.kind} section={section} itemName={itemName} itemSlug={itemSlug} />
			))}
		</>
	);
}
