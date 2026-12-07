/**
 * Item relations, as an item's YAML states them (spec 070).
 *
 * An item may carry an optional top-level `relations` list. Each entry has a `type` and points
 * either at an item of the same directory (`item: <slug>`) or at a product outside it (`name`,
 * optional `url`):
 *
 * ```yaml
 * relations:
 *   - type: open_source_alternative_to
 *     name: Flowpilot
 *     url: https://flowpilot.example.com
 *   - type: integrates_with
 *     item: acme-chat
 * ```
 *
 * The data is not validated upstream, so every reader goes through {@link readItemRelations}: a
 * missing, empty or malformed list reads as no relations, and an entry it cannot use is skipped,
 * never an error. A directory whose items have no `relations` renders exactly as before.
 */

import { MAX_SERVABLE_ITEM_SLUG_LENGTH } from './item-slug';

/** The relation types this template names. Any other well-formed type is kept and shown as "Related". */
export const KNOWN_RELATION_TYPES = [
	'alternative_to',
	'open_source_alternative_to',
	'competitor_of',
	'integrates_with',
	'built_on',
	'fork_of',
	'replaces'
] as const;

export type KnownRelationType = (typeof KNOWN_RELATION_TYPES)[number];

/** Types whose targets get an `/alternatives/<slug>` page. */
export const ALTERNATIVE_RELATION_TYPES: ReadonlySet<string> = new Set(['alternative_to', 'open_source_alternative_to']);

/** Types that read the same from both ends: a declaration on either item shows on both pages. */
export const SYMMETRIC_RELATION_TYPES: ReadonlySet<string> = new Set(['competitor_of', 'integrates_with']);

const KNOWN_TYPES: ReadonlySet<string> = new Set(KNOWN_RELATION_TYPES);

/** Longest `type`, `item` or `name` read; a longer value is a data error, so the entry is skipped. */
export const RELATION_TEXT_MAX_LENGTH = 200;

/** A relation as written, after normalisation. `item` and `name` may both be set (see the fallback rule). */
export interface ItemRelationEntry {
	type: string;
	/** Slug of an item of the same directory. */
	item?: string;
	/** Name of a product outside the directory. */
	name?: string;
	/** That product's website: an `http:` or `https:` URL only. */
	url?: string;
}

export function isKnownRelationType(type: string): type is KnownRelationType {
	return KNOWN_TYPES.has(type);
}

/**
 * `type` read case-insensitively, with spaces and hyphens counted as `_`
 * (`Alternative To` and `alternative-to` are `alternative_to`). Null when it is not a word or
 * snake_case phrase.
 */
export function normalizeRelationType(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const lower = value.trim().toLowerCase();
	const type = lower.replace(/[\s-]+/g, '_');
	if (type.length === 0 || type.length > RELATION_TEXT_MAX_LENGTH) return null;
	if (!/^[a-z0-9_]+$/.test(type)) return null;
	return type;
}

/**
 * The page slug of a product outside the directory: lowercase, accents stripped, each run of
 * characters outside `a-z0-9` turned into one `-`, `-` trimmed (`Monday.com` is `monday-com`).
 * Empty for a name with no such character, which then gets no alternatives page.
 */
export function relationTargetSlug(name: string): string {
	const withoutAccents = name.normalize('NFKD').replace(/[̀-ͯ]/g, '');
	const dashed = withoutAccents.toLowerCase().replace(/[^a-z0-9]+/g, '-');
	const slug = dashed.replace(/^-+|-+$/g, '');
	// NFKD can lengthen a name (one ligature is several letters): a slug longer than an
	// `/alternatives/<slug>` URL accepts would publish a link to a 404, so it gets no page.
	if (slug.length > MAX_SERVABLE_ITEM_SLUG_LENGTH) return '';
	return slug;
}

/**
 * A `type`, `item` or `name` value as the reader keeps it: trimmed, inner whitespace collapsed, an
 * unquoted YAML number read as text. Undefined when empty or longer than {@link RELATION_TEXT_MAX_LENGTH}.
 */
export function readRelationText(value: unknown): string | undefined {
	let text: string;
	if (typeof value === 'string') {
		text = value;
	} else if (typeof value === 'number' && Number.isFinite(value)) {
		// An unquoted YAML value such as `name: 1984` parses as a number.
		text = String(value);
	} else {
		return undefined;
	}
	const collapsed = text.replace(/\s+/g, ' ').trim();
	if (collapsed.length === 0 || collapsed.length > RELATION_TEXT_MAX_LENGTH) return undefined;
	return collapsed;
}

/** A `url` as the reader keeps it: an `http:` or `https:` URL, normalised. Undefined for anything else. */
export function readRelationUrl(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	const text = value.trim();
	if (!text) return undefined;
	try {
		const url = new URL(text);
		const isHttp = url.protocol === 'http:' || url.protocol === 'https:';
		if (!isHttp) return undefined;
		return url.href;
	} catch {
		return undefined;
	}
}

function readEntry(raw: unknown): ItemRelationEntry | null {
	const isMapping = typeof raw === 'object' && raw !== null && !Array.isArray(raw);
	if (!isMapping) return null;
	const record = raw as Record<string, unknown>;
	const type = normalizeRelationType(record.type);
	if (!type) return null;
	const item = readRelationText(record.item);
	const name = readRelationText(record.name);
	if (!item && !name) return null;
	const entry: ItemRelationEntry = { type };
	if (item) entry.item = item;
	if (name) {
		entry.name = name;
		const url = readRelationUrl(record.url);
		if (url) entry.url = url;
	}
	return entry;
}

/**
 * The usable entries of an item's `relations` value, in the order written. Anything that is not a
 * list reads as none; an entry that is not a mapping, has no usable `type`, or has neither `item`
 * nor `name` is skipped. Unknown keys of an entry are ignored.
 */
export function readItemRelations(value: unknown): ItemRelationEntry[] {
	if (!Array.isArray(value)) return [];
	const entries: ItemRelationEntry[] = [];
	for (const raw of value) {
		const entry = readEntry(raw);
		if (entry) entries.push(entry);
	}
	return entries;
}
