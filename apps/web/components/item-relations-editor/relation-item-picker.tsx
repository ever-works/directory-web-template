'use client';

import { useEffect, useId, useMemo, useState, type KeyboardEvent } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronDown, Search } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { RelationTargetOption } from '@/lib/item-relations-edit';
import { FORM_FIELD_CLASSES } from '@/components/directory/details-form/validation/form-validators';
import { optionMatches, sharedOptionNames } from './relation-labels';

/** Matches listed at once; a longer directory is narrowed by typing. */
const MAX_VISIBLE_OPTIONS = 50;

interface RelationItemPickerProps {
	inputId: string;
	options: RelationTargetOption[];
	/** Slug of the picked item, or '' when none is picked. */
	value: string;
	onChange: (slug: string) => void;
	/** Enter with the list closed: adds the picked item, like the other fields of the add row. */
	onCommit?: () => void;
	invalid?: boolean;
	describedBy?: string;
}

function matchingOptions(options: RelationTargetOption[], query: string): RelationTargetOption[] {
	const needle = query.trim().toLowerCase();
	if (!needle) return options.slice(0, MAX_VISIBLE_OPTIONS);
	const matches = options.filter((option) => optionMatches(option, needle));
	return matches.slice(0, MAX_VISIBLE_OPTIONS);
}

/** Search-as-you-type list of the directory's published items (spec 072). */
export function RelationItemPicker({
	inputId,
	options,
	value,
	onChange,
	onCommit,
	invalid,
	describedBy
}: RelationItemPickerProps) {
	const t = useTranslations('itemRelationsEditor');
	const listId = useId();
	const [query, setQuery] = useState('');
	const [open, setOpen] = useState(false);
	const [activeIndex, setActiveIndex] = useState(0);

	const picked = options.find((option) => option.slug === value);
	const visible = useMemo(() => matchingOptions(options, query), [options, query]);
	const sharedNames = useMemo(() => sharedOptionNames(options), [options]);
	const activeOption = visible[activeIndex];

	let inputText = query;
	if (!open && picked) {
		inputText = picked.name;
	}

	let activeDescendant: string | undefined;
	if (open && activeOption) {
		activeDescendant = `${listId}-${activeOption.slug}`;
	}

	// The list shows about six rows: the arrows keep the highlighted one in view
	useEffect(() => {
		if (!activeDescendant) return;
		const option = document.getElementById(activeDescendant);
		option?.scrollIntoView({ block: 'nearest' });
	}, [activeDescendant]);

	const openList = () => {
		setOpen(true);
		setActiveIndex(0);
	};

	const closeList = () => {
		setOpen(false);
		setQuery('');
	};

	const pick = (option: RelationTargetOption) => {
		onChange(option.slug);
		closeList();
	};

	const moveActive = (step: number) => {
		if (!open) {
			openList();
			return;
		}
		const last = visible.length - 1;
		const next = Math.min(Math.max(activeIndex + step, 0), last);
		setActiveIndex(next);
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		// Keys that confirm an input method candidate (Japanese, Chinese, Korean) belong to it
		if (event.nativeEvent.isComposing) return;
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			moveActive(1);
			return;
		}
		if (event.key === 'ArrowUp') {
			event.preventDefault();
			moveActive(-1);
			return;
		}
		if (event.key === 'Escape' && open) {
			event.preventDefault();
			closeList();
			return;
		}
		// Enter picks the highlighted item, then adds it, and never submits the form around the editor
		if (event.key === 'Enter') {
			event.preventDefault();
			if (open && activeOption) {
				pick(activeOption);
				return;
			}
			if (!open) {
				onCommit?.();
			}
		}
	};

	return (
		<div className="relative">
			<span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 dark:text-gray-500">
				<Search className="h-4 w-4" aria-hidden="true" />
			</span>
			<input
				id={inputId}
				type="text"
				role="combobox"
				autoComplete="off"
				aria-autocomplete="list"
				aria-expanded={open}
				aria-controls={listId}
				aria-activedescendant={activeDescendant}
				aria-invalid={invalid || undefined}
				aria-describedby={describedBy}
				value={inputText}
				placeholder={t('PICK_ITEM')}
				onFocus={openList}
				onClick={openList}
				onBlur={closeList}
				onKeyDown={handleKeyDown}
				onChange={(event) => {
					setQuery(event.target.value);
					setActiveIndex(0);
					setOpen(true);
					if (value) {
						onChange('');
					}
				}}
				className={cn(FORM_FIELD_CLASSES.input.base, 'pl-9 pr-9')}
			/>
			<ChevronDown
				className={cn(
					'pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400 transition-transform duration-200 dark:text-gray-500',
					open && 'rotate-180'
				)}
				aria-hidden="true"
			/>
			{open && (
				<ul
					id={listId}
					role="listbox"
					aria-label={t('SEARCH_ITEMS')}
					className="absolute z-50 mt-1.5 max-h-60 w-full overflow-y-auto overscroll-contain rounded-lg border border-gray-200 bg-white p-1 shadow-lg dark:border-white/10 dark:bg-neutral-900"
				>
					{visible.length === 0 && (
						<li className="px-3 py-2 text-sm text-gray-500 dark:text-gray-400" role="presentation">
							{t('NO_ITEMS_FOUND')}
						</li>
					)}
					{visible.map((option, index) => (
						<li
							key={option.slug}
							id={`${listId}-${option.slug}`}
							role="option"
							aria-selected={option.slug === value}
							onMouseDown={(event) => event.preventDefault()}
							onMouseEnter={() => setActiveIndex(index)}
							onClick={() => pick(option)}
							className={cn(
								'cursor-pointer truncate rounded-md px-3 py-2 text-sm text-gray-700 dark:text-gray-200',
								index === activeIndex && 'bg-gray-100 dark:bg-white/8',
								option.slug === value && 'font-semibold text-theme-primary-600 dark:text-theme-primary-400'
							)}
						>
							{option.name}
							{sharedNames.has(option.name.toLowerCase()) && (
								<span className="ms-2 text-xs font-normal text-gray-500 dark:text-gray-400">{option.slug}</span>
							)}
						</li>
					))}
				</ul>
			)}
		</div>
	);
}
