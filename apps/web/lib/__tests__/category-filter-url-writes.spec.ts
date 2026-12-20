import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import Module from 'node:module';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';

import type { ItemData } from '@/lib/content';

import { categoryListingPage, type CategoryListingQuery } from '../category-listing-page';
import { isCachedListingTwinPath } from '../utils/cached-listing-twin-path';
import {
	buildFilterSearch,
	categoryListingSegment,
	createFilterURLWriteTracker,
	filterEditTarget,
	filterEditWritesURL,
	isCategoryListingPath,
	isTagListingPath,
	nearMeRadius,
	shownFilterSearch
} from '../utils/filter-url-writes';
import { listingPageHref } from '../utils/listing-page-href';
import { buildListingPageUrl } from '../utils/listing-page-url';
import type { FilterState } from '../utils/url-filter-sync';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * `/categories/<id>` (`app/[locale]/categories/[category]/page.tsx`) filters, sorts and slices its
 * category by `q`, `sort`, `tags` and `page` on the server (Spec 020), but its search, sort and tag
 * edits wrote nothing to the URL (`filterEditWritesURL` returned false for category pages). They
 * narrowed only the 12 items the page shipped, while the page bar (`?page=<n>`) counted the
 * category's unfiltered pages and infinite scroll appended them (CodeRabbit on PR #1326). They now
 * write the URL without the path's own category (`/categories/alpha?tags=red`), as a tag's listing
 * does since PR #1324, so the bar, the next pages and every page match
 * `/api/items/listing?category=<id>&…`.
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
 * Item `i`: category `alpha` when `i` is even (45 items, four pages), else `beta`; tag `red` when
 * `i % 3 === 0` (15 of alpha's, two pages), `blue` when `i % 5 === 0`. Names run backwards
 * (`item-00` is `Name 89`), so Name A-Z is the reverse of the content order, which is the
 * popularity order the server keeps. Every seventh item names `sevenfold` in its description.
 */
const CATALOGUE: Record<string, unknown>[] = Array.from({ length: COUNT }, (_, i) => ({
	slug: slugOf(i),
	name: `Name ${String(COUNT - 1 - i).padStart(2, '0')}`,
	description: i % 7 === 0 ? 'sevenfold' : '',
	featured: false,
	category: [i % 2 === 0 ? { id: 'alpha', name: 'Alpha' } : { id: 'beta', name: 'Beta' }],
	tags: [
		...(i % 3 === 0 ? [{ id: 'red', name: 'Red' }] : []),
		...(i % 5 === 0 ? [{ id: 'blue', name: 'Blue' }] : [])
	],
	// Newest first, as `getCachedItems` returns them: also the popularity order without any counts.
	updatedAt: new Date(Date.UTC(2026, 10, 28, 10) - i * 24 * 60 * 60 * 1000).toISOString()
}));
const ITEMS = CATALOGUE as unknown as ItemData[];

const isAlpha = (i: number) => i % 2 === 0;
const isRed = (i: number) => i % 3 === 0;

let defaultSort = 'popularity';

class StubNextResponse extends Response {
	static json(body: unknown, init?: ResponseInit) {
		const headers = new Headers(init?.headers);
		headers.set('content-type', 'application/json');
		return new StubNextResponse(JSON.stringify(body), { ...init, headers });
	}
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
	'@/lib/utils/settings': { getListingDefaultSort: () => defaultSort }
};

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(routeStubs, request)) return routeStubs[request];
	return originalLoad.call(this, request, ...rest);
};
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
function expectedPage(keep: (i: number) => boolean, page: number, order: 'content' | 'name-asc') {
	const indexes = Array.from({ length: COUNT }, (_, i) => i).filter(keep);
	// Names run backwards, so Name A-Z is descending index order.
	if (order === 'name-asc') indexes.reverse();
	return { slugs: indexes.slice((page - 1) * 12, page * 12).map(slugOf), total: indexes.length };
}

const slugs = (items: { slug: string }[]) => items.map((item) => item.slug);

/** The query `/categories/alpha<search>` hands the route. */
const queryOf = (search: string): CategoryListingQuery => Object.fromEntries(new URLSearchParams(search));

beforeEach(() => {
	defaultSort = 'popularity';
});

describe('categoryListingPage: one page of a category, as /categories/<id> ships it', () => {
	it('page 1 is the first 12 of the category; ?page=<n> the next ones', () => {
		const first = categoryListingPage(ITEMS, 'alpha', {}, 'popularity');
		assert.deepEqual(slugs(first.items), expectedPage(isAlpha, 1, 'content').slugs);
		assert.equal(first.total, 45);
		assert.equal(first.page, 1);
		const fourth = categoryListingPage(ITEMS, 'alpha', { page: '4' }, 'popularity');
		assert.deepEqual(slugs(fourth.items), expectedPage(isAlpha, 4, 'content').slugs);
		assert.equal(fourth.items.length, 9);
	});

	it('narrows by the tags and the search, and counts what is left', () => {
		const red = categoryListingPage(ITEMS, 'alpha', { tags: 'red', page: '2' }, 'popularity');
		const expected = expectedPage((i) => isAlpha(i) && isRed(i), 2, 'content');
		assert.deepEqual(slugs(red.items), expected.slugs);
		assert.equal(red.total, 15);
		// Every seventh item says `sevenfold`; alpha keeps the even ones.
		const search = categoryListingPage(ITEMS, 'alpha', { q: 'sevenfold' }, 'popularity');
		assert.deepEqual(slugs(search.items), ['item-00', 'item-14', 'item-28', 'item-42', 'item-56', 'item-70', 'item-84']);
		assert.equal(search.total, 7);
	});

	it('sorts by the query, else by the site default', () => {
		const sorted = categoryListingPage(ITEMS, 'alpha', { sort: 'name-asc' }, 'popularity');
		assert.deepEqual(slugs(sorted.items), expectedPage(isAlpha, 1, 'name-asc').slugs);
		const byDefault = categoryListingPage(ITEMS, 'alpha', {}, 'name-asc');
		assert.deepEqual(slugs(byDefault.items), slugs(sorted.items));
	});

	it('reads the first value of a key given twice (a list answered HTTP 500)', () => {
		const repeated = categoryListingPage(
			ITEMS,
			'alpha',
			{ tags: ['red', 'blue'], q: ['Name', 'x'], sort: ['name-asc', 'bogus'], page: ['2', '9'] },
			'popularity'
		);
		const expected = expectedPage((i) => isAlpha(i) && isRed(i), 2, 'name-asc');
		assert.deepEqual(slugs(repeated.items), expected.slugs);
		assert.equal(repeated.total, 15);
	});
});

describe("/categories/alpha: the bar and the next pages follow the URL's filters", () => {
	it('each page of the bar and of infinite scroll is the one /api/items/listing?category=alpha lists', async () => {
		for (const [sort, search] of [
			['popularity', ''],
			['popularity', 'tags=red'],
			['popularity', 'tags=red&sort=name-asc'],
			['name-asc', 'q=Name'],
			['popularity', 'q=sevenfold']
		] as const) {
			defaultSort = sort;
			const first = categoryListingPage(ITEMS, 'alpha', queryOf(search), sort);
			// The bar counts the filtered category, not the category whole.
			const pages = Math.ceil(first.total / 12);
			const shown = slugs(first.items);
			for (let page = 2; page <= pages; page++) {
				// Infinite scroll: the page's query, plus the path's category.
				const body = await fetchPage(buildListingPageUrl(search, page, { category: 'alpha' }));
				// The bar: `/categories/alpha?<filters>&page=<n>`, which the route slices.
				const href = new URL(listingPageHref('/categories/alpha', search, page, 'query'), 'http://localhost');
				const routePage = categoryListingPage(ITEMS, 'alpha', queryOf(href.search), sort);
				assert.equal(body.total, first.total, `${sort} ${search} page ${page}`);
				assert.equal(routePage.total, first.total, `${sort} ${search} page ${page}`);
				assert.deepEqual(slugs(body.items), slugs(routePage.items), `${sort} ${search} page ${page}`);
				shown.push(...slugs(body.items));
			}
			assert.equal(new Set(shown).size, shown.length, `${sort} ${search}: no item twice`);
			assert.equal(shown.length, first.total, `${sort} ${search}: every item`);
		}
	});
});

describe("a filter edit on a category's listing writes its URL", () => {
	const filters: FilterState = { tags: ['red'], categories: ['alpha'], sort: 'name-asc' };
	const at = (path: string, f: Partial<FilterState> = {}, sort = 'popularity', pathCategory: string | null = 'alpha') =>
		filterEditTarget({ ...filters, ...f }, sort, path, null, pathCategory);

	it('knows a category listing by its path, with or without a locale', () => {
		for (const path of ['/categories/alpha', '/categories/alpha/', '/fr/categories/alpha', '/zh/categories/Time%20Tracking']) {
			assert.equal(isCategoryListingPath(path), true, path);
			assert.equal(isTagListingPath(path), false, path);
		}
		assert.equal(categoryListingSegment('/fr/categories/Time%20Tracking/'), 'Time%20Tracking');
		// The index, the alias route and paths below a category are not one: its pages are `?page=<n>`.
		for (const path of ['/', '/categories', '/fr/categories', '/categories/category/alpha', '/categories/category/alpha/2', '/categories/alpha/2', '/tags/alpha']) {
			assert.equal(isCategoryListingPath(path), false, path);
			assert.equal(categoryListingSegment(path), null, path);
		}
		// Only a locale may come before `/categories`: `/tags/categories/2` is page 2 of the tag
		// `categories` (review: CodeRabbit), and its edits stay on that tag's listing.
		for (const path of ['/tags/categories/2', '/fr/tags/categories/2', '/xx/categories/alpha', '/items/categories/alpha']) {
			assert.equal(isCategoryListingPath(path), false, path);
			assert.equal(categoryListingSegment(path), null, path);
		}
		assert.equal(isTagListingPath('/tags/categories/2'), true);
		assert.deepEqual(filterEditTarget({ tags: ['categories'], categories: [], q: 'x' }, 'popularity', '/tags/categories/2', 'categories'), {
			pathname: '/tags/categories',
			search: 'q=x',
			leaves: false
		});
	});

	it("stays on the category's page without its category while that category is the selection", () => {
		assert.deepEqual(at('/categories/alpha'), {
			pathname: '/categories/alpha',
			search: 'tags=red&sort=name-asc',
			leaves: false
		});
		assert.deepEqual(at('/fr/categories/alpha', { q: 'x', tags: [] }, 'name-asc'), {
			pathname: '/fr/categories/alpha',
			search: 'q=x',
			leaves: false
		});
		// The site's default sort is left out as everywhere: a plain `/categories/<id>` is the cached twin.
		assert.deepEqual(at('/categories/alpha', { tags: [] }, 'name-asc'), {
			pathname: '/categories/alpha',
			search: '',
			leaves: false
		});
		// Named by display name or another case: the state holds the id (layout) or a slug (category controls).
		assert.equal(at('/categories/Time%20Tracking', { categories: ['time-tracking'] }, 'popularity', 'time-tracking').leaves, false);
		assert.equal(at('/categories/Time%20Tracking', { categories: ['time-tracking'] }, 'popularity', null).leaves, false);
		assert.equal(at('/categories/Practices', { categories: ['practices'] }, 'popularity', 'Practices').leaves, false);
		assert.equal(at('/categories/alpha', {}, 'popularity', null).leaves, false, 'the path segment alone');
		// The id the route resolved wins over the path's spelling: `/categories/Project%20Management`
		// names `pm`, so another category whose id is `project-management` is another category
		// (review: CodeRabbit). The segment stands in only without a resolved id.
		assert.equal(at('/categories/Project%20Management', { categories: ['project-management'] }, 'popularity', 'pm').leaves, true);
		assert.equal(at('/categories/Project%20Management', { categories: ['pm'] }, 'popularity', 'pm').leaves, false);
		assert.equal(at('/categories/Project%20Management', { categories: ['project-management'] }, 'popularity', null).leaves, false);
		// A malformed segment does not throw.
		assert.equal(at('/categories/%E0%A4%A', {}, 'popularity', null).leaves, true);
	});

	it('an edit made on ?page=<n> writes the new filters without the page: page 1', () => {
		// The route slices the page the URL names: page 3 of a narrower listing could be empty.
		const edit = at('/categories/alpha', { tags: ['red'], q: 'x' });
		assert.equal(new URLSearchParams(edit.search).has('page'), false);
		assert.equal(edit.pathname, '/categories/alpha');
	});

	it('opens the main listing for a category selection other than its own', () => {
		assert.deepEqual(at('/categories/alpha', { categories: ['alpha', 'beta'] }), {
			pathname: '/',
			search: 'tags=red&categories=alpha%2Cbeta&sort=name-asc',
			leaves: true
		});
		assert.deepEqual(at('/categories/alpha', { categories: ['beta'], tags: [] }), {
			pathname: '/',
			search: 'categories=beta&sort=name-asc',
			leaves: true
		});
		// The path's category removed, or every filter cleared: the whole catalogue, in the page's locale.
		assert.deepEqual(at('/fr/categories/alpha', { categories: [] }), {
			pathname: '/fr',
			search: 'tags=red&sort=name-asc',
			leaves: true
		});
		assert.deepEqual(filterEditTarget({ tags: [], categories: [] }, 'popularity', '/de/categories/alpha', null, 'alpha'), {
			pathname: '/de',
			search: '',
			leaves: true
		});
	});

	it('reads the filters a category page shows by value: its page, categories= and key order do not count', () => {
		// FilterURLParser copies `/categories/alpha?page=2&tags=red` into the state, which schedules a
		// write: it must find the URL already showing it, or page 2 opens page 1.
		const edit = at('/categories/alpha', { sort: 'name-desc' });
		for (const shown of [
			'tags=red&sort=name-desc',
			'page=2&tags=red&sort=name-desc',
			'sort=name-desc&utm_source=x&tags=red&page=3',
			'categories=beta&tags=red&sort=name-desc',
			'tags=%20red%20&sort=name-desc'
		]) {
			assert.equal(shownFilterSearch(shown, 'popularity', 'category'), edit.search, shown);
		}
		assert.equal(shownFilterSearch('page=2', 'popularity', 'category'), '');
		assert.equal(shownFilterSearch('page=2&sort=popularity', 'popularity', 'category'), '');
		assert.equal(shownFilterSearch('tags=a&tags=b&q=%20x%20', 'popularity', 'category'), 'tags=a&q=x');
		assert.equal(
			shownFilterSearch('tags=Open%2520Source', 'popularity', 'category'),
			buildFilterSearch({ tags: ['Open Source'], categories: [] }, 'popularity')
		);
		// A near-me search reads its radius as the parser does, 50 km without a usable one
		// (review: CodeRabbit): `?page=2&tags=x&near_lat=1&near_lng=2` stays on page 2.
		const nearMe = buildFilterSearch({ tags: ['x'], categories: [], nearLat: 1, nearLng: 2, radius: 50 }, 'popularity');
		for (const shown of [
			'page=2&tags=x&near_lat=1&near_lng=2',
			'page=2&tags=x&near_lat=1&near_lng=2&radius=50',
			'tags=x&radius=abc&near_lng=2&near_lat=1'
		]) {
			assert.equal(shownFilterSearch(shown, 'popularity', 'category'), nearMe, shown);
			assert.equal(shownFilterSearch(`${shown}&tags=y`, 'popularity', 'tag'), nearMe.replace('tags=x&', ''), shown);
		}
		assert.equal(
			shownFilterSearch('near_lat=1&near_lng=2&radius=25', 'popularity', 'category'),
			buildFilterSearch({ tags: [], categories: [], nearLat: 1, nearLng: 2, radius: 25 }, 'popularity')
		);
		assert.equal(shownFilterSearch('radius=25&city=Paris', 'popularity', 'category'), 'city=Paris');
		assert.deepEqual([nearMeRadius(null), nearMeRadius(''), nearMeRadius('abc'), nearMeRadius('25'), nearMeRadius('10km')], [50, 50, 50, 25, 10]);
		// A tag's listing still leaves its tags out and keeps `categories=`.
		assert.equal(shownFilterSearch('tags=red&categories=Beta', 'popularity'), 'categories=beta');
	});

	it('the copy of ?page=2 is not written; an edit there is, and stays ahead of an older write', () => {
		const shown = (search: string) => shownFilterSearch(search, 'popularity', 'category');
		// Landing on `/categories/alpha?page=2&tags=red`: the parser's copy finds it shown.
		const landing = createFilterURLWriteTracker(() => 0);
		landing.intend('tags=red');
		assert.equal(landing.claimWrite('tags=red', shown('page=2&tags=red')), false, 'stays on page 2');
		// A search typed there is written (page 1), and a clear made while it loads is written too.
		landing.intend('tags=red&q=x');
		assert.equal(landing.claimWrite('tags=red&q=x', shown('page=2&tags=red')), true);
		landing.intend('tags=red');
		assert.equal(landing.claimWrite('tags=red', shown('page=2&tags=red')), true, 'an older write is on its way');
		assert.equal(landing.acceptURL('tags=red&q=x', '/categories/alpha'), false, 'not copied back');
		assert.equal(landing.acceptURL('tags=red', '/categories/alpha'), true);
	});

	it("writes on a category's listing, not on the alias route below it", () => {
		for (const path of ['/categories/alpha', '/fr/categories/alpha', '/categories/Time%20Tracking', '/categories/category']) {
			assert.equal(filterEditWritesURL(path), true, path);
		}
		for (const path of ['/categories/category/alpha', '/categories/category/alpha/2', '/de/categories/category/alpha']) {
			assert.equal(filterEditWritesURL(path), false, path);
		}
		// Nor on the alias route of a category whose id is `tags`: only a locale may come before a
		// tag's listing either.
		for (const path of ['/categories/category/tags/2', '/fr/categories/category/tags/2', '/categories/category/tags']) {
			assert.equal(isTagListingPath(path), false, path);
			assert.equal(filterEditWritesURL(path), false, path);
		}
	});
});

describe('wiring', () => {
	const web = (file: string) => readFileSync(join(__dirname, '..', '..', file), 'utf8');
	const flat = (file: string) => web(file).replace(/\s+/g, ' ');

	it('/categories/<id> builds its page with categoryListingPage, under the filter scope of its layout', () => {
		const page = flat('app/[locale]/categories/[category]/page.tsx');
		assert.ok(page.includes('categoryListingPage( await withActivity(allItems, sp.sort), resolvedCategory, sp, getListingDefaultSort() );'));
		assert.ok(page.includes('filterScopeInLayout'));
		assert.ok(page.includes('initialCategory={resolvedCategory} search={toSearchString(sp)}'));
		assert.ok(page.includes('import { resolveCategoryId } from "./resolve-category";'));
		assert.doesNotMatch(page, /function resolveCategoryId/);
		assert.doesNotMatch(page, /generateStaticParams/);
	});

	it('the layout holds the filter scope, keyed by the category, and reads no query string', () => {
		const layout = flat('app/[locale]/categories/[category]/layout.tsx');
		assert.ok(layout.includes('const { matched } = resolveCategoryId(categories, category);'));
		assert.ok(layout.includes('<ListingFilterScope key={category} initialCategory={matched?.id ?? null}>'));
		assert.doesNotMatch(layout, /searchParams[,:}]/, 'a layout reading the query would make the twin per request');
	});

	it('the cached twin lives below the layout and renders the route with its page only', () => {
		assert.equal(existsSync(join(__dirname, '..', '..', 'app/[locale]/cached-category')), false);
		const twin = flat('app/[locale]/categories/[category]/cached/[page]/page.tsx');
		assert.ok(
			twin.includes("import CategoryListing, { generateMetadata as generateCategoryMetadata } from '../../page';")
		);
		assert.ok(
			twin.includes(
				'return CategoryListing({ params: Promise.resolve({ category, locale }), searchParams: Promise.resolve({ page }) });'
			)
		);
		assert.ok(twin.includes('export async function generateStaticParams() { return []; }'));
	});

	it('plain /categories/<id> and ?page=<n> go to the twin; filtered URLs and a category named `category` do not', () => {
		const config = flat('next.config.ts');
		assert.ok(config.includes("const categoryFilters = ['q', 'sort', 'tags'].map(query);"));
		assert.ok(
			config.includes(
				"missing: [...categoryFilters, query('page')], destination: '/:locale/categories/:category/cached/1'"
			)
		);
		assert.ok(config.includes("missing: categoryFilters, destination: '/:locale/categories/:category/cached/:page'"));
		const sources = [
			...web('next.config.ts').matchAll(
				/source: `(\/:locale\(\$\{localeGroup\}\)\/categories\/:category[^`]*)`,\s*(?:has: [^\n]+\s*)?missing: /g
			)
		].map((match) => match[1]);
		assert.equal(sources.length, 2, 'the two category twin rules');
		const { pathToRegexp } = Module.createRequire(__filename)('next/dist/compiled/path-to-regexp') as {
			pathToRegexp: (path: string) => RegExp;
		};
		for (const source of sources) {
			const rule = pathToRegexp(source.replace('${localeGroup}', 'en|fr'));
			for (const path of ['/en/categories/alpha', '/fr/categories/Time%20Tracking', '/en/categories/categoryx', '/en/categories/categories']) {
				assert.ok(rule.test(path), path);
			}
			// `/categories/category/cached/1` is the alias route `categories/category/[...categorie]`.
			for (const path of ['/en/categories/category', '/en/categories/alpha/2', '/de/categories/alpha']) {
				assert.ok(!rule.test(path), path);
			}
		}
	});

	it('the proxy answers the twin paths with 404, dotted ids included, and leaves the alias route alone', () => {
		for (const path of ['/categories/alpha/cached/1', '/categories/node.js/cached/2', '/categories/alpha/cached', '/categories/Time%20Tracking/cached/1/']) {
			assert.equal(isCachedListingTwinPath(path), true, path);
		}
		for (const path of ['/categories/alpha', '/categories/cached', '/categories/category/cached/1', '/cached-category/alpha/1']) {
			assert.equal(isCachedListingTwinPath(path), false, path);
		}
		const proxy = flat('proxy.ts');
		assert.ok(proxy.includes("'/categories/:category/cached/:page', '/:locale/categories/:category/cached/:page',"));
	});

	it("the URL sync writes on a category's listing without its category; the parser keeps the path's category", () => {
		const sync = flat('components/filters/hooks/use-filter-url-sync.ts');
		assert.ok(sync.includes('const target = filterEditTarget(filters, defaultSort, editPath, pathTag, pathCategory);'));
		assert.ok(
			sync.includes(
				"const current = isCategoryListingPath(currentPath) ? shownFilterSearch(window.location.search, defaultSort, 'category') : new URLSearchParams(window.location.search).toString(); if (!tracker.claimWrite(search, current)) return;"
			)
		);
		const state = flat('components/filters/hooks/use-filter-state.ts');
		assert.ok(state.includes('pathTag: initialTag, pathCategory: initialCategory, });'));
		assert.ok(state.includes('pathCategory: initialCategory ?? null,'));
		const parser = flat('components/filters/filter-url-parser.tsx');
		assert.ok(parser.includes('const categorySegment = categoryListingSegment(pathname);'));
		assert.ok(
			parser.includes(
				'} else if (categorySegment !== null) {',
			)
		);
		assert.ok(parser.includes('urlCategories = [pathCategory ?? slugify(decodeURIComponent(categorySegment))];'));
		assert.doesNotMatch(parser, /categoryMatch/);
	});
});
