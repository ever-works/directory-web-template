import type { KnownRelationType } from '@/lib/item-relations';
import { isItemRelation, type EditedRelation, type RelationTargetOption } from '@/lib/item-relations-edit';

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

/** Gives the name a relation shows: the item's name when it is listed, else its slug or the name written. */
export function createRelationNameReader(options: readonly RelationTargetOption[]): (relation: EditedRelation) => string {
	const namesBySlug = new Map(options.map((option) => [option.slug.toLowerCase(), option.name]));
	return (relation) => {
		if (isItemRelation(relation)) {
			return namesBySlug.get(relation.item.toLowerCase()) ?? relation.item;
		}
		return relation.name;
	};
}
