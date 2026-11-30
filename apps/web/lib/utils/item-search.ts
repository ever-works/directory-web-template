import { normalizeText } from '../agent-access/text';

/** Most query words that are matched; extra words are ignored so a pasted paragraph stays cheap. */
export const MAX_SEARCH_TERMS = 8;

/** Longest search text that is read; the rest is ignored. */
export const MAX_SEARCH_LENGTH = 200;

/** The parts of an item the public search reads. Same shape as `ItemData`, with every part optional. */
export interface SearchableItem {
	name?: string;
	description?: string;
	category?: string | { id?: string; name?: string } | Array<string | { id?: string; name?: string }>;
	tags?: Array<string | { id?: string; name?: string }> | string;
}

/**
 * The words of a search text: lowercase, accents stripped, split on whitespace only (so `c++`,
 * `node.js` and `ci/cd` stay one word), unique, at most `MAX_SEARCH_TERMS`.
 */
export function parseSearchTerms(searchTerm: string | null | undefined): string[] {
	const text = normalizeText(String(searchTerm ?? '').slice(0, MAX_SEARCH_LENGTH)).trim();
	if (!text) return [];
	return [...new Set(text.split(/\s+/))].slice(0, MAX_SEARCH_TERMS);
}

function labels(value: unknown): string[] {
	if (value === undefined || value === null) return [];
	if (Array.isArray(value)) return value.flatMap(labels);
	if (typeof value === 'string') return [value];
	if (typeof value === 'object') {
		const { id, name } = value as { id?: unknown; name?: unknown };
		return [id, name].filter((part): part is string => typeof part === 'string');
	}
	return [];
}

/**
 * Whether an item matches a search text. Every word of the text must appear (accent- and
 * case-insensitive) in the item's name, description, category or tag names. A text with no word
 * matches every item.
 *
 * Whatever matched as one phrase in the name or description still matches, because each of its
 * words is in that same field.
 */
export function itemMatchesSearch(item: SearchableItem, terms: readonly string[]): boolean {
	if (terms.length === 0) return true;
	const fields = [item.name, item.description, ...labels(item.category), ...labels(item.tags)]
		.filter((field): field is string => typeof field === 'string' && field !== '')
		.map(normalizeText);
	return terms.every((term) => fields.some((field) => field.includes(term)));
}
