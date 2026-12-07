import { getCachedItems, type ItemData } from '@/lib/content';
import {
	getRelationIndex,
	itemRelationSections,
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
