import type { KnownRelationType } from '@/lib/item-relations';
import {
	createRelationItemLookup,
	isItemRelation,
	type EditedRelation,
	type RelationTargetOption
} from '@/lib/item-relations-edit';

/** `itemRelations` message key of each type's label, the headings the item page shows. */
export const RELATION_TYPE_LABEL_KEYS = {
	alternative_to: 'ALTERNATIVE_TO',
	open_source_alternative_to: 'OPEN_SOURCE_ALTERNATIVE_TO',
	competitor_of: 'COMPETITOR_OF',
	integrates_with: 'INTEGRATES_WITH',
	built_on: 'BUILT_ON',
	fork_of: 'FORK_OF',
	replaces: 'REPLACES'
} as const satisfies Record<KnownRelationType, string>;

/** Whether a picker option answers what was typed (lowercased): by its name or by its slug. */
export function optionMatches(option: RelationTargetOption, needle: string): boolean {
	if (option.name.toLowerCase().includes(needle)) return true;
	return option.slug.toLowerCase().includes(needle);
}

/** Names more than one item has, lowercased: the picker shows those items' slugs to tell them apart. */
export function sharedOptionNames(options: readonly RelationTargetOption[]): Set<string> {
	const seen = new Set<string>();
	const shared = new Set<string>();
	for (const option of options) {
		const name = option.name.toLowerCase();
		if (seen.has(name)) {
			shared.add(name);
		}
		seen.add(name);
	}
	return shared;
}

/** Gives the name a relation shows: the item's name when it is listed, else its slug or the name written. */
export function createRelationNameReader(options: readonly RelationTargetOption[]): (relation: EditedRelation) => string {
	// The item a slug names is found as the server finds it: the exact slug first, then any case
	const lookup = createRelationItemLookup(options.map((option) => option.slug));
	const namesBySlug = new Map(options.map((option) => [option.slug, option.name]));
	return (relation) => {
		if (!isItemRelation(relation)) {
			return relation.name;
		}
		const slug = lookup.find(relation.item);
		if (!slug) {
			return relation.item;
		}
		return namesBySlug.get(slug) ?? relation.item;
	};
}
