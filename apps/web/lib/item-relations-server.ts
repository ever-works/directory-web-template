import { getCachedItems, type ItemData } from '@/lib/content';
import { isItemSlug, MAX_SERVABLE_ITEM_SLUG_LENGTH } from '@/lib/item-slug';
import {
	getRelationIndex,
	itemRelationSections,
	type AlternativesPageData,
	type AlternativesTargetSummary,
	type RelationIndex,
	type RelationSection
} from '@/lib/item-relation-index';

/**
 * Server reads of the item relations (spec 070), from the public item list the listing pages
 * already read (`getCachedItems()`), so a relation never exposes a draft or deleted item.
 */

async function loadRelationIndex(locale: string): Promise<{ index: RelationIndex; items: ItemData[] }> {
	const { items } = await getCachedItems({ lang: locale });
	return { index: getRelationIndex(items), items };
}

/**
 * The relation cards of an item page. A failed read leaves the cards out: the rest of the page
 * still renders, as it did before relations existed.
 */
export async function getItemRelationSections(slug: string, locale: string): Promise<RelationSection[]> {
	try {
		const { index } = await loadRelationIndex(locale);
		return itemRelationSections(index, slug);
	} catch (error) {
		console.error(`[item-relations] relations of ${slug} could not be read:`, error);
		return [];
	}
}

/**
 * Whether `key` can name an alternatives page: an item slug, or the slug of an outside product's
 * name (`a-z`, `0-9` and `-`, which an item slug may also use). Anything else answers 404 without
 * reading the content.
 */
export function isAlternativesKey(key: string): boolean {
	if (key.length > MAX_SERVABLE_ITEM_SLUG_LENGTH) return false;
	return isItemSlug(key);
}

export interface AlternativesPage extends AlternativesPageData {
	/** The listed items, in the page's order. */
	items: ItemData[];
	/** The target item, when the target is an item of this directory. */
	targetItem: ItemData | null;
}

/** The `/alternatives/<key>` page, or null when nothing is listed as an alternative to it. */
export async function getAlternativesPage(key: string, locale: string): Promise<AlternativesPage | null> {
	const { index, items } = await loadRelationIndex(locale);
	const page = index.alternatives(key);
	if (!page) return null;
	const bySlug = new Map(items.map((item) => [item.slug, item]));
	const listed: ItemData[] = [];
	for (const alternative of page.alternatives) {
		const item = bySlug.get(alternative.slug);
		if (item) listed.push(item);
	}
	let targetItem: ItemData | null = null;
	if (page.target.itemSlug) targetItem = bySlug.get(page.target.itemSlug) ?? null;
	return { ...page, items: listed, targetItem };
}

/** Every target with at least one alternative, for `/alternatives` and the sitemap. */
export async function getAlternativeTargets(locale: string): Promise<AlternativesTargetSummary[]> {
	const { index } = await loadRelationIndex(locale);
	return index.alternativeTargets();
}
