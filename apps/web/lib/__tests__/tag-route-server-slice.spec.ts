import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';

import type { ItemData } from '@/lib/content';

import { tagListingPage } from '../tag-listing-page';
import { buildListingPageUrl } from '../utils/listing-page-url';
import { isCachedListingTwinPath } from '../utils/cached-listing-twin-path';
import {
	buildFilterSearch,
	createFilterURLWriteTracker,
	filterEditTarget,
	filterEditWritesURL,
	isTagListingPath,
	shownFilterSearch,
	tagListingSegment
} from '../utils/filter-url-writes';
import type { FilterState } from '../utils/url-filter-sync';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * `/tags/<id>` (`app/[locale]/tags/[tag]/page.tsx`) shipped the whole catalogue (3,294 items,
 * 3.1 MB of HTML on the demo content, 2026-12-13) and narrowed it to the tag in the browser. It now
 * ships page 1 of the tag's listing, built like `/tags/<id>/<n>` builds its pages
 * (`tagListingPage`), and infinite scroll asks `/api/items/listing?tag=<id>` for the next ones.
 * Its search, sort and category filter used to run in the browser over the catalogue; they now
 * write the URL (`/tags/<id>?sort=name-asc`), which the route reads, as on `/` and discover.
 *
 * The API route is loaded with `next/server`, `@/lib/content` (a 90-item catalogue) and
 * `@/lib/utils/settings` (the site's default sort) replaced. Expected pages are worked out from the
 * fixture's indexes.
 */
type Handler = (request: unknown) => Promise<Response>;
type Listing = { items: { slug: string }[]; total: number; page: number; perPage: number };

const COUNT = 90;
const slugOf = (i: number) => `item-${String(i).padStart(2, '0')}`;

/**
 * Item `i`: category `alpha` when `i` is even, else `beta`; tag `red` when `i % 3 === 0` (30 items,
 * three pages), and `blue` when `i % 5 === 0`. Names run backwards (`item-00` is `Name 89`), so
 * Name A-Z is the reverse of the content order, which is the popularity order the server keeps.
 * `item-03` names `searchme` in its description.
 */
const CATALOGUE: Record<string, unknown>[] = Array.from({ length: COUNT }, (_, i) => ({
	slug: slugOf(i),
	name: `Name ${String(COUNT - 1 - i).padStart(2, '0')}`,
	description: i === 3 ? 'searchme' : '',
	featured: false,
	category: [i % 2 === 0 ? { id: 'alpha', name: 'Alpha' } : { id: 'beta', name: 'Beta' }],
	tags: [
		...(i % 3 === 0 ? [{ id: 'red', name: 'Red' }] : []),
		...(i % 5 === 0 ? [{ id: 'blue', name: 'Blue' }] : [])
	],
	// Newest first, as `getCachedItems` returns them: also the popularity order without any counts.
	updatedAt: new Date(Date.UTC(2026, 10, 28, 10) - i * 24 * 60 * 60 * 1000).toISOString()
}));

const isRed = (i: number) => i % 3 === 0;
const isAlpha = (i: number) => i % 2 === 0;
/** The tag's own items, in content order, as both tag routes hand them over. */
const RED_ITEMS = CATALOGUE.filter((_, i) => isRed(i)) as unknown as ItemData[];

let defaultSort = 'popularity';

class StubNextResponse extends Response {
	static json(body: unknown, init?: ResponseInit) {
		const headers = new Headers(init?.headers);
		headers.set('content-type', 'application/json');
		return new StubNextResponse(JSON.stringify(body), { ...init, headers });
	}
}

let indexOffline = false;
async function unavailableIndex(): Promise<never> {
	throw new Error('test index unavailable\nparams: 40.4168,-3.7038');
}

const routeStubs: Record<string, unknown> = {
	'server-only': {},
	'next/server': { NextResponse: StubNextResponse, NextRequest: Request },
	'@/lib/content': {
		getCachedItems: async () => ({
			items: CATALOGUE,
			categories: [],
			tags: [],
			collections: [],
			total: CATALOGUE.length
		})
	},
	'@/lib/utils/settings': { getListingDefaultSort: () => defaultSort, getLocationEnabled: () => true },
	'@/lib/services/location/location-index.service': {
		getLocationIndexService: () => indexOffline ? {
			queryByCity: unavailableIndex,
			queryByCountry: unavailableIndex,
			queryByRadius: unavailableIndex
		} : ({
			queryByCity: async (city: string) => city === 'Madrid' ? [slugOf(87)] : [],
			queryByCountry: async () => RED_ITEMS.slice(12).map((item) => item.slug),
			queryByRadius: async () => RED_ITEMS.map((item, index) => ({ itemSlug: item.slug, distanceKm: 30 - index }))
		})
	}
};

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(routeStubs, request)) return routeStubs[request];
	return originalLoad.call(this, request, ...rest);
};
const { listingLocation } = require('../listing-location.server') as typeof import('../listing-location.server');
const listingRoute = require('../../app/api/items/listing/route') as { GET: Handler };
loader._load = originalLoad;

/** What the browser fetches: `useServerInfiniteLoading` appends the listing's locale. */
async function fetchPage(url: string): Promise<Listing> {
	const nextUrl = new URL(`${url}&lang=en`, 'http://localhost');
	const response = await listingRoute.GET({ url: nextUrl.toString(), nextUrl });
	assert.equal(response.status, 200, url);
	return (await response.json()) as Listing;
}

/** Item indexes that pass `keep`, in `order`, cut to 12-item page `page`. */
function expectedPage(keep: (i: number) => boolean, page: number, order: 'content' | 'name-asc' | 'name-desc') {
	const indexes = Array.from({ length: COUNT }, (_, i) => i).filter(keep);
	// Names run backwards, so Name A-Z is descending index order and Name Z-A the content order.
	if (order === 'name-asc') indexes.reverse();
	return { slugs: indexes.slice((page - 1) * 12, page * 12).map(slugOf), total: indexes.length };
}

const slugs = (items: { slug: string }[]) => items.map((item) => item.slug);

beforeEach(() => {
	indexOffline = false;
	defaultSort = 'popularity';
});

describe('location on a paged tag', () => {
	it('keeps pages usable during an outage without caching the fallback', async () => {
		indexOffline = true;
		for (const search of ['city=Madrid', 'country=ES', 'near_lat=40&near_lng=-3&radius=50']) {
			const query = Object.fromEntries(new URLSearchParams(search));
			const page = tagListingPage(RED_ITEMS, query, 2, 'popularity', await listingLocation(query));
			assert.equal(page.total, RED_ITEMS.length);
			const nextUrl = new URL(buildListingPageUrl(search, 2, { tag: 'red' }), 'http://localhost');
			const response = await listingRoute.GET({ url: nextUrl.toString(), nextUrl });
			assert.equal(response.status, 200);
			assert.equal(response.headers.get('cache-control'), 'private, no-store');
			const body = (await response.json()) as Listing;
			assert.equal(body.total, RED_ITEMS.length);
			assert.deepEqual(slugs(body.items), slugs(RED_ITEMS.slice(12, 24)));
			assert.deepEqual(slugs(page.items), slugs(body.items));
		}
	});

	it('logs a failed lookup without the coordinates of the visitor', async (t) => {
		indexOffline = true;
		const log = t.mock.method(console, 'error', () => {});
		await listingLocation(new URLSearchParams('near_lat=40.4168&near_lng=-3.7038&radius=50'));
		assert.equal(log.mock.callCount(), 1);
		const line = log.mock.calls[0].arguments.join(' ');
		assert.match(line, /test index unavailable/);
		assert.doesNotMatch(line, /40\.4168|3\.7038/);
	});

	it('preserves empty matches and rejects invalid coordinates even during an outage', async () => {
		const empty = await fetchPage(buildListingPageUrl('city=Unknown', 1, { tag: 'red' }));
		assert.equal(empty.total, 0);
		assert.deepEqual(empty.items, []);
		indexOffline = true;
		const invalid = await fetchPage(buildListingPageUrl('near_lat=91&near_lng=-3', 1, { tag: 'red' }));
		assert.equal(invalid.total, 0);
	});

	it('finds a city whose first match comes after the normal first page', async () => {
		const query = { city: ['Madrid', 'ignored'] };
		const page = tagListingPage(RED_ITEMS, query, 1, 'popularity', await listingLocation(query));
		assert.equal(page.total, 1);
		assert.deepEqual(slugs(page.items), [slugOf(87)]);
		const body = await fetchPage(buildListingPageUrl('city=Madrid&city=ignored', 1, { tag: 'red' }));
		assert.deepEqual(slugs(body.items), slugs(page.items));
	});

	it('counts only matches and appends the same country pages as the server', async () => {
		const query = { country: 'ES' };
		const page = tagListingPage(RED_ITEMS, query, 2, 'popularity', await listingLocation(query));
		const body = await fetchPage(buildListingPageUrl('country=ES', 2, { tag: 'red' }));
		assert.equal(page.total, 18);
		assert.equal(body.total, 18);
		assert.deepEqual(slugs(body.items), slugs(RED_ITEMS.slice(24)));
		assert.deepEqual(slugs(page.items), slugs(body.items));
	});

	it('orders near-me matches across page boundaries and rejects out-of-range coordinates', async () => {
		const query = { near_lat: '40', near_lng: '-3', radius: '50' };
		const page = tagListingPage(RED_ITEMS, query, 2, 'popularity', await listingLocation(query));
		const body = await fetchPage(buildListingPageUrl('near_lat=40&near_lng=-3&radius=50', 2, { tag: 'red' }));
		assert.deepEqual(slugs(body.items), slugs([...RED_ITEMS].reverse().slice(12, 24)));
		assert.deepEqual(slugs(page.items), slugs(body.items));
		const invalid = await fetchPage(buildListingPageUrl('near_lat=91&near_lng=-3', 1, { tag: 'red' }));
		assert.equal(invalid.total, 0);
	});
});

describe('tagListingPage: one page of a tag, as /tags/<id> and /tags/<id>/<n> ship it', () => {
	it('page 1 is the first 12 of the tag, not the tag whole', () => {
		const page = tagListingPage(RED_ITEMS, {}, 1, 'popularity');
		const expected = expectedPage(isRed, 1, 'content');
		assert.equal(page.items.length, 12);
		assert.deepEqual(slugs(page.items), expected.slugs);
		assert.equal(page.total, 30);
		assert.equal(page.page, 1);
		assert.equal(page.start, 0);
	});

	it('pages 2 and 3 follow, the last one short', () => {
		for (const n of [2, 3]) {
			const page = tagListingPage(RED_ITEMS, {}, n, 'popularity');
			assert.deepEqual(slugs(page.items), expectedPage(isRed, n, 'content').slugs, `page ${n}`);
			assert.equal(page.start, (n - 1) * 12);
		}
		assert.equal(tagListingPage(RED_ITEMS, {}, 3, 'popularity').items.length, 6);
		assert.equal(tagListingPage(RED_ITEMS, {}, '2', 'popularity').page, 2);
	});

	it('sorts by the query, else by the site default', () => {
		assert.deepEqual(
			slugs(tagListingPage(RED_ITEMS, { sort: 'name-asc' }, 1, 'popularity').items),
			expectedPage(isRed, 1, 'name-asc').slugs
		);
		assert.deepEqual(
			slugs(tagListingPage(RED_ITEMS, {}, 1, 'name-asc').items),
			expectedPage(isRed, 1, 'name-asc').slugs
		);
		// `?sort=popularity` on a name-asc site keeps the content order.
		assert.deepEqual(
			slugs(tagListingPage(RED_ITEMS, { sort: 'popularity' }, 1, 'name-asc').items),
			expectedPage(isRed, 1, 'content').slugs
		);
	});

	it('narrows by the search and the categories, and counts what is left', () => {
		const beta = tagListingPage(RED_ITEMS, { categories: 'beta', sort: 'name-desc' }, 1, 'popularity');
		const expected = expectedPage((i) => isRed(i) && !isAlpha(i), 1, 'name-desc');
		assert.deepEqual(slugs(beta.items), expected.slugs);
		assert.equal(beta.total, expected.total);

		const search = tagListingPage(RED_ITEMS, { q: 'searchme' }, 1, 'popularity');
		assert.deepEqual(slugs(search.items), ['item-03']);
		assert.equal(search.total, 1);

		const none = tagListingPage(RED_ITEMS, { q: 'nothing-matches' }, 1, 'popularity');
		assert.deepEqual(none.items, []);
		assert.equal(none.total, 0);
	});

	it('reads the first value of a key given twice, as discover does (a list answered HTTP 500)', () => {
		const repeated = tagListingPage(
			RED_ITEMS,
			{ categories: ['beta', 'alpha'], sort: ['name-desc', 'name-asc'], q: ['searchme', 'x'] },
			1,
			'popularity'
		);
		assert.deepEqual(slugs(repeated.items), ['item-03']);
		const byCategory = tagListingPage(
			RED_ITEMS,
			{ categories: ['beta', 'alpha'], sort: ['name-desc'] },
			1,
			'popularity'
		);
		assert.deepEqual(slugs(byCategory.items), expectedPage((i) => isRed(i) && !isAlpha(i), 1, 'name-desc').slugs);
	});
});

describe('/tags/red: page 1 from the route, the next ones from /api/items/listing?tag=red', () => {
	it('infinite scroll continues where the server slice stops, each item once, in order', async () => {
		for (const [sort, search] of [
			['popularity', ''],
			['name-asc', ''],
			['popularity', '?sort=name-desc'],
			['popularity', '?categories=beta&sort=name-asc']
		] as const) {
			defaultSort = sort;
			const query = Object.fromEntries(new URLSearchParams(search));
			const first = tagListingPage(RED_ITEMS, query, 1, sort);
			const shown = slugs(first.items);
			for (let page = 2; shown.length < first.total; page++) {
				const body = await fetchPage(buildListingPageUrl(search, page, { tag: 'red' }));
				assert.equal(body.total, first.total, `${sort} ${search} page ${page}`);
				assert.deepEqual(
					slugs(body.items),
					slugs(tagListingPage(RED_ITEMS, query, page, sort).items),
					`${sort} ${search} page ${page}`
				);
				shown.push(...slugs(body.items));
			}
			assert.equal(new Set(shown).size, shown.length, `${sort} ${search}: no item twice`);
			assert.equal(shown.length, first.total, `${sort} ${search}: every item`);
		}
	});
});

describe("a filter edit on a tag's listing writes its URL", () => {
	const filters: FilterState = { tags: ['gtd'], categories: [], sort: 'name-asc' };

	it('knows a tag listing by its path, with or without a locale', () => {
		for (const path of ['/tags/gtd', '/tags/gtd/', '/tags/gtd/2', '/fr/tags/gtd', '/zh/tags/Open%20Source/3']) {
			assert.equal(isTagListingPath(path), true, path);
		}
		for (const path of [
			'/',
			'/tags',
			'/tags/paging/2',
			'/fr/tags/paging',
			'/tags/tag/a/b',
			'/categories/x',
			'/tags/a/2/3'
		]) {
			assert.equal(isTagListingPath(path), false, path);
			assert.equal(tagListingSegment(path), null, path);
		}
	});

	it('reads the tag segment of every page of a tag listing, still encoded', () => {
		// `FilterURLParser` reads it on `/tags/<id>/<n>` too: without it the tag dropped out of the
		// filter state there, and that edit opened the main listing (`/tags/gtd/2?sort=x` → `/?sort=x`).
		assert.equal(tagListingSegment('/tags/gtd'), 'gtd');
		assert.equal(tagListingSegment('/tags/gtd/2'), 'gtd');
		assert.equal(tagListingSegment('/fr/tags/Open%20Source/3/'), 'Open%20Source');
	});

	it("stays on the tag's page without its tag while that tag is the selection", () => {
		const at = (path: string, f = filters, sort = 'popularity', pathTag: string | null = 'gtd') =>
			filterEditTarget(f, sort, path, pathTag);
		assert.deepEqual(at('/tags/gtd'), { pathname: '/tags/gtd', search: 'sort=name-asc', leaves: false });
		assert.deepEqual(at('/tags/gtd/'), { pathname: '/tags/gtd/', search: 'sort=name-asc', leaves: false });
		assert.deepEqual(at('/tags/gtd', { ...filters, categories: ['pm'], q: 'x' }, 'name-asc'), {
			pathname: '/tags/gtd',
			search: 'categories=pm&q=x',
			leaves: false
		});
		// The site's default sort is left out as everywhere: a plain `/tags/<id>` is the cached twin.
		assert.deepEqual(at('/tags/gtd', filters, 'name-asc'), { pathname: '/tags/gtd', search: '', leaves: false });
		// Reached by display name or another case: the state holds the id (layout) or the segment (parser).
		const openSource = { ...filters, tags: ['open-source'] };
		assert.equal(
			at('/tags/Open%20Source/2', openSource, 'popularity', 'open-source').pathname,
			'/tags/Open%20Source'
		);
		const bySegment = { ...filters, tags: ['Open Source'] };
		assert.equal(at('/tags/Open%20Source', bySegment, 'popularity', 'open-source').pathname, '/tags/Open%20Source');
		assert.equal(at('/tags/GTD', filters).pathname, '/tags/GTD');
		assert.equal(at('/tags/gtd', filters, 'popularity', null).pathname, '/tags/gtd', 'the path segment alone');
		// A malformed segment does not throw: it is compared as given.
		assert.equal(
			at('/tags/%E0%A4%A', { ...filters, tags: ['%E0%A4%A'] }, 'popularity', null).pathname,
			'/tags/%E0%A4%A'
		);
		assert.equal(at('/tags/%E0%A4%A', filters, 'popularity', null).pathname, '/');
	});

	it('goes from a later page of the tag to its first page: the server slices the page the path names', () => {
		// On `/tags/gtd/3`, a search with 8 matches showed an empty page 3.
		const at = (path: string) => filterEditTarget({ ...filters, q: 'x' }, 'popularity', path, 'gtd');
		assert.deepEqual(at('/tags/gtd/3'), { pathname: '/tags/gtd', search: 'q=x&sort=name-asc', leaves: false });
		assert.deepEqual(at('/fr/tags/gtd/2/'), {
			pathname: '/fr/tags/gtd',
			search: 'q=x&sort=name-asc',
			leaves: false
		});
		// The segment stays as the address bar spells it.
		assert.equal(at('/tags/Open%20Source/2').pathname, '/tags/Open%20Source');
	});

	it('reads the filters a later page shows by value: key order, other keys and the default sort do not count', () => {
		// FilterURLParser copies `/tags/gtd/2?sort=name-desc&q=task` into the state, which schedules
		// a write: it must find the URL already showing it, or page 2 opens page 1.
		const edit = filterEditTarget(
			{ tags: ['gtd'], categories: [], q: 'task', sort: 'name-desc' },
			'popularity',
			'/tags/gtd/2',
			'gtd'
		);
		for (const shown of [
			'sort=name-desc&q=task',
			'q=task&utm_source=x&sort=name-desc',
			'tags=gtd&q=task&sort=name-desc'
		]) {
			assert.equal(shownFilterSearch(shown, 'popularity'), edit.search, shown);
		}
		assert.equal(shownFilterSearch('sort=popularity', 'popularity'), '');
		assert.equal(shownFilterSearch('sort=popularity', 'name-asc'), 'sort=popularity');
		assert.equal(shownFilterSearch('categories=a&categories=b&q=x', 'popularity'), 'categories=a&q=x');
		assert.equal(shownFilterSearch('', 'popularity'), '');
		// As FilterURLParser reads them: the search trimmed, categories slugified, an unknown sort ignored.
		assert.equal(shownFilterSearch('q=%20task%20&sort=name-desc', 'popularity'), edit.search);
		assert.equal(
			shownFilterSearch('categories=Project%20Management', 'popularity'),
			buildFilterSearch({ tags: [], categories: ['project-management'] }, 'popularity')
		);
		assert.equal(shownFilterSearch('sort=bogus&q=task', 'popularity'), 'q=task');
		assert.equal(shownFilterSearch('q=%20%20', 'popularity'), '');
	});

	it('keeps a clear made while the first page loads ahead of the search it clears', () => {
		// On `/tags/gtd/2`: type "x" (writes `/tags/gtd?q=x`), then clear the box before it lands.
		const clearBeforeLanding = createFilterURLWriteTracker(() => 0);
		clearBeforeLanding.intend('q=x');
		assert.equal(clearBeforeLanding.claimWrite('q=x', shownFilterSearch('')), true);
		clearBeforeLanding.intend('');
		// The address bar still shows page 2 without a search, as the clear wants: still written.
		assert.equal(clearBeforeLanding.claimWrite('', shownFilterSearch('')), true);
		assert.equal(clearBeforeLanding.acceptURL('q=x', '/tags/gtd'), false, 'not copied back');
		assert.equal(clearBeforeLanding.acceptURL('', '/tags/gtd'), true);

		// The search lands before the clear's debounce: the clear is written on the first page.
		const searchLandsFirst = createFilterURLWriteTracker(() => 0);
		searchLandsFirst.intend('q=x');
		assert.equal(searchLandsFirst.claimWrite('q=x', ''), true);
		searchLandsFirst.intend('');
		assert.equal(searchLandsFirst.acceptURL('q=x', '/tags/gtd'), false, 'not copied back');
		assert.equal(searchLandsFirst.claimWrite('', 'q=x'), true);
	});

	it('opens the main listing for a selection that reaches outside the tag', () => {
		const at = (path: string, tags: string[]) => filterEditTarget({ ...filters, tags }, 'popularity', path, 'gtd');
		assert.deepEqual(at('/tags/gtd', ['gtd', 'free']), {
			pathname: '/',
			search: 'tags=gtd%2Cfree&sort=name-asc',
			leaves: true
		});
		assert.deepEqual(at('/tags/gtd/3', ['free']), {
			pathname: '/',
			search: 'tags=free&sort=name-asc',
			leaves: true
		});
		// The path's tag removed, or every filter cleared: the whole catalogue, in the page's locale.
		assert.deepEqual(at('/fr/tags/gtd', []), { pathname: '/fr', search: 'sort=name-asc', leaves: true });
		assert.deepEqual(filterEditTarget({ tags: [], categories: [] }, 'popularity', '/de/tags/gtd/2', 'gtd'), {
			pathname: '/de',
			search: '',
			leaves: true
		});
	});

	it('every other listing keeps its path and the full query', () => {
		// (A category's listing, `/categories/pm`, leaves its own category out: category-filter-url-writes.spec.ts.)
		for (const path of ['/', '/discover/2', '/tags', '/fr/tags/paging/2', '/categories/category/pm']) {
			assert.deepEqual(filterEditTarget(filters, 'popularity', path, 'gtd'), {
				pathname: path,
				search: buildFilterSearch(filters, 'popularity'),
				leaves: false
			});
		}
		assert.equal(buildFilterSearch(filters, 'popularity'), 'tags=gtd&sort=name-asc');
	});

	it("writes on a tag listing (and a category's), not on the alias routes below them", () => {
		for (const path of ['/', '/discover/2', '/tags', '/tags/gtd', '/tags/gtd/3', '/de/tags/gtd', '/categories/pm']) {
			assert.equal(filterEditWritesURL(path), true, path);
		}
		for (const path of ['/categories/category/a/b', '/categories/category/a', '/tags/tag/a', '/tags/paging/2']) {
			assert.equal(filterEditWritesURL(path), false, path);
		}
	});
});

describe('wiring', () => {
	const web = (file: string) => readFileSync(join(__dirname, '..', '..', file), 'utf8');
	const flat = (file: string) => web(file).replace(/\s+/g, ' ');

	it('/tags/<id> ships page 1 of the tag, read from its query string, not the catalogue', () => {
		const page = flat('app/[locale]/tags/[tag]/page.tsx');
		assert.ok(page.includes('searchParams: Promise<TagListingQuery>;'));
		assert.ok(page.includes('const tagItems = filterItems(items, { selectedTags: [matchedTag.id] });'));
		assert.ok(
			page.includes('tagListingPage( await withActivity(tagItems, sp.sort), sp, 1, getListingDefaultSort(), await listingLocation(sp) );'),
			'page 1, as /tags/<id>/1 builds it'
		);
		assert.ok(page.includes('items={pageItems} total={total} start={start} page={page}'));
		assert.ok(
			page.includes(
				'basePath={`/tags/${encodeURIComponent(matchedTag.id)}`} initialTag={matchedTag.id} search={toSearchString(sp)}'
			)
		);
		assert.ok(page.includes('filterScopeInLayout'));
		assert.doesNotMatch(page, /items=\{items\}/);
		assert.doesNotMatch(page, /basePath = `\/`/);
		// Read per request: no static params here (the cached twin has them).
		assert.doesNotMatch(page, /generateStaticParams/);
	});

	it('/tags/<id>/<n> builds its pages the same way', () => {
		const page = flat('app/[locale]/(listing)/tags/[...tag]/page.tsx');
		assert.ok(page.includes('tagListingPage( await withActivity(allItems, sp.sort), sp, listing.page, getListingDefaultSort(), await listingLocation(sp) );'));
		// Its page links encode the tag id too: `/tags/a%2Fb/3`, not `/tags/a/b/3`.
		assert.ok(page.includes('basePath={`/tags/${encodeURIComponent(tag)}`}'));
		assert.doesNotMatch(page, /sortItems\(/);
	});

	it('the cached twin renders the route without a query, under the shared filter scope', () => {
		const twin = flat('app/[locale]/tags/[tag]/cached/page.tsx');
		assert.ok(twin.includes("import TagListing, { generateMetadata as generateTagMetadata } from '../page';"));
		assert.ok(twin.includes('return TagListing({ params, searchParams: Promise.resolve({}) });'));
		assert.ok(twin.includes('return generateTagMetadata({ params });'));
		const layout = flat('app/[locale]/tags/[tag]/layout.tsx');
		assert.ok(layout.includes('<ListingFilterScope key={tag} initialTag={matchedTag?.id ?? null}>'));
		assert.doesNotMatch(layout, /searchParams[,:}]/, 'a layout reading the query would make the twin per request');
	});

	it('plain /tags/<id> goes to the twin; /tags/<id>/<n> and filtered URLs do not', () => {
		const config = flat('next.config.ts');
		assert.ok(config.includes("const tagFilters = ['q', 'sort', 'categories', 'city', 'country', 'near_lat', 'near_lng', 'radius'].map(query);"));
		assert.ok(
			config.includes(
				"source: `/:locale(${localeGroup})/tags/:tag((?!tag$)[^/]+)`, missing: tagFilters, destination: '/:locale/tags/:tag/cached'"
			)
		);
		// The .md mirror of a tag is matched first.
		assert.ok(config.indexOf("destination: '/:locale/tags/:tag/md'") < config.indexOf('...cachedListings'));
	});

	it('bypasses the cached tag page when location is the only filter', () => {
		const keys = /const tagFilters = \[([^\]]+)\]\.map\(query\)/.exec(web('next.config.ts'))?.[1];
		assert.ok(keys);
		const missing = Array.from(keys.matchAll(/'([^']+)'/g), ([, key]) => ({ type: 'query' as const, key }));
		const { matchHas } = Module.createRequire(__filename)('next/dist/shared/lib/router/utils/prepare-destination') as
			typeof import('next/dist/shared/lib/router/utils/prepare-destination');
		const matches = (url: string) => {
			const query = Object.fromEntries(new URL(url, 'http://localhost').searchParams);
			return matchHas({ headers: {} } as Parameters<typeof matchHas>[0], query, [], missing);
		};
		assert.ok(matches('/en/tags/red'));
		for (const search of ['city=Madrid', 'country=ES', 'near_lat=40&near_lng=-3&radius=50']) {
			assert.equal(matches('/en/tags/red?' + search), false);
		}
	});

	it('the twin rewrite leaves a tag whose id is `tag` to the dynamic route', () => {
		// Next matches `source` with path-to-regexp; `/tags/tag/cached` is the alias route `tags/tag/[...tags]`.
		const source = /source: `(\/:locale\(\$\{localeGroup\}\)\/tags\/:tag[^`]*)`,\s*missing: tagFilters/.exec(
			web('next.config.ts')
		)?.[1];
		assert.ok(source, 'the tag twin rule');
		const { pathToRegexp } = Module.createRequire(__filename)('next/dist/compiled/path-to-regexp') as {
			pathToRegexp: (path: string) => RegExp;
		};
		const rule = pathToRegexp(source.replace('${localeGroup}', 'en|fr'));
		for (const path of [
			'/en/tags/gtd',
			'/fr/tags/Open%20Source',
			'/en/tags/tags',
			'/en/tags/tagx',
			'/en/tags/my-tag'
		]) {
			assert.ok(rule.test(path), path);
		}
		for (const path of ['/en/tags/tag', '/en/tags/gtd/2', '/de/tags/gtd']) {
			assert.ok(!rule.test(path), path);
		}
	});

	it('the proxy answers the twin paths with 404, dotted tag ids included, and leaves the alias route alone', () => {
		for (const path of [
			'/tags/gtd/cached',
			'/tags/gtd/cached/',
			'/tags/node.js/cached',
			'/tags/Open%20Source/cached'
		]) {
			assert.equal(isCachedListingTwinPath(path), true, path);
		}
		assert.equal(isCachedListingTwinPath('/discover/1/cached'), true);
		assert.equal(isCachedListingTwinPath('/categories/pm/cached/1'), true);
		// `tags/tag/[...tags]` serves `/tags/tag/cached` as page 1 of the tag `cached`.
		for (const path of ['/tags/tag/cached', '/tags/gtd', '/tags/gtd/2', '/tags/cached', '/tags/gtd/cached/2']) {
			assert.equal(isCachedListingTwinPath(path), false, path);
		}
		const proxy = flat('proxy.ts');
		assert.ok(proxy.includes("import { isCachedListingTwinPath } from '@/lib/utils/cached-listing-twin-path';"));
		assert.doesNotMatch(proxy, /function isCachedListingTwinPath/);
		// The page matcher skips any path with a dot; these entries let `/tags/node.js/cached` in.
		assert.ok(proxy.includes("'/tags/:tag/cached', '/:locale/tags/:tag/cached',"));
	});

	it("the parser selects the tag id the route resolved, not the path's display name", () => {
		const parser = flat('components/filters/filter-url-parser.tsx');
		assert.ok(parser.includes('const tag = pathTag ?? decodeURIComponent(tagSegment);'));
		const state = flat('components/filters/hooks/use-filter-state.ts');
		assert.ok(state.includes('acceptURLChange, pathTag: initialTag ?? null, pathCategory: initialCategory ?? null, }), ['));
		// Both tag routes give their scope the resolved id.
		assert.ok(flat('app/[locale]/tags/[tag]/layout.tsx').includes('initialTag={matchedTag?.id ?? null}'));
		assert.ok(
			flat('app/[locale]/(listing)/tags/[...tag]/page.tsx').includes(
				'return { ...result, tag: matchedTag.id, matchedTag, page };'
			)
		);
	});

	it('infinite scroll drops a page that answers after the listing changed', () => {
		const infinite = flat('components/shared-card/hooks/use-server-infinite-loading.ts');
		assert.ok(infinite.includes('useEffect(() => { generation.current += 1; movedUp.current = 0; setRereadPending(false); setExtraItems([]);'));
		assert.ok(infinite.includes('const requestGeneration = generation.current;'));
		assert.ok(
			infinite.includes(
				'const items = nextPage <= totalPages ? await fetchPage(nextPage) : []; if (requestGeneration !== generation.current) return;'
			)
		);
		assert.ok(infinite.includes('} catch (err) { if (requestGeneration !== generation.current) return; setError('));
	});

	it('the URL sync writes on a tag listing without its tag, and the parser keeps the path tag', () => {
		const sync = flat('components/filters/hooks/use-filter-url-sync.ts');
		assert.ok(
			sync.includes('const target = filterEditTarget(filters, defaultSort, editPath, pathTag, pathCategory);')
		);
		assert.ok(
			sync.includes(
				'if (!tracker.claimWrite(search, shownFilterSearch(window.location.search, defaultSort))) return; router.replace(url, { scroll: false });'
			)
		);
		assert.ok(sync.includes('if (!tracker.claimLeave(search)) return; router.push(url); return; }'));
		// An edit made while that push loads skips its debounce, or the push lands first and drops it.
		assert.ok(sync.includes('if (immediate || tracker.leaving()) { update(); } else {'));
		assert.ok(
			sync.includes('if (currentPath !== editPath && (target.leaves || currentPath !== target.pathname)) return;')
		);
		assert.ok(sync.includes('[debounceMs, defaultSort, pathTag, pathCategory, router]'));
		assert.ok(flat('components/filters/hooks/use-filter-state.ts').includes('pathTag: initialTag,'));
		assert.ok(sync.includes('if (!filterEditWritesURL(currentPath)) return;'));
		assert.doesNotMatch(sync, /\/\\\/\(categories\|tags\)\\\/\[\^\/\]\+\/\.test\(currentPath\)/);
		const parser = flat('components/filters/filter-url-parser.tsx');
		assert.ok(parser.includes('const tagSegment = tagListingSegment(pathname);'), 'on /tags/<id>/<n> too');
		assert.ok(parser.includes('if (!tagsParam && tagSegment !== null) {'));
		assert.ok(parser.includes('const tag = pathTag ?? decodeURIComponent(tagSegment);'));
		assert.ok(parser.includes('} else if (categorySegment !== null) {'));
	});
});
