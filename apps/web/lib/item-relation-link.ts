import type { RelationLink } from './item-relation-index';

/**
 * One identity per link of a relation card: an item of the directory, an alternatives page, or an
 * outside product by name. The prefixes keep an item slug, a page key and a bare name apart, so
 * the card can use it as the React key and the index as its de-duplication key. Kept in its own
 * module so the client card does not bundle the index.
 */
export function relationLinkKey(link: RelationLink): string {
	if (link.itemSlug) return `item:${link.itemSlug}`;
	if (link.alternativesKey) return `key:${link.alternativesKey}`;
	return `name:${link.name.toLowerCase()}`;
}
