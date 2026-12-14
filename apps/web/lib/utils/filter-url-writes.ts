import { SORT_OPTIONS } from '@/components/filters/constants';
import type { SortOption } from '@/components/filters/types';
import { slugify } from '@/lib/utils';
import { LOCALES } from '@/lib/i18n/locales';
import { parseFilterFromSearchParams, type FilterState } from './url-filter-sync';

const LISTING_SORTS: ReadonlySet<string> = new Set(Object.values(SORT_OPTIONS));

/**
 * The listing's default sort: `configured` (the site's `homepage.default_sort`) when it is one
 * of the listing sorts, popularity otherwise. A listing URL without `sort=` shows this sort, in
 * the filter state and on the server (`discover/[page]`, `/api/items/listing`).
 */
export function listingDefaultSort(configured: unknown): SortOption {
	return typeof configured === 'string' && LISTING_SORTS.has(configured)
		? (configured as SortOption)
		: SORT_OPTIONS.POPULARITY;
}

/**
 * The query string (without `?`) that the listing URL carries for `filters`.
 *
 * The listing's default sort (`defaultSort`, see `listingDefaultSort`) is left out: a URL
 * without `sort=` shows it, bookmarks stay clean, and `/` without a query is served from the
 * cached twin (Spec 061), which `?sort=<default>` would skip. Any other sort is kept, popularity
 * included when it is not the default. A near-me position wins over a city, and a city over a
 * country. The result is built with `URLSearchParams`, so it compares equal to
 * `useSearchParams().toString()` once the URL shows it.
 */
export function buildFilterSearch(filters: FilterState, defaultSort: string = SORT_OPTIONS.POPULARITY): string {
	const params = new URLSearchParams();

	if (filters.tags.length > 0) params.set('tags', filters.tags.join(','));
	if (filters.categories.length > 0) params.set('categories', filters.categories.join(','));
	if (filters.q) params.set('q', filters.q);
	if (filters.sort && filters.sort !== defaultSort) params.set('sort', filters.sort);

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

/** An optional locale segment (`/fr`), the only thing a listing path may start with before its route. */
const LOCALE_PREFIX = `((?:/(?:${LOCALES.join('|')}))?)`;

/**
 * A tag's listing, which names its tag by the path: `/tags/<id>` or `/tags/<id>/<n>`, with or
 * without a locale prefix. Not the tag index (`/tags`, `/tags/paging/<n>`), the alias route
 * `/tags/tag/...`, or a path that only ends in `tags/<x>`: `/categories/category/tags/2` is the
 * category alias route for the category `tags`.
 */
const TAG_LISTING_PATH = new RegExp(`^${LOCALE_PREFIX}/tags/((?!(?:paging|tag)(?:/|$))[^/]+)(/[^/]+)?/?$`);

export function isTagListingPath(pathname: string): boolean {
	return TAG_LISTING_PATH.test(pathname);
}

/** The tag segment of a tag's listing path, still percent-encoded (`gtd`, `Open%20Source`), or null. */
export function tagListingSegment(pathname: string): string | null {
	return TAG_LISTING_PATH.exec(pathname)?.[2] ?? null;
}

/**
 * Whether `a` and `b` are pages of the same tag's listing (`/tags/gtd/2` and `/tags/gtd`, same
 * locale prefix and the segment spelled the same). An edit on a later page opens the first one
 * (`filterEditTarget`), and the routes give each its own filter scope, so the listing remounts:
 * the writes still on their way (a clear made while `/tags/gtd?q=x` loads) stay.
 */
export function sameTagListing(a: string, b: string): boolean {
	const one = TAG_LISTING_PATH.exec(a);
	const other = TAG_LISTING_PATH.exec(b);
	return one !== null && other !== null && one[1] === other[1] && one[2] === other[2];
}

/**
 * A category's listing, which names its category by the path: `/categories/<id>`, with or without a
 * locale prefix. Its pages are `?page=<n>` (the route has no page segment). Not the category index
 * (`/categories`), the alias route `/categories/category/<id>/...`, which hands the whole category
 * to the browser, or a path that only ends in `categories/<x>`: `/tags/categories/2` is page 2 of
 * the tag `categories`, so nothing but a locale may come before `/categories`.
 */
const CATEGORY_LISTING_PATH = new RegExp(`^${LOCALE_PREFIX}/categories/([^/]+)/?$`);

export function isCategoryListingPath(pathname: string): boolean {
	return CATEGORY_LISTING_PATH.test(pathname);
}

/** The category segment of a category's listing path, still percent-encoded (`pm`, `Time%20Tracking`), or null. */
export function categoryListingSegment(pathname: string): string | null {
	return CATEGORY_LISTING_PATH.exec(pathname)?.[2] ?? null;
}

/** Where a filter edit sends the listing. */
export interface FilterEditTarget {
	/** The page path: the edited page's own, a tag's first page, or the main listing. */
	pathname: string;
	/** Its query string, without `?`. */
	search: string;
	/**
	 * The edit leaves the tag's or category's listing for the main listing: a new history entry,
	 * not a write.
	 */
	leaves: boolean;
}

function sameTag(a: string, b: string | null | undefined): boolean {
	return typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
}

/** Category ids compare as slugs, as the listing filter and the category controls compare them. */
function sameCategory(a: string, b: string | null | undefined): boolean {
	return typeof b === 'string' && slugify(a) === slugify(b);
}

function decodedSegment(segment: string): string {
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

/**
 * Where a filter edit on the listing at `pathname` goes. On most listings that is the same page
 * with `buildFilterSearch(filters)`.
 *
 * A tag's listing (`isTagListingPath`) names its tag by the path and reads no `tags=`
 * (`tags/[tag]/page.tsx`, `(listing)/tags/[...tag]/page.tsx`). While the tag selection is that
 * tag alone, the edit stays on the page and leaves `tags` out: picking a sort on `/tags/gtd`
 * writes `/tags/gtd?sort=name-asc`. Any other selection (another tag added, the path's tag
 * removed, every filter cleared) asks for items outside the tag, which the tag's page does not
 * ship, so the edit opens the main listing with it (`/?tags=gtd,free`, `/fr` for none), as a
 * tag card on `/tags` does. `pathTag` is the id of the tag the page was opened with (the filter
 * state's initial tag); the path segment itself counts too, as `FilterURLParser` copies it.
 *
 * An edit on a later page of the tag (`/tags/gtd/3`) goes to its first page (`/tags/gtd?q=…`):
 * the server slices the page the path names, so page 3 of a search with 8 matches was empty.
 *
 * A category's listing (`isCategoryListingPath`) works the same way with its category: it names
 * it by the path and reads no `categories=` (`categories/[category]/page.tsx`), so while the
 * category selection is that category alone the edit stays on the page without `categories`
 * (`/categories/pm?tags=free`), and any other selection opens the main listing with it
 * (`/?categories=pm,design`). `pathCategory` is the id of the category the page was opened with.
 * Its pages are `?page=<n>`, which the search built here never carries: an edit made on
 * `/categories/pm?page=3` opens page 1 with the new filters.
 */
export function filterEditTarget(
	filters: FilterState,
	defaultSort: string = SORT_OPTIONS.POPULARITY,
	pathname: string,
	pathTag?: string | null,
	pathCategory?: string | null
): FilterEditTarget {
	const categoryListing = CATEGORY_LISTING_PATH.exec(pathname);
	if (categoryListing) {
		const [, localePrefix, segment] = categoryListing;
		const [only, ...more] = filters.categories;
		// The id the route resolved the path to when there is one: `/categories/Project%20Management`
		// may name `pm` while another category's id is `project-management`. The path segment
		// only stands in for it when the page was opened without one.
		const ownCategory = pathCategory ? pathCategory : decodedSegment(segment);
		if (only !== undefined && more.length === 0 && sameCategory(only, ownCategory)) {
			return { pathname, search: buildFilterSearch({ ...filters, categories: [] }, defaultSort), leaves: false };
		}
		return { pathname: localePrefix || '/', search: buildFilterSearch(filters, defaultSort), leaves: true };
	}
	const tagListing = TAG_LISTING_PATH.exec(pathname);
	if (!tagListing) return { pathname, search: buildFilterSearch(filters, defaultSort), leaves: false };
	const [, localePrefix, segment, laterPage] = tagListing;
	const [only, ...more] = filters.tags;
	if (only !== undefined && more.length === 0 && (sameTag(only, pathTag) || sameTag(only, decodedSegment(segment)))) {
		return {
			pathname: laterPage === undefined ? pathname : `${localePrefix}/tags/${segment}`,
			search: buildFilterSearch({ ...filters, tags: [] }, defaultSort),
			leaves: false
		};
	}
	return { pathname: localePrefix || '/', search: buildFilterSearch(filters, defaultSort), leaves: true };
}

/** The near-me radius (km) `FilterURLParser` gives a `near_lat` / `near_lng` URL without a usable `radius=`. */
export const DEFAULT_NEAR_ME_RADIUS = 50;

/** The near-me radius `FilterURLParser` reads from `radius=`: the number it starts with, else the default. */
export function nearMeRadius(param: string | null): number {
	const parsed = param ? parseInt(param, 10) : Number.NaN;
	return Number.isFinite(parsed) ? parsed : DEFAULT_NEAR_ME_RADIUS;
}

/**
 * The filters the query string `urlSearch` shows, written as `buildFilterSearch` writes them and
 * without the filter the page's path names (`pathNames`: the tag on a tag's listing, the category
 * on a category's listing): what a filter edit on a later page of a tag's listing, or on any page
 * of a category's listing, compares with. Read as `FilterURLParser` reads them (the search
 * trimmed, tags trimmed, categories slugified, an unknown sort ignored, a near-me search without a
 * usable `radius=` at `DEFAULT_NEAR_ME_RADIUS`), so key order, other keys
 * (`utm_source`, a category's `page`), the default sort spelled out and such spellings do not
 * count: opening `/tags/gtd/2?sort=name-desc&q=%20task%20` stays on page 2 while the parser
 * copies it into the filter state, and so does `/categories/pm?page=2&tags=free`.
 */
export function shownFilterSearch(
	urlSearch: string,
	defaultSort: string = SORT_OPTIONS.POPULARITY,
	pathNames: 'tag' | 'category' = 'tag'
): string {
	const params = new URLSearchParams(urlSearch);
	const shown = parseFilterFromSearchParams(params);
	const sort = params.get('sort');
	// The tags as `FilterURLParser` reads them: each trimmed, then decoded.
	const tags =
		params
			.get('tags')
			?.split(',')
			.map((tag) => decodedSegment(tag.trim()))
			.filter(Boolean) ?? [];
	return buildFilterSearch(
		{
			...shown,
			tags: pathNames === 'tag' ? [] : tags,
			categories:
				pathNames === 'category'
					? []
					: shown.categories.map((category) => slugify(category.trim())).filter(Boolean),
			q: params.get('q')?.trim() || undefined,
			sort: sort && LISTING_SORTS.has(sort) ? sort : undefined,
			// The parser's radius, default included: `?near_lat=1&near_lng=2` shows `radius=50`.
			radius: shown.nearLat != null && shown.nearLng != null ? nearMeRadius(params.get('radius')) : undefined
		},
		defaultSort
	);
}

/**
 * Whether a filter edit may write the URL of the page at `pathname`. Every listing writes, a
 * tag's and a category's listing included: their routes filter, sort and slice by the query
 * (`q`, `sort` and `categories` on `/tags/<id>`; `q`, `sort` and `tags` on `/categories/<id>`) on
 * the server (Spec 020), and `filterEditTarget` leaves the path's own tag or category out of it.
 * An edit that wrote nothing there narrowed the 12 items the page shipped, under a page bar and
 * an infinite scroll of the unfiltered listing. Not the alias routes below them
 * (`/categories/category/<id>`, `/tags/tag/<id>`, `/tags/paging/<n>`), which ship their whole
 * listing and filter it in the browser.
 */
export function filterEditWritesURL(pathname: string): boolean {
	if (isTagListingPath(pathname) || isCategoryListingPath(pathname)) return true;
	return !/\/(categories|tags)\/[^/]+/.test(pathname);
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
	 * older URL would land after the newer edit and stay. False, too, when the user followed a
	 * link or went back/forward after the edit: their navigation wins over a write it overtook.
	 */
	claimWrite(search: string, current: string): boolean;
	/**
	 * Whether a write that opens another page (a tag's listing opening the main listing with
	 * `search`) has to call the router. It always has to, unless the user followed a link or
	 * went back/forward after the edit. The write is recorded as on its way, so a newer edit
	 * that wants the page still shown (the tag deselected again while the main listing loads)
	 * is written and overtakes it.
	 */
	claimLeave(search: string): boolean;
	/**
	 * Whether the newest write on its way opens another page (`claimLeave`). An edit made then
	 * is written at once, without its debounce: once that page lands, the listing it was made
	 * on is gone, and so is the edit (the user deselects the tag they just picked while the
	 * main listing loads, and stays there with it).
	 */
	leaving(): boolean;
	/**
	 * The URL now shows `search` on `pathname`. False when it is one of our own writes that a
	 * newer edit replaced: the caller must not copy it back into the filter state, since the
	 * newer write follows. True for our latest write, for a link the user followed to this
	 * URL, and for any other navigation we did not make.
	 */
	acceptURL(search: string, pathname: string): boolean;
	/**
	 * The user clicked a link to `pathname` + `search`. If the URL then lands there, it is the
	 * user's even when it equals one of our writes. Only the exact URL counts: a click that
	 * something inside the link cancels (the category and tag buttons on an item card) lands
	 * nowhere and changes nothing.
	 */
	noteFollowedLink(search: string, pathname: string): void;
	/**
	 * The user went back or forward. The router drops every navigation still on its way for
	 * that one, and the URL it lands on is the user's even if it equals one of our writes.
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
 * The URL of the link `click` follows on `origin` in this tab, for the clicks Next's `<Link>`
 * turns into a client navigation (primary button, no modifier key, no `target` other than
 * `_self`, no `download`); null for any other click.
 */
export function followedLinkURL(click: LinkClick, origin: string): URL | null {
	if (click.button !== 0 || click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) return null;
	const target = click.target as { closest?: (selector: string) => Element | null } | null;
	const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null | undefined;
	if (!anchor) return null;
	const linkTarget = anchor.getAttribute('target');
	if ((linkTarget && linkTarget !== '_self') || anchor.hasAttribute('download')) return null;
	try {
		const url = new URL(anchor.href);
		return url.origin === origin ? url : null;
	} catch {
		return null;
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
	let pending: { search: string; at: number; leave?: boolean }[] = [];
	// URLs (`pathname?search`) of links the user clicked, not yet seen in the URL.
	let followed: { url: string; at: number }[] = [];
	// Order of the newest edit and the newest user navigation (followed link, back/forward).
	let step = 0;
	let intendedAt = 0;
	let navigatedAt = 0;
	const linkKey = (search: string, pathname: string) => (search ? `${pathname}?${search}` : pathname);

	const forgetExpired = () => {
		const cutoff = now() - ttlMs;
		pending = pending.filter((write) => write.at >= cutoff);
		followed = followed.filter((link) => link.at >= cutoff);
	};

	return {
		intend(search) {
			latest = search;
			intendedAt = ++step;
		},

		claimWrite(search, current) {
			forgetExpired();
			if (navigatedAt > intendedAt) return false;
			if (search === current && pending.length === 0) return false;
			pending.push({ search, at: now() });
			return true;
		},

		claimLeave(search) {
			forgetExpired();
			if (navigatedAt > intendedAt) return false;
			pending.push({ search, at: now(), leave: true });
			return true;
		},

		leaving() {
			forgetExpired();
			return pending.length > 0 && pending[pending.length - 1].leave === true;
		},

		acceptURL(search, pathname) {
			forgetExpired();
			const link = followed.findIndex((entry) => entry.url === linkKey(search, pathname));
			if (link !== -1) {
				// A link the user followed: the router dropped our writes for it.
				followed.splice(link, 1);
				pending = [];
				navigatedAt = ++step;
				return true;
			}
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

		noteFollowedLink(search, pathname) {
			forgetExpired();
			followed.push({ url: linkKey(search, pathname), at: now() });
		},

		forgetWrites() {
			pending = [];
			navigatedAt = ++step;
		}
	};
}

/** The parts of a browser window its tracker listens to. */
export interface TrackerWindow {
	location: { origin: string; pathname: string };
	addEventListener(type: 'popstate', listener: () => void): void;
	document: { addEventListener(type: 'click', listener: (event: LinkClick) => void, capture: boolean): void };
}

const windowTrackers = new WeakMap<TrackerWindow, FilterURLWriteTracker>();

/**
 * The tracker of `win`: one per window, like the URL it guards, so it outlives the listing. The
 * listing remounts when its first filter write lands, because `next.config.ts` serves `/` from
 * the cached twin `discover/1/cached` and `/?q=…` from `discover/1` (Spec 061). A tracker kept
 * in the listing was lost there, and the remounted `FilterURLParser` took a stale `?q=test` for
 * a first visit and put "test" back into the cleared box.
 *
 * Back/forward forgets the writes on their way (the router drops them for it). A link click
 * only records where it points, caught in the capture phase before `<Link>` handles it: the URL
 * counts as the user's if it lands exactly there, so a click that a button inside the link
 * cancels (the item card chips) changes nothing.
 */
export function windowFilterURLWriteTracker(win: TrackerWindow): FilterURLWriteTracker {
	const existing = windowTrackers.get(win);
	if (existing) return existing;
	const tracker = createFilterURLWriteTracker();
	win.addEventListener('popstate', () => tracker.forgetWrites());
	win.document.addEventListener(
		'click',
		(event) => {
			const url = followedLinkURL(event, win.location.origin);
			if (url) tracker.noteFollowedLink(new URLSearchParams(url.search).toString(), url.pathname);
		},
		true
	);
	windowTrackers.set(win, tracker);
	return tracker;
}

/**
 * The listing that was on `listingPath` unmounted. If the page path changed, the user left it,
 * and the writes it still had on their way are abandoned: otherwise coming back to a URL equal
 * to one of them would be refused as stale, for example `/?tags=x`, which a tag card on `/tags`
 * opens with `router.push`, after a `?tags=x` write the user cleared before leaving. A listing
 * that only remounted (same path, see above) keeps them. The router has normally updated the
 * address bar by the time the old listing unmounts; `later` checks again once it surely has.
 */
export function leaveListing(
	win: TrackerWindow,
	listingPath: string,
	later: (check: () => void) => void = (check) => setTimeout(check, 0)
): void {
	const left = () => {
		const pathname = win.location.pathname;
		if (pathname === listingPath || sameTagListing(pathname, listingPath)) return false;
		windowFilterURLWriteTracker(win).forgetWrites();
		return true;
	};
	if (!left()) later(left);
}
