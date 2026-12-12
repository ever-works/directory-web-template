import type { FilterState } from './url-filter-sync';

/**
 * The query string (without `?`) that the listing URL carries for `filters`.
 *
 * `popularity` is the implicit default sort and is left out, so bookmarks stay clean. A
 * near-me position wins over a city, and a city over a country. The result is built with
 * `URLSearchParams`, so it compares equal to `useSearchParams().toString()` once the URL
 * shows it.
 */
export function buildFilterSearch(filters: FilterState): string {
	const params = new URLSearchParams();

	if (filters.tags.length > 0) params.set('tags', filters.tags.join(','));
	if (filters.categories.length > 0) params.set('categories', filters.categories.join(','));
	if (filters.q) params.set('q', filters.q);
	if (filters.sort && filters.sort !== 'popularity') params.set('sort', filters.sort);

	if (filters.nearLat != null && filters.nearLng != null) {
		params.set('near_lat', String(filters.nearLat));
		params.set('near_lng', String(filters.nearLng));
		if (filters.radius != null) params.set('radius', String(filters.radius));
	} else if (filters.city) {
		params.set('city', filters.city);
	} else if (filters.country) {
		params.set('country', filters.country);
	}

	return params.toString();
}

/**
 * How long a URL write that was never seen in the address bar is still expected. Next.js drops
 * a navigation that a newer one overtook, so such a write may never show up; after this long
 * it is forgotten, and that URL counts as a navigation the user made again.
 */
export const FILTER_URL_WRITE_TTL_MS = 30_000;

export interface FilterURLWriteTracker {
	/**
	 * A filter edit now wants the URL to show `search`. Call it on every edit, before any
	 * debounce, so the newest edit is known while an older write is still on its way.
	 */
	intend(search: string): void;
	/**
	 * Whether a write of `search` has to call the router, given that the URL shows `current`
	 * now. When it has to, the write is recorded as on its way. The router is also called when
	 * the URL already shows `search` but an older write is still on its way: without that, the
	 * older URL would land after the newer edit and stay.
	 */
	claimWrite(search: string, current: string): boolean;
	/**
	 * The URL now shows `search`. False when it is one of our own writes that a newer edit
	 * replaced: the caller must not copy it back into the filter state, since the newer write
	 * follows. True for our latest write and for any navigation we did not make.
	 */
	acceptURL(search: string): boolean;
	/**
	 * The user went back or forward, or followed a link. The router drops every navigation
	 * still on its way for that one, and the URL it lands on is the user's even if it equals
	 * one of our writes.
	 */
	forgetWrites(): void;
}

/** The parts of a click that tell whether it follows a link in this tab. */
export interface LinkClick {
	button: number;
	metaKey: boolean;
	ctrlKey: boolean;
	shiftKey: boolean;
	altKey: boolean;
	target: EventTarget | null;
}

/**
 * Whether `click` follows a link to `origin` in this tab, the clicks Next's `<Link>` turns into
 * a client navigation: primary button, no modifier key, no `target` other than `_self`, no
 * `download`.
 */
export function isSameTabLinkClick(click: LinkClick, origin: string): boolean {
	if (click.button !== 0 || click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) return false;
	const target = click.target as { closest?: (selector: string) => Element | null } | null;
	const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null | undefined;
	if (!anchor) return false;
	const linkTarget = anchor.getAttribute('target');
	if ((linkTarget && linkTarget !== '_self') || anchor.hasAttribute('download')) return false;
	try {
		return new URL(anchor.href).origin === origin;
	} catch {
		return false;
	}
}

/**
 * Keeps a newer filter edit ahead of an older debounced URL write.
 *
 * The listing writes its filters into the URL 300 ms after the last edit, and `router.replace`
 * then takes as long as the server needs to render the filtered page. Before this, if the user
 * typed "test" and cleared the box while `?q=test` was loading, two things went wrong: the
 * clear compared itself with the address bar, which still showed `/`, and wrote nothing; and
 * when `?q=test` arrived, `FilterURLParser` took it as a navigation and put "test" back into
 * the search box (and the URL kept it). The tracker remembers the writes on their way and the
 * newest edit, so the clear is written and the stale URL is not copied back.
 */
export function createFilterURLWriteTracker(
	now: () => number = Date.now,
	ttlMs: number = FILTER_URL_WRITE_TTL_MS
): FilterURLWriteTracker {
	let latest: string | null = null;
	// Writes passed to the router and not yet seen in the URL, oldest first.
	let pending: { search: string; at: number }[] = [];

	const forgetExpired = () => {
		const cutoff = now() - ttlMs;
		pending = pending.filter((write) => write.at >= cutoff);
	};

	return {
		intend(search) {
			latest = search;
		},

		claimWrite(search, current) {
			forgetExpired();
			if (search === current && pending.length === 0) return false;
			pending.push({ search, at: now() });
			return true;
		},

		acceptURL(search) {
			forgetExpired();
			// Navigations land in the order they were made, and the router drops the ones a
			// newer navigation overtook, so the oldest matching write is the one that landed and
			// every write before it is gone.
			const index = pending.findIndex((write) => write.search === search);
			if (index === -1) {
				// Not ours: a link, back/forward or a typed URL. It overtook our writes.
				pending = [];
				return true;
			}
			pending = pending.slice(index + 1);
			return latest === null || latest === search;
		},

		forgetWrites() {
			pending = [];
		}
	};
}
