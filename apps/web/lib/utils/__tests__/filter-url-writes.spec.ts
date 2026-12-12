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
		const leftGuard = hook.indexOf('if (currentPath !== editPath) return;');
		assert.ok(leftGuard > -1, 'a write is dropped once the page path changed');
		assert.ok(leftGuard < hook.indexOf('tracker.claimWrite(search, current)'));
	});

	it('asks the tracker before copying a URL into the filter state', () => {
		// A replay of a URL skipped while the previous one was applied already asked.
		const check = parser.indexOf('if (!replaying && !acceptURLChange(searchParams.toString()))');
		assert.ok(check > -1);
		assert.ok(check < parser.indexOf('setSearchTerm(trimmedQuery)'));
		assert.ok(check < parser.indexOf('setSelectedTags(urlTags)'));
	});
});
