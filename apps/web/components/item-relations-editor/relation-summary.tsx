'use client';

import { useMemo } from 'react';
import { useTranslations } from 'next-intl';
import type { EditedRelation, RelationTargetOption } from '@/lib/item-relations-edit';
import { RELATION_TYPE_LABEL_KEYS, createRelationNameReader } from './relation-labels';

interface RelationSummaryProps {
	relations: EditedRelation[];
	options: readonly RelationTargetOption[];
}

/** Read-only list of the relations about to be saved, for the review steps (spec 071). */
export function RelationSummary({ relations, options }: RelationSummaryProps) {
	const t = useTranslations('itemRelations');
	const readName = useMemo(() => createRelationNameReader(options), [options]);

	return (
		<ul className="space-y-1">
			{relations.map((relation, index) => (
				<li key={`${relation.type}-${index}`} className="text-sm">
					<span className="text-gray-500 dark:text-gray-400">{t(RELATION_TYPE_LABEL_KEYS[relation.type])}</span>{' '}
					<span className="font-medium text-gray-900 dark:text-white">{readName(relation)}</span>
				</li>
			))}
		</ul>
	);
}
