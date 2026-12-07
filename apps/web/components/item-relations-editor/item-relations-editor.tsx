'use client';

import { useId, useMemo, useState, type KeyboardEvent } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2, Plus, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { SegmentedToggle } from '@/components/ui/segmented-toggle';
import { FORM_FIELD_CLASSES } from '@/components/directory/details-form/validation/form-validators';
import { KNOWN_RELATION_TYPES, RELATION_TEXT_MAX_LENGTH, type KnownRelationType } from '@/lib/item-relations';
import {
	MAX_EDITED_RELATIONS,
	RELATION_URL_MAX_LENGTH,
	checkRelationToAdd,
	createRelationItemLookup,
	isItemRelation,
	type EditedRelation,
	type RelationEditErrorCode,
	type RelationTargetOption
} from '@/lib/item-relations-edit';
import { RelationItemPicker } from './relation-item-picker';
import { RELATION_TYPE_LABEL_KEYS, createRelationNameReader } from './relation-labels';

/** Where the list of the directory's items stands: loaded, still loading, or failed. */
export type RelationTargetOptionsStatus = 'ready' | 'loading' | 'error';

type TargetKind = 'item' | 'outside';

const ADD_ERROR_KEYS = {
	TOO_MANY: 'ERROR_TOO_MANY',
	INVALID_URL: 'ERROR_INVALID_URL',
	SELF: 'ERROR_SELF',
	DUPLICATE: 'ERROR_DUPLICATE',
	UNKNOWN_ITEM: 'ERROR_UNKNOWN_ITEM'
} as const;

type AddErrorKey =
	| (typeof ADD_ERROR_KEYS)[keyof typeof ADD_ERROR_KEYS]
	| 'ERROR_PICK_ITEM'
	| 'ERROR_NAME_REQUIRED';

function addErrorKey(code: RelationEditErrorCode, target: TargetKind): AddErrorKey {
	if (code in ADD_ERROR_KEYS) {
		return ADD_ERROR_KEYS[code as keyof typeof ADD_ERROR_KEYS];
	}
	if (target === 'item') {
		return 'ERROR_PICK_ITEM';
	}
	return 'ERROR_NAME_REQUIRED';
}

const NO_SELF_SLUGS: readonly string[] = [];
const NO_KEPT_ENTRIES: readonly unknown[] = [];

function isOneOfSlugs(slug: string, slugs: readonly string[]): boolean {
	const lower = slug.toLowerCase();
	return slugs.some((other) => other.toLowerCase() === lower);
}

/** The host an outside website shows next to its name, or nothing for a value that is not a URL. */
function websiteHost(url: string | undefined): string | undefined {
	if (!url) return undefined;
	try {
		return new URL(url).host;
	} catch {
		return undefined;
	}
}

interface DraftRelation {
	type: KnownRelationType;
	target: TargetKind;
	itemSlug: string;
	name: string;
	url: string;
}

function toCandidate(draft: DraftRelation): Record<string, string> {
	if (draft.target === 'item') {
		return { type: draft.type, item: draft.itemSlug };
	}
	const candidate: Record<string, string> = { type: draft.type, name: draft.name };
	const url = draft.url.trim();
	if (url) {
		candidate.url = url;
	}
	return candidate;
}

export interface ItemRelationsEditorProps {
	/** The relations the editor shows and changes, in the order they are stored. */
	value: EditedRelation[];
	onChange: (relations: EditedRelation[]) => void;
	/** The directory's published items a relation can point at. */
	options: RelationTargetOption[];
	optionsStatus: RelationTargetOptionsStatus;
	/** Slugs of the item being written, so it cannot be related to itself. */
	selfSlugs?: readonly string[];
	/** Stored entries this editor cannot show; the server keeps them as written, and no new relation repeats one. */
	kept?: readonly unknown[];
	/** The stored value is not a list, so nothing can be changed here. */
	unreadable?: boolean;
	className?: string;
}

/**
 * Lets a submitter or an admin list an item's relations (spec 072): a type, then another item of
 * the directory or an outside product by name and website. Each addition is checked with the rules
 * the API routes apply, so what is listed here is what the item page shows.
 */
export function ItemRelationsEditor({
	value,
	onChange,
	options,
	optionsStatus,
	selfSlugs = NO_SELF_SLUGS,
	kept = NO_KEPT_ENTRIES,
	unreadable = false,
	className
}: ItemRelationsEditorProps) {
	const t = useTranslations('itemRelationsEditor');
	const tTypes = useTranslations('itemRelations');
	const baseId = useId();
	const [draft, setDraft] = useState<DraftRelation>({
		type: 'alternative_to',
		target: 'item',
		itemSlug: '',
		name: '',
		url: ''
	});
	const [error, setError] = useState<AddErrorKey | null>(null);

	const pickable = useMemo(
		() => options.filter((option) => !isOneOfSlugs(option.slug, selfSlugs)),
		[options, selfSlugs]
	);
	const lookup = useMemo(() => createRelationItemLookup(options.map((option) => option.slug)), [options]);
	const relationName = useMemo(() => createRelationNameReader(options), [options]);

	const optionsFailed = optionsStatus === 'error';
	const noOtherItem = optionsStatus === 'ready' && pickable.length === 0;
	const itemTargetUnavailable = optionsFailed || noOtherItem;
	let target = draft.target;
	if (itemTargetUnavailable) {
		target = 'outside';
	}
	const listFull = value.length >= MAX_EDITED_RELATIONS;
	const keptCount = kept.length;

	const ids = {
		type: `${baseId}-type`,
		item: `${baseId}-item`,
		name: `${baseId}-name`,
		url: `${baseId}-url`,
		error: `${baseId}-error`,
		targetLabel: `${baseId}-target-label`,
		targetNote: `${baseId}-target-note`
	};

	if (unreadable) {
		return (
			<p className={cn('text-sm text-gray-600 dark:text-gray-400', className)} role="note">
				{t('UNREADABLE')}
			</p>
		);
	}

	const updateDraft = (change: Partial<DraftRelation>) => {
		setDraft((previous) => ({ ...previous, ...change }));
		setError(null);
	};

	// Typing an outside product keeps that choice, so a list of items that comes back later does not hide it
	const updateOutsideDraft = (change: Pick<Partial<DraftRelation>, 'name' | 'url'>) => {
		updateDraft({ ...change, target: 'outside' });
	};

	const removeAt = (index: number) => {
		onChange(value.filter((_, position) => position !== index));
		setError(null);
	};

	const addDraft = () => {
		const candidate = toCandidate({ ...draft, target });
		const result = checkRelationToAdd(candidate, value, { items: lookup, selfSlugs }, kept);
		if (!result.ok) {
			setError(addErrorKey(result.code, target));
			return;
		}
		onChange([...value, result.relation]);
		setDraft((previous) => ({ ...previous, itemSlug: '', name: '', url: '' }));
		setError(null);
	};

	// Enter adds the relation and never submits the form around the editor
	const addOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key !== 'Enter') return;
		// The Enter that confirms an input method candidate (Japanese, Chinese, Korean) is not an add
		if (event.nativeEvent.isComposing) return;
		event.preventDefault();
		addDraft();
	};

	let targetNote: string | null = null;
	if (optionsFailed) {
		targetNote = t('ITEMS_ERROR');
	}
	if (noOtherItem) {
		targetNote = t('NO_ITEMS');
	}

	let errorText: string | null = null;
	let errorDescribedBy: string | undefined;
	if (error) {
		errorText = t(error, { max: MAX_EDITED_RELATIONS });
		errorDescribedBy = ids.error;
	}

	// A website error points at the website field; every other error at the name or the picker
	const urlInvalid = error === 'ERROR_INVALID_URL';
	const nameInvalid = error !== null && !urlInvalid;
	let nameDescribedBy: string | undefined;
	let urlDescribedBy: string | undefined;
	if (urlInvalid) {
		urlDescribedBy = errorDescribedBy;
	} else {
		nameDescribedBy = errorDescribedBy;
	}

	const showItemPicker = target === 'item';
	const optionsLoading = optionsStatus === 'loading';

	return (
		<div className={cn('space-y-4', className)}>
			{value.length > 0 && (
				<ul className="space-y-2">
					{value.map((relation, index) => {
						const name = relationName(relation);
						let host: string | undefined;
						if (!isItemRelation(relation)) {
							host = websiteHost(relation.url);
						}
						return (
							<li
								key={`${relation.type}-${index}`}
								className="flex items-center gap-3 rounded-lg border border-gray-200 bg-white px-3 py-2 dark:border-white/10 dark:bg-white/5"
							>
								<div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
									<span className="text-xs text-gray-500 dark:text-gray-400">
										{tTypes(RELATION_TYPE_LABEL_KEYS[relation.type])}
									</span>
									<span className="truncate text-sm font-medium text-gray-900 dark:text-white">{name}</span>
									{host && (
										<span className="truncate text-xs text-gray-500 dark:text-gray-400">{host}</span>
									)}
								</div>
								<button
									type="button"
									onClick={() => removeAt(index)}
									aria-label={t('REMOVE', { name })}
									className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-gray-400 transition-colors duration-150 hover:bg-red-50 hover:text-red-500 dark:text-gray-500 dark:hover:bg-red-900/20 dark:hover:text-red-400"
								>
									<X className="h-3.5 w-3.5" aria-hidden="true" />
								</button>
							</li>
						);
					})}
				</ul>
			)}

			{keptCount > 0 && (
				<p className="text-xs text-gray-500 dark:text-gray-400" role="note">
					{t('KEPT', { count: keptCount })}
				</p>
			)}

			<div className="space-y-3 rounded-lg border border-dashed border-gray-300 p-3 dark:border-white/10">
				<div className="grid gap-3 sm:grid-cols-2">
					<div>
						<label htmlFor={ids.type} className={FORM_FIELD_CLASSES.label}>
							{t('TYPE')}
						</label>
						<select
							id={ids.type}
							value={draft.type}
							onChange={(event) => updateDraft({ type: event.target.value as KnownRelationType })}
							className={FORM_FIELD_CLASSES.select.base}
						>
							{KNOWN_RELATION_TYPES.map((type) => (
								<option key={type} value={type}>
									{tTypes(RELATION_TYPE_LABEL_KEYS[type])}
								</option>
							))}
						</select>
					</div>
					<div>
						<span id={ids.targetLabel} className={FORM_FIELD_CLASSES.label}>
							{t('TARGET')}
						</span>
						<SegmentedToggle
							labelledBy={ids.targetLabel}
							value={target === 'outside'}
							onChange={(outside) => {
								let next: TargetKind = 'item';
								if (outside) {
									next = 'outside';
								}
								updateDraft({ target: next });
							}}
							disabled={itemTargetUnavailable}
							leftLabel={t('TARGET_ITEM')}
							rightLabel={t('TARGET_OUTSIDE')}
							className="grid w-full grid-cols-2"
						/>
					</div>
				</div>

				{targetNote && (
					<p id={ids.targetNote} className="text-xs text-gray-500 dark:text-gray-400">
						{targetNote}
					</p>
				)}

				{showItemPicker && optionsLoading && (
					<p className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400" role="status">
						<Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
						{t('LOADING_ITEMS')}
					</p>
				)}

				{showItemPicker && !optionsLoading && (
					<div>
						<label htmlFor={ids.item} className={FORM_FIELD_CLASSES.label}>
							{t('SEARCH_ITEMS')}
						</label>
						<RelationItemPicker
							inputId={ids.item}
							options={pickable}
							value={draft.itemSlug}
							onChange={(itemSlug) => updateDraft({ itemSlug })}
							onCommit={addDraft}
							invalid={error !== null}
							describedBy={errorDescribedBy}
						/>
					</div>
				)}

				{!showItemPicker && (
					<div className="grid gap-3 sm:grid-cols-2">
						<div>
							<label htmlFor={ids.name} className={FORM_FIELD_CLASSES.label}>
								{t('NAME')}
							</label>
							<input
								id={ids.name}
								type="text"
								value={draft.name}
								maxLength={RELATION_TEXT_MAX_LENGTH}
								onChange={(event) => updateOutsideDraft({ name: event.target.value })}
								onKeyDown={addOnEnter}
								aria-invalid={nameInvalid || undefined}
								aria-describedby={nameDescribedBy}
								className={FORM_FIELD_CLASSES.input.base}
							/>
						</div>
						<div>
							<label htmlFor={ids.url} className={FORM_FIELD_CLASSES.label}>
								{t('URL')}
							</label>
							<input
								id={ids.url}
								type="url"
								inputMode="url"
								value={draft.url}
								maxLength={RELATION_URL_MAX_LENGTH}
								placeholder="https://"
								onChange={(event) => updateOutsideDraft({ url: event.target.value })}
								onKeyDown={addOnEnter}
								aria-invalid={urlInvalid || undefined}
								aria-describedby={urlDescribedBy}
								className={FORM_FIELD_CLASSES.input.base}
							/>
						</div>
					</div>
				)}

				<div className="flex flex-wrap items-center justify-between gap-2">
					<p id={ids.error} className="text-xs text-red-600 dark:text-red-400" role="alert">
						{errorText}
					</p>
					<button
						type="button"
						onClick={addDraft}
						disabled={listFull}
						className="inline-flex items-center gap-1.5 rounded-lg border border-dashed border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-600 transition-all duration-150 hover:border-gray-400 hover:text-gray-800 disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/10 dark:text-gray-300 dark:hover:border-white/20 dark:hover:text-white"
					>
						<Plus className="h-3.5 w-3.5" aria-hidden="true" />
						{t('ADD')}
					</button>
				</div>
				{listFull && (
					<p className="text-xs text-gray-500 dark:text-gray-400">
						{t('ERROR_TOO_MANY', { max: MAX_EDITED_RELATIONS })}
					</p>
				)}
			</div>
		</div>
	);
}
