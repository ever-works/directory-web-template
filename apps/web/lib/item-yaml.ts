import yaml from 'yaml';

import type { ItemData } from './content';
import { parseItemUpdatedAt } from './item-updated-at';

/**
 * An item's base YAML as `ItemData`, with `slug` set and `updatedAt` parsed. `parseItem` in
 * `content.ts` reads the file and catches what this throws: only YAML that does not parse, or
 * an empty file. A missing or unreadable `updated_at` leaves `updatedAt` undefined and
 * keeps the item (spec 061 R16). `popularityActivity` and `featuredOrder` are the server's own
 * numbers (spec 020), never the file's: they would decide the popularity order when the database
 * cannot be read.
 */
export function parseItemYaml(content: string, slug: string): ItemData {
	const meta = yaml.parse(content) as ItemData;
	meta.slug = slug;
	// Kept trimmed, so the readers of the raw string (feeds, item page) see what was parsed.
	if (typeof meta.updated_at === 'string' && meta.updated_at.trim()) meta.updated_at = meta.updated_at.trim();
	else delete meta.updated_at;
	meta.updatedAt = parseItemUpdatedAt(meta.updated_at);
	delete meta.markdown;
	delete meta.popularityActivity;
	delete meta.featuredOrder;
	return meta;
}

/** A translation file's fields, which `content.ts` copies over those of the base item. */
export function parseItemTranslationYaml(content: string) {
	const meta = yaml.parse(content);
	if (meta && typeof meta === 'object') {
		delete meta.popularityActivity;
		delete meta.featuredOrder;
	}
	return meta;
}
