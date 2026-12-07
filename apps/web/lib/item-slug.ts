/**
 * Longest slug an item URL can name. Filesystems (ext4, NTFS) cap a single path
 * segment at ~255 bytes, so a longer slug bubbles up as `ENAMETOOLONG` from the
 * git-CMS lookup instead of reading as "no such item". The item page and its
 * `.md` mirror reject anything longer up-front (see
 * `directory-traversal-defense.spec.ts`).
 */
export const MAX_ITEM_SLUG_LENGTH = 255;

/**
 * Longest slug that can name an item. An item is `data/<slug>/<slug>.yml`, and a file name is at
 * most 255 bytes (ext4, NTFS), so a longer slug names no item: reading one fails with
 * `ENAMETOOLONG` on Linux instead of finding nothing. Item slugs are ASCII (`isItemSlug`), so
 * characters and bytes are the same count.
 */
export const MAX_SERVABLE_ITEM_SLUG_LENGTH = MAX_ITEM_SLUG_LENGTH - '.yml'.length;

/**
 * Whether `slug` has the form of an item slug (letters, digits, `-`, `_`), as
 * `fetchItem` requires. Kept out of `lib/content.ts`: that is a "use server"
 * module, which may export async functions only.
 */
export function isItemSlug(slug: string): boolean {
	return /^[a-zA-Z0-9_-]+$/.test(slug);
}
