import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
	buildFilterSearch,
	createFilterURLWriteTracker,
	FILTER_URL_WRITE_TTL_MS,
	isSameTabLinkClick,
	type LinkClick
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
 */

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
		assert.equal(tracker.acceptURL('q=time'), true);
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
		assert.equal(tracker.acceptURL('q=test'), false);
		// The clear lands after it.
		assert.equal(tracker.acceptURL(''), true);
	});

	it('rejects ?q=test when it lands while the clear is still in its debounce', () => {
		const { tracker } = trackerAt();
		tracker.intend('q=test');
		assert.equal(tracker.claimWrite('q=test', ''), true);
		tracker.intend('');
		assert.equal(tracker.acceptURL('q=test'), false);
		// The clear's debounce then fires with the URL on ?q=test and writes `/`.
		assert.equal(tracker.claimWrite('', 'q=test'), true);
		assert.equal(tracker.acceptURL(''), true);
	});

	it('accepts its own write when no newer edit replaced it', () => {
		const { tracker } = trackerAt();
		tracker.intend('q=test');
		tracker.claimWrite('q=test', '');
		assert.equal(tracker.acceptURL('q=test'), true);
	});

	it('takes each landing write in order when the router keeps them all', () => {
		const { tracker } = trackerAt();
		for (const search of ['q=te', 'q=test', 'q=te']) {
			tracker.intend(search);
			tracker.claimWrite(search, '');
		}
		assert.equal(tracker.acceptURL('q=te'), true);
		assert.equal(tracker.acceptURL('q=test'), false);
		assert.equal(tracker.acceptURL('q=te'), true);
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
		assert.equal(tracker.acceptURL('q=x'), true);
		// A link to ?q=test is now a navigation of the user's.
		assert.equal(tracker.acceptURL('q=test'), true);
	});

	it('treats a URL it did not write as the user navigating, which overtakes its writes', () => {
		const { tracker } = trackerAt();
		tracker.intend('q=test');
		tracker.claimWrite('q=test', '');
		assert.equal(tracker.acceptURL('tags=open-source'), true);
		assert.equal(tracker.acceptURL('q=test'), true);
	});

	it('takes a back/forward or a link to a URL equal to a dropped write as the user navigating', () => {
		const { tracker } = trackerAt();
		tracker.intend('q=test');
		tracker.claimWrite('q=test', '');
		tracker.intend('');
		tracker.claimWrite('', '');
		// The router dropped ?q=test and `/` changed nothing; then the user goes Back to a
		// same-path ?q=test history entry, or follows a link to it.
		tracker.forgetWrites();
		assert.equal(tracker.acceptURL('q=test'), true);
	});

	it('forgets a write that never showed up after the TTL', () => {
		const { tracker, advance } = trackerAt();
		tracker.intend('q=test');
		tracker.claimWrite('q=test', '');
		tracker.intend('');
		tracker.claimWrite('', '');
		advance(FILTER_URL_WRITE_TTL_MS + 1);
		assert.equal(tracker.acceptURL('q=test'), true);
		assert.equal(tracker.claimWrite('', ''), false);
	});
});

describe('isSameTabLinkClick', () => {
	const ORIGIN = 'https://demo.example.com';
	/** A click on a child of `<a href={href} {...attributes}>`. */
	const clickOnLink = (href: string, attributes: Record<string, string> = {}, keys: Partial<LinkClick> = {}) => {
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
	};

	it('is true for a plain click on a same-origin link, also on an element inside it', () => {
		assert.equal(isSameTabLinkClick(clickOnLink('/?q=test'), ORIGIN), true);
		assert.equal(isSameTabLinkClick(clickOnLink('/tags/x', { target: '_self' }), ORIGIN), true);
	});

	it('is false for clicks that open another tab, download or leave the site', () => {
		assert.equal(isSameTabLinkClick(clickOnLink('/?q=test', {}, { ctrlKey: true }), ORIGIN), false);
		assert.equal(isSameTabLinkClick(clickOnLink('/?q=test', {}, { metaKey: true }), ORIGIN), false);
		assert.equal(isSameTabLinkClick(clickOnLink('/?q=test', {}, { shiftKey: true }), ORIGIN), false);
		assert.equal(isSameTabLinkClick(clickOnLink('/?q=test', {}, { altKey: true }), ORIGIN), false);
		assert.equal(isSameTabLinkClick(clickOnLink('/?q=test', {}, { button: 1 }), ORIGIN), false);
		assert.equal(isSameTabLinkClick(clickOnLink('/?q=test', { target: '_blank' }), ORIGIN), false);
		assert.equal(isSameTabLinkClick(clickOnLink('/file.csv', { download: '' }), ORIGIN), false);
		assert.equal(isSameTabLinkClick(clickOnLink('https://other.example.com/?q=test'), ORIGIN), false);
	});

	it('is false for a click outside any link', () => {
		const click = { ...clickOnLink('/'), target: { closest: () => null } as unknown as EventTarget };
		assert.equal(isSameTabLinkClick(click, ORIGIN), false);
		assert.equal(isSameTabLinkClick({ ...clickOnLink('/'), target: null }, ORIGIN), false);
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

	it('forgets pending writes on back/forward and on a link click, before the link handles it', () => {
		assert.ok(hook.includes('const forget = () => getTracker().forgetWrites();'));
		assert.ok(hook.includes("window.addEventListener('popstate', forget);"));
		assert.ok(hook.includes('if (isSameTabLinkClick(event, window.location.origin)) forget();'));
		assert.ok(hook.includes("document.addEventListener('click', onClick, true);"), 'capture phase');
		assert.ok(hook.includes("window.removeEventListener('popstate', forget);"));
		assert.ok(hook.includes("document.removeEventListener('click', onClick, true);"));
	});

	it('asks the tracker before copying a URL into the filter state', () => {
		const check = parser.indexOf('if (!acceptURLChange(searchParams.toString()))');
		assert.ok(check > -1);
		assert.ok(check < parser.indexOf('setSearchTerm(trimmedQuery)'));
		assert.ok(check < parser.indexOf('setSelectedTags(urlTags)'));
	});
});
