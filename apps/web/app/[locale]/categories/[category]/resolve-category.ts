import type { Category } from '@/lib/content';
import { slugify } from '@/lib/utils';

/**
 * The category a `/categories/<segment>` URL names: by id, by slugified id, or by name, with
 * `id` the matched category's id (else the slugified segment, for a category the page answers
 * with 404). Shared by `page.tsx`, which lists it, and `layout.tsx`, which starts the listing's
 * filter state with it.
 */
export function resolveCategoryId(categories: Category[], rawCategory: string): { id: string; matched?: Category } {
	const decoded = decodeURIComponent(rawCategory);
	const slug = slugify(decoded);
	const matched = categories.find(
		(c) => c.id === decoded || c.id === slug || c.name.toLowerCase() === decoded.toLowerCase()
	);
	return { id: matched?.id ?? slug, matched };
}
