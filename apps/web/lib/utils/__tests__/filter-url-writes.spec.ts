import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
	buildFilterSearch,
	createFilterURLWriteTracker,
	FILTER_URL_WRITE_TTL_MS,
	followedLinkURL,
	leaveListing,
	listingDefaultSort,
	sameTagListing,
	windowFilterURLWriteTracker,
	type LinkClick,
	type TrackerWindow
} from '../filter-url-writes';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * The listing writes its filters into the URL 300 ms after the last edit (`useFilterURLSync`),
 * and `router.replace` then waits for the server to render the filtered page. If the user typed
 * "test" and cleared the search box while `?q=test` was loading, the clear compared itself with
 * the address bar (still `/`) and wrote nothing, and when `?q=test` landed `FilterURLParser`
 * copied it back: the box showed "test" again and the listing stayed filtered. The e2e test
 * `public/search.spec.ts` ("search input accepts text and clears on blank") failed on stage
 * and main on 2026-12-11 for this reason. The tracker keeps the newest edit ahead of older writes.
 * It belongs to the window: the listing remounts when its first filter write lands (`/` and
 * `/?q=…` are served by different routes), and a tracker kept in the listing was lost there.
 */

const ORIGIN = 'https://demo.example.com';

/** A click on a child of `<a href={href} {...attributes}>`. */
function clickOnLink(href: string, attributes: Record<string, string> = {}, keys: Partial<LinkClick> = {}): LinkClick {
	const anchor = {
		href: new URL(href, ORIGIN).href,
		getAttribute: (name: string) => attributes[name] ?? null,
		hasAttribute: (name: string) => name in attributes
	};
	const child = { closest: (selector: string) => (selector === 'a[href]' ? anchor : null) };
	return {
		button: 0,
		metaKey: false,
		ctrlKey: false,
		shiftKey: false,
		altKey: false,
		target: child as unknown as EventTarget,
		...keys
	};
}

/** A tracker on a clock the test moves by hand. */
function trackerAt(start = 0) {
	let time = start;
	const tracker = createFilterURLWriteTracker(() => time);
	return {
		tracker,
		advance(ms: number) {
			time += ms;
		}
	};
}

describe('buildFilterSearch', () => {
	it('is empty when no filter is set', () => {
		assert.equal(buildFilterSearch({ tags: [], categories: [] }), '');
	});

	it('leaves out the default sort and keeps the others', () => {
		assert.equal(buildFilterSearch({ tags: [], categories: [], sort: 'popularity' }), '');
		assert.equal(buildFilterSearch({ tags: [], categories: [], sort: 'name-asc' }), 'sort=name-asc');
	});

	it("leaves out the site's default sort when it is not popularity, and keeps popularity then", () => {
		// `homepage.default_sort: name-asc`: every filter edit wrote `?sort=name-asc`, so clearing
		// the last filter left `/?sort=name-asc`, which skips the cached twin of `/` (Spec 061).
		assert.equal(buildFilterSearch({ tags: [], categories: [], sort: 'name-asc' }, 'name-asc'), '');
		assert.equal(
			buildFilterSearch({ tags: ['a'], categories: [], q: 'time', sort: 'name-asc' }, 'name-asc'),
			'tags=a&q=time'
		);
		assert.equal(
			buildFilterSearch({ tags: [], categories: [], city: 'Paris', sort: 'name-asc' }, 'name-asc'),
			'city=Paris'
		);
		// Popularity is a sort like any other there: without `sort=` the listing shows name-asc.
		assert.equal(
			buildFilterSearch({ tags: [], categories: [], sort: 'popularity' }, 'name-asc'),
			'sort=popularity'
		);
		assert.equal(
			buildFilterSearch({ tags: [], categories: [], country: 'FR', sort: 'date-desc' }, 'name-asc'),
			'sort=date-desc&country=FR'
		);
	});
});

describe('listingDefaultSort', () => {
	it('is the configured homepage.default_sort when it is a listing sort', () => {
		for (const sort of ['popularity', 'name-asc', 'name-desc', 'date-desc', 'date-asc']) {
			assert.equal(listingDefaultSort(sort), sort);
		}
	});

	it('falls back to popularity for a missing or unknown value', () => {
		for (const value of [undefined, null, '', 'name', 'featured', 42, ['name-asc']]) {
			assert.equal(listingDefaultSort(value), 'popularity', String(value));
		}
	});

	it('writes tags, categories and the search text in a stable order', () => {
		assert.equal(
			buildFilterSearch({ tags: ['a', 'b'], categories: ['x'], q: 'time tracker' }),
			'tags=a%2Cb&categories=x&q=time+tracker'
		);
	});

	it('prefers a near-me position over a city, and a city over a country', () => {
		assert.equal(
			buildFilterSearch({ tags: [], categories: [], nearLat: 1.5, nearLng: 2, radius: 25, city: 'Paris' }),
			'near_lat=1.5&near_lng=2&radius=25'
		);
		assert.equal(buildFilterSearch({ tags: [], categories: [], city: 'Paris', country: 'FR' }), 'city=Paris');
		assert.equal(buildFilterSearch({ tags: [], categories: [], country: 'FR' }), 'country=FR');
	});

	it('equals what useSearchParams().toString() gives back once the URL shows it', () => {
		const search = buildFilterSearch({ tags: ['c++', 'é'], categories: [], q: 'a&b=c d' });
		assert.equal(new URLSearchParams(search).toString(), search);
	});
});

describe('createFilterURLWriteTracker', () => {
	it('copies the URL of a first visit into state (sitelinks search box, shared links)', () => {
		const { tracker } = trackerAt();
		assert.equal(tracker.acceptURL('q=time', '/'), true);
	});

	it('writes nothing when the URL already shows the edit and nothing is loading', () => {
		const { tracker } = trackerAt();
		tracker.intend('');
		assert.equal(tracker.claimWrite('', ''), false);
	});

	it('clears the box for good when the user clears it while ?q=test is loading', () => {
		const { tracker } = trackerAt();
		// Typed "test"; 300 ms later the write goes out while the URL still shows `/`.
		tracker.intend('q=test');
		assert.equal(tracker.claimWrite('q=test', ''), true);
		// Cleared the box; 300 ms later the URL still shows `/` because ?q=test is loading.
		tracker.intend('');
		assert.equal(tracker.claimWrite('', ''), true, 'the clear must be written to overtake ?q=test');
		// ?q=test lands: it must not be copied back into the search box.
		assert.equal(tracker.acceptURL('q=test', '/'), false);
		// The clear lands after it.
		assert.equal(tracker.acceptURL('', '/'), true);
	});

	it('rejects ?q=test when it lands while the clear is still in its debounce', () => {
		const { tracker } = trackerAt();
		tracker.intend('q=test');
		assert.equal(tracker.claimWrite('q=test', ''), true);
		tracker.intend('');
		assert.equal(tracker.acceptURL('q=test', '/'), false);
		// The clear's debounce then fires with the URL on ?q=test and writes `/`.
		assert.equal(tracker.claimWrite('', 'q=test'), true);
		assert.equal(tracker.acceptURL('', '/'), true);
	});

	it('accepts its own write when no newer edit replaced it', () => {
		const { tracker } = trackerAt();
		tracker.intend('q=test');
		tracker.claimWrite('q=test', '');
		assert.equal(tracker.acceptURL('q=test', '/'), true);
	});

	it('takes each landing write in order when the router keeps them all', () => {
		const { tracker } = trackerAt();
		for (const search of ['q=te', 'q=test', 'q=te']) {
			tracker.intend(search);
			tracker.claimWrite(search, '');
		}
		assert.equal(tracker.acceptURL('q=te', '/'), true);
		assert.equal(tracker.acceptURL('q=test', '/'), false);
		assert.equal(tracker.acceptURL('q=te', '/'), true);
	});

	it('forgets writes the router dropped once a newer write lands', () => {
		const { tracker } = trackerAt();
		tracker.intend('q=test');
		tracker.claimWrite('q=test', '');
		tracker.intend('');
		tracker.claimWrite('', '');
		// The router dropped ?q=test and `/` changed nothing, so neither is seen. The next edit lands.
		tracker.intend('q=x');
		tracker.claimWrite('q=x', '');
		assert.equal(tracker.acceptURL('q=x', '/'), true);
		// A link to ?q=test is now a navigation of the user's.
		assert.equal(tracker.acceptURL('q=test', '/'), true);
	});

	it('treats a URL it did not write as the user navigating, which overtakes its writes', () => {
		const { tracker } = trackerAt();
		tracker.intend('q=test');
		tracker.claimWrite('q=test', '');
		assert.equal(tracker.acceptURL('tags=open-source', '/'), true);
		assert.equal(tracker.acceptURL('q=test', '/'), true);
	});

	/** The stage sequence after which the router dropped ?q=test and the clear changed nothing. */
	function droppedWrite() {
		const clock = trackerAt();
		clock.tracker.intend('q=test');
		clock.tracker.claimWrite('q=test', '');
		clock.tracker.intend('');
		clock.tracker.claimWrite('', '');
		return clock;
	}

	it('takes a back/forward to a URL equal to a dropped write as the user navigating', () => {
		const { tracker } = droppedWrite();
		tracker.forgetWrites();
		assert.equal(tracker.acceptURL('q=test', '/'), true);
	});

	it('takes a followed link to a URL equal to a dropped write as the user navigating', () => {
		const { tracker } = droppedWrite();
		tracker.noteFollowedLink('q=test', '/');
		assert.equal(tracker.acceptURL('q=test', '/'), true);
		// It also forgot the dropped writes: nothing of ours is on its way any more.
		assert.equal(tracker.claimWrite('', ''), false);
	});

	it('keeps refusing a stale write after a link click that something inside the link cancelled', () => {
		// The category and tag buttons on an item card sit inside the card's link and cancel
		// its navigation: the click must not make the stale ?q=test count as the user's.
		const { tracker } = trackerAt();
		tracker.intend('q=test');
		tracker.claimWrite('q=test', '');
		tracker.intend('');
		tracker.noteFollowedLink('', '/items/time-tracker');
		assert.equal(tracker.acceptURL('q=test', '/'), false);
		assert.equal(tracker.claimWrite('', 'q=test'), true);
		assert.equal(tracker.acceptURL('', '/'), true);
	});

	it('matches a followed link on the path as well as the query', () => {
		const { tracker } = droppedWrite();
		tracker.noteFollowedLink('q=test', '/discover/2');
		assert.equal(tracker.acceptURL('q=test', '/'), false);
	});

	it('drops a write whose edit came before a followed link landed', () => {
		// The user typed "test" and followed a link to `/?tags=x` before the debounce fired.
		const { tracker } = trackerAt();
		tracker.intend('q=test');
		tracker.noteFollowedLink('tags=x', '/');
		assert.equal(tracker.acceptURL('tags=x', '/'), true);
		assert.equal(tracker.claimWrite('q=test', 'tags=x'), false);
		// The next edit writes again.
		tracker.intend('q=test&tags=x');
		assert.equal(tracker.claimWrite('q=test&tags=x', 'tags=x'), true);
	});

	it('drops a write whose edit came before a back/forward', () => {
		const { tracker } = trackerAt();
		tracker.intend('q=test');
		tracker.forgetWrites();
		assert.equal(tracker.claimWrite('q=test', 'q=foo'), false);
		tracker.intend('q=bar');
		assert.equal(tracker.claimWrite('q=bar', 'q=foo'), true);
	});

	it('forgets a followed link that never landed after the TTL', () => {
		const { tracker, advance } = trackerAt();
		tracker.noteFollowedLink('q=test', '/');
		advance(FILTER_URL_WRITE_TTL_MS + 1);
		tracker.intend('q=test');
		tracker.claimWrite('q=test', '');
		tracker.intend('');
		tracker.claimWrite('', '');
		assert.equal(tracker.acceptURL('q=test', '/'), false);
	});

	it('forgets a write that never showed up after the TTL', () => {
		const { tracker, advance } = trackerAt();
		tracker.intend('q=test');
		tracker.claimWrite('q=test', '');
		tracker.intend('');
		tracker.claimWrite('', '');
		advance(FILTER_URL_WRITE_TTL_MS + 1);
		assert.equal(tracker.acceptURL('q=test', '/'), true);
		assert.equal(tracker.claimWrite('', ''), false);
	});
});

describe('followedLinkURL', () => {
	it('gives the link URL for a plain click on a same-origin link, also on an element inside it', () => {
		assert.equal(followedLinkURL(clickOnLink('/?q=test'), ORIGIN)?.href, `${ORIGIN}/?q=test`);
		assert.equal(followedLinkURL(clickOnLink('/tags/x', { target: '_self' }), ORIGIN)?.href, `${ORIGIN}/tags/x`);
	});

	it('is null for clicks that open another tab, download or leave the site', () => {
		assert.equal(followedLinkURL(clickOnLink('/?q=test', {}, { ctrlKey: true }), ORIGIN), null);
		assert.equal(followedLinkURL(clickOnLink('/?q=test', {}, { metaKey: true }), ORIGIN), null);
		assert.equal(followedLinkURL(clickOnLink('/?q=test', {}, { shiftKey: true }), ORIGIN), null);
		assert.equal(followedLinkURL(clickOnLink('/?q=test', {}, { altKey: true }), ORIGIN), null);
		assert.equal(followedLinkURL(clickOnLink('/?q=test', {}, { button: 1 }), ORIGIN), null);
		assert.equal(followedLinkURL(clickOnLink('/?q=test', { target: '_blank' }), ORIGIN), null);
		assert.equal(followedLinkURL(clickOnLink('/file.csv', { download: '' }), ORIGIN), null);
		assert.equal(followedLinkURL(clickOnLink('https://other.example.com/?q=test'), ORIGIN), null);
	});

	it('is null for a click outside any link', () => {
		const click = { ...clickOnLink('/'), target: { closest: () => null } as unknown as EventTarget };
		assert.equal(followedLinkURL(click, ORIGIN), null);
		assert.equal(followedLinkURL({ ...clickOnLink('/'), target: null }, ORIGIN), null);
	});
});

describe('windowFilterURLWriteTracker', () => {
	/** A window with the listeners the tracker adds, and ways to fire them. */
	function fakeWindow() {
		const popstate: (() => void)[] = [];
		const clicks: { listener: (event: LinkClick) => void; capture: boolean }[] = [];
		const win: TrackerWindow = {
			location: { origin: ORIGIN, pathname: '/' },
			addEventListener: (_type, listener) => popstate.push(listener),
			document: { addEventListener: (_type, listener, capture) => clicks.push({ listener, capture }) }
		};
		return {
			win,
			clicks,
			goBack: () => popstate.forEach((listener) => listener()),
			click: (event: LinkClick) => clicks.forEach(({ listener }) => listener(event))
		};
	}

	it('keeps one tracker per window, so a remounted listing still refuses the stale write', () => {
		// The cached `/` listing writes `?q=test`, the user clears the box, and `?q=test` lands:
		// the dynamic `/?q=…` listing mounts and asks again, with the same tracker.
		const { win } = fakeWindow();
		const before = windowFilterURLWriteTracker(win);
		before.intend('q=test');
		before.claimWrite('q=test', '');
		before.intend('');
		const after = windowFilterURLWriteTracker(win);
		assert.equal(after, before);
		assert.equal(after.acceptURL('q=test', '/'), false);
		// The clear's write, still waiting for its debounce, goes out after the remount.
		assert.equal(after.claimWrite('', 'q=test'), true);
		assert.equal(after.acceptURL('', '/'), true);
		assert.notEqual(windowFilterURLWriteTracker(fakeWindow().win), before, 'another window has its own');
	});

	it('listens once per window: back/forward forgets the writes, a link click is recorded in the capture phase', () => {
		const page = fakeWindow();
		const tracker = windowFilterURLWriteTracker(page.win);
		windowFilterURLWriteTracker(page.win);
		assert.equal(page.clicks.length, 1);
		assert.equal(page.clicks[0].capture, true);

		tracker.intend('q=test');
		tracker.claimWrite('q=test', '');
		tracker.intend('');
		tracker.claimWrite('', '');
		page.click(clickOnLink('/?q=test'));
		assert.equal(tracker.acceptURL('q=test', '/'), true, 'the link the user followed');

		tracker.intend('q=a');
		tracker.claimWrite('q=a', 'q=test');
		tracker.intend('q=ab');
		page.goBack();
		assert.equal(tracker.acceptURL('q=a', '/'), true, 'back to a URL equal to a dropped write');
		assert.equal(tracker.claimWrite('q=ab', 'q=a'), false, 'the edit before the back is dropped');
	});

	/** `?tags=x` is on its way and the user cleared the tag: the stale-write setup. */
	function abandonedTagWrite() {
		const page = fakeWindow();
		const tracker = windowFilterURLWriteTracker(page.win);
		tracker.intend('tags=x');
		tracker.claimWrite('tags=x', '');
		tracker.intend('');
		return { ...page, tracker };
	}

	it('abandons the writes on their way when the listing unmounts because the user left it', () => {
		// The user goes to `/tags`, and a tag card there opens `/?tags=x` with `router.push`.
		const { win, tracker } = abandonedTagWrite();
		win.location.pathname = '/tags';
		leaveListing(win, '/', () => assert.fail('no second check needed'));
		win.location.pathname = '/';
		assert.equal(tracker.acceptURL('tags=x', '/'), true);
	});

	it('keeps them when the listing only remounted on the same path', () => {
		const { win, tracker } = abandonedTagWrite();
		let checkAgain: (() => void) | undefined;
		leaveListing(win, '/', (check) => (checkAgain = check));
		checkAgain?.();
		assert.equal(tracker.acceptURL('tags=x', '/'), false);
	});

	it("keeps them when the listing moved to another page of the same tag's listing", () => {
		// On `/tags/gtd/2` a search opens `/tags/gtd?q=x` (another route, another filter scope),
		// and the user clears the box while it loads: the clear must still win.
		const page = fakeWindow();
		page.win.location.pathname = '/tags/gtd/2';
		const tracker = windowFilterURLWriteTracker(page.win);
		tracker.intend('q=x');
		tracker.claimWrite('q=x', '');
		tracker.intend('');
		page.win.location.pathname = '/tags/gtd';
		leaveListing(page.win, '/tags/gtd/2', (check) => check());
		assert.equal(tracker.acceptURL('q=x', '/tags/gtd'), false, 'the stale search is not copied back');
		assert.equal(tracker.claimWrite('', 'q=x'), true, 'the clear is written');
	});

	it("abandons them when the user went to another tag's listing", () => {
		for (const [from, to] of [
			['/tags/gtd/2', '/tags/free'],
			['/fr/tags/gtd', '/tags/gtd'],
			['/tags/gtd', '/']
		]) {
			const page = fakeWindow();
			page.win.location.pathname = from;
			const tracker = windowFilterURLWriteTracker(page.win);
			tracker.intend('q=x');
			tracker.claimWrite('q=x', '');
			tracker.intend('');
			page.win.location.pathname = to;
			leaveListing(page.win, from, () => assert.fail('no second check needed'));
			assert.equal(tracker.acceptURL('q=x', to), true, `${from} -> ${to}`);
		}
	});

	it('pages of one tag are one listing; other tags, locales and the index are not', () => {
		assert.equal(sameTagListing('/tags/gtd/2', '/tags/gtd'), true);
		assert.equal(sameTagListing('/fr/tags/gtd', '/fr/tags/gtd/3/'), true);
		assert.equal(sameTagListing('/tags/gtd', '/tags/free'), false);
		assert.equal(sameTagListing('/fr/tags/gtd', '/tags/gtd'), false);
		assert.equal(sameTagListing('/tags/paging/2', '/tags/paging/3'), false, 'the tag index');
		assert.equal(sameTagListing('/', '/'), false);
	});

	it('records the push that leaves a tag listing, so deselecting the tag while it loads overtakes it', () => {
		// On `/tags/gtd`, select `free` (push `/?tags=gtd%2Cfree`), then deselect it before it lands.
		const tracker = createFilterURLWriteTracker(() => 0);
		tracker.intend('tags=gtd%2Cfree');
		assert.equal(tracker.claimLeave('tags=gtd%2Cfree'), true);
		tracker.intend('');
		// The address bar still shows `/tags/gtd` without a query, as the undo wants: still written.
		assert.equal(tracker.claimWrite('', ''), true);
		assert.equal(tracker.acceptURL('tags=gtd%2Cfree', '/'), false, 'the discarded selection is not copied');
		assert.equal(tracker.acceptURL('', '/tags/gtd'), true);
	});

	it('says a leave is on its way until a newer write overtakes it, so the undo skips its debounce', () => {
		const tracker = createFilterURLWriteTracker(() => 0);
		assert.equal(tracker.leaving(), false);
		tracker.intend('tags=gtd%2Cfree');
		tracker.claimLeave('tags=gtd%2Cfree');
		assert.equal(tracker.leaving(), true, 'an edit now is written at once');
		tracker.intend('');
		tracker.claimWrite('', '');
		assert.equal(tracker.leaving(), false, 'the undo overtook it: typing debounces again');
		// The leave landed: the tag's listing is gone, and with it the writes made there.
		tracker.claimLeave('tags=gtd%2Cfree');
		tracker.forgetWrites();
		assert.equal(tracker.leaving(), false);
	});

	it('does not push a leave the user overtook with a navigation of their own', () => {
		const tracker = createFilterURLWriteTracker(() => 0);
		tracker.intend('tags=gtd%2Cfree');
		tracker.forgetWrites();
		assert.equal(tracker.claimLeave('tags=gtd%2Cfree'), false);
	});

	it('checks again once the address bar has caught up', () => {
		const { win, tracker } = abandonedTagWrite();
		let checkAgain: (() => void) | undefined;
		leaveListing(win, '/', (check) => (checkAgain = check));
		win.location.pathname = '/tags';
		checkAgain?.();
		win.location.pathname = '/';
		assert.equal(tracker.acceptURL('tags=x', '/'), true);
	});
});

describe('filter URL sync wiring', () => {
	const read = (path: string) =>
		readFileSync(join(__dirname, '../../../components/filters', path), 'utf8').replace(/\s+/g, ' ');
	const hook = read('hooks/use-filter-url-sync.ts');
	const parser = read('filter-url-parser.tsx');

	it('records every edit before the debounce and writes through the tracker', () => {
		const intend = hook.indexOf('tracker.intend(search)');
		assert.ok(intend > -1, 'updateURL records the edit');
		assert.ok(intend < hook.indexOf('setTimeout('), 'the edit is recorded before the debounce');
		assert.ok(hook.includes('if (!tracker.claimWrite(search, current)) return;'));
		assert.ok(!hook.includes('newURL !== currentFullPath'), 'the address bar alone no longer decides');
	});

	it('keeps the tracker and the waiting write per window, so a remount cancels neither', () => {
		assert.ok(hook.includes('const tracker = windowFilterURLWriteTracker(window);'));
		assert.ok(hook.includes('windowFilterURLWriteTracker(window).acceptURL(search, window.location.pathname)'));
		const timer = hook.indexOf('let debounceTimer: ReturnType<typeof setTimeout> | null = null;');
		assert.ok(timer > -1 && timer < hook.indexOf('export function useFilterURLSync'), 'module-level timer');
		assert.ok(!hook.includes('useRef'), 'no per-mount tracker or timer');
		assert.equal(hook.split('useEffect(').length - 1, 1, 'the only effect is the leave check, no unmount cancel');
		assert.ok(
			hook.includes(
				'const listingPath = window.location.pathname; return () => leaveListing(window, listingPath);'
			)
		);
		// Unless the page now shown is the tag's first page the edit goes to (Spec 020).
		const leftGuard = hook.indexOf(
			'if (currentPath !== editPath && (target.leaves || currentPath !== target.pathname)) return;'
		);
		assert.ok(leftGuard > -1, 'a write is dropped once the page path changed');
		assert.ok(leftGuard < hook.indexOf('tracker.claimWrite(search, current)'));
	});

	it("leaves the site's default sort out of every write, and the server shows it without sort=", () => {
		const state = read('hooks/use-filter-state.ts');
		const web = (path: string) => readFileSync(join(__dirname, '../../..', path), 'utf8').replace(/\s+/g, ' ');
		// The hook builds every write with the listing's default, which the filter state passes in.
		// (`filterEditTarget` builds it with `buildFilterSearch`, less a tag or category page's own one.)
		assert.ok(
			hook.includes('const target = filterEditTarget(filters, defaultSort, editPath, pathTag, pathCategory);')
		);
		assert.ok(hook.includes('[debounceMs, defaultSort, pathTag, pathCategory, router]'));
		assert.ok(state.includes('const defaultSortBy: SortOption = listingDefaultSort(initialSortBy);'));
		assert.ok(
			state.includes(
				"useFilterURLSync({ basePath: '/', locale, defaultSort: defaultSortBy, pathTag: initialTag, pathCategory: initialCategory, })"
			)
		);
		// A URL that loses `sort=` means the configured default, popularity or not.
		assert.ok(parser.includes("} else if (!sortParam && prevUrl.includes('sort=')) {"));
		assert.ok(!parser.includes('sortBy !== SORT_OPTIONS.POPULARITY'));
		// The filter scope and every server sort read the same default.
		assert.ok(
			web('lib/utils/settings.ts').includes(
				"return listingDefaultSort(configManager.getNestedValue('settings.homepage.default_sort'));"
			)
		);
		assert.ok(
			web('app/[locale]/(listing)/listing-filter-scope.tsx').includes(
				'const defaultSort = getListingDefaultSort();'
			)
		);
		assert.ok(
			web('app/[locale]/(listing)/discover/[page]/page.tsx').includes(
				'sortItems(await withActivity(filtered, sp.sort), first(sp.sort) || getListingDefaultSort())'
			)
		);
		assert.ok(
			web('app/api/items/listing/route.ts').includes(
				"sortItems(await withActivity(filtered, sp.get('sort')), sp.get('sort') || getListingDefaultSort())"
			)
		);
		// Category and tag pages (and the cached category twin, which renders the category page)
		// use the shared sort, so a search there without `sort=` keeps the default order. The
		// category route builds its page with `categoryListingPage`.
		const category = web('app/[locale]/categories/[category]/page.tsx');
		assert.ok(category.includes('categoryListingPage( await withActivity(allItems, sp.sort), resolvedCategory, sp, getListingDefaultSort() );'));
		assert.ok(!category.includes('function sortItems('));
		assert.ok(web('lib/category-listing-page.ts').includes('sortItems(filtered, first(query.sort) || defaultSort)'));
		// Both tag routes (`/tags/<id>`, `/tags/<id>/<n>`) build their pages with `tagListingPage`.
		assert.ok(web('lib/tag-listing-page.ts').includes('sortItems(filtered, first(query.sort) || defaultSort)'));
		for (const page of ['app/[locale]/tags/[tag]/page.tsx', 'app/[locale]/(listing)/tags/[...tag]/page.tsx']) {
			const src = web(page);
			assert.match(src, /tagListingPage\( await withActivity\(\w+, sp\.sort\), sp, [\w.]+, getListingDefaultSort\(\), await listingLocation\(sp\) ?\)/, page);
			assert.ok(!src.includes('function sortItems('), page);
		}
	});

	it('asks the tracker before copying a URL into the filter state', () => {
		// A replay of a URL skipped while the previous one was applied already asked.
		const check = parser.indexOf('if (!replaying && !acceptURLChange(searchParams.toString()))');
		assert.ok(check > -1);
		assert.ok(check < parser.indexOf('setSearchTerm(trimmedQuery)'));
		assert.ok(check < parser.indexOf('setSelectedTags(urlTags)'));
	});
});
