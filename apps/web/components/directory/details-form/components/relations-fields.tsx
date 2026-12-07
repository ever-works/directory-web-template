'use client';

import { useMemo } from 'react';
import { useTranslations } from 'next-intl';
import {
	splitStoredRelations,
	submissionSelfSlugs,
	type EditedRelation,
	type RelationTargetOption
} from '@/lib/item-relations-edit';
import { ItemRelationsEditor } from '@/components/item-relations-editor/item-relations-editor';

interface RelationsFieldsProps {
	/** `formData.relations`; a restored draft can hold anything, so only what the editor can show is used. */
	relations: unknown;
	/** The name typed in this step, so the product cannot be related to itself. */
	itemName: string;
	options: RelationTargetOption[];
	onChange: (relations: EditedRelation[]) => void;
}

/** The submit wizard's relations section (spec 072), under the location fields of step 1. */
export function RelationsFields({ relations, itemName, options, onChange }: RelationsFieldsProps) {
	const t = useTranslations('itemRelationsEditor');
	const value = useMemo(() => splitStoredRelations(relations).edited, [relations]);
	const selfSlugs = useMemo(() => submissionSelfSlugs(itemName, options), [itemName, options]);

	return (
		<div className="space-y-4">
			<div>
				<h3 className="text-lg font-bold text-gray-900 dark:text-white">{t('TITLE')}</h3>
				<p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t('HELP')}</p>
			</div>
			<ItemRelationsEditor
				value={value}
				onChange={onChange}
				options={options}
				optionsStatus="ready"
				selfSlugs={selfSlugs}
			/>
		</div>
	);
}
