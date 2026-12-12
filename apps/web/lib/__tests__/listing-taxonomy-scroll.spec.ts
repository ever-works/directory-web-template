import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';

import { buildListingPageUrl } from '../utils/listing-page-url';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * In infinite-scroll mode a server-sliced listing (Spec 020) fetches its next pages from
 * `GET /api/items/listing`, with the page's own query string as the filters. `/categories/<id>`
 * lists its category and `/tags/<id>/<n>` its tag by the path, not the query, and the request
 * never carried them: scrolling a category page appended pages 2, 3, ... of the whole catalogue
 * (reproduced on a production build, 2026-12-12). `buildListingPageUrl` now adds the path's
 * category as `categories=` and its tag as `tags=`.
 *
 * The real route module is loaded with `next/server`, `@/lib/content` (a 90-item catalogue) and
 * `@/lib/utils/settings` (the site's default sort) replaced. The expected pages are worked out
 * from the fixture's indexes, not with the route's own filter and sort helpers.
 */
type Handler = (request: unknown) => Promise<Response>;
type Listing = { items: { slug: string }[]; total: number; page: number; perPage: number };

const COUNT = 90;
const slugOf = (i: number) => `item-${String(i).padStart(2, '0')}`;

/**
 * Item `i`: category `alpha` when `i` is even, else `beta`; tag `red` when `i % 3 === 0`, and
 * `blue` when `i % 5 === 0`. Names run backwards (`item-00` is `Name 89`), so Name A-Z is the
 * reverse of the content order, which is the popularity order the server keeps.
 */
const CATALOGUE = Array.from({ length: COUNT }, (_, i) => ({
	slug: slugOf(i),
	name: `Name ${String(COUNT - 1 - i).padStart(2, '0')}`,
	description: '',
	featured: false,
	category: [i % 2 === 0 ? { id: 'alpha', name: 'Alpha' } : { id: 'beta', name: 'Beta' }],
	tags: [
		...(i % 3 === 0 ? [{ id: 'red', name: 'Red' }] : []),
		...(i % 5 === 0 ? [{ id: 'blue', name: 'Blue' }] : [])
	],
	updatedAt: '2026-11-01T10:00:00.000Z'
}));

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
		getCachedItems: async () => ({ items: CATALOGUE, categories: [], tags: [], collections: [], total: COUNT })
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

/** Item indexes `0..COUNT-1` that pass `keep`, in `order`, cut to 12-item page `page`. */
function expectedPage(keep: (i: number) => boolean, page: number, order: 'content' | 'name-asc' | 'name-desc') {
	const indexes = Array.from({ length: COUNT }, (_, i) => i).filter(keep);
	// Names run backwards, so Name A-Z is descending index order and Name Z-A the content order.
	if (order === 'name-asc') indexes.reverse();
	return { slugs: indexes.slice((page - 1) * 12, page * 12).map(slugOf), total: indexes.length };
}

const isAlpha = (i: number) => i % 2 === 0;
const isRed = (i: number) => i % 3 === 0;

beforeEach(() => {
	defaultSort = 'popularity';
});

describe('buildListingPageUrl', () => {
	it('keeps the page query and sets the page', () => {
		assert.equal(
			buildListingPageUrl('?q=time&sort=name-asc&page=1', 2),
			'/api/items/listing?q=time&sort=name-asc&page=2'
		);
		assert.equal(buildListingPageUrl('', 3), '/api/items/listing?page=3');
	});

	it("adds a category page's category and a tag page's tag", () => {
		assert.equal(buildListingPageUrl('', 2, { category: 'alpha' }), '/api/items/listing?categories=alpha&page=2');
		assert.equal(
			buildListingPageUrl('?categories=beta&q=x', 3, { tag: 'red' }),
			'/api/items/listing?categories=beta&q=x&tags=red&page=3'
		);
	});

	it('replaces a value the route never read, and drops lang (the caller appends the locale)', () => {
		const url = new URL(
			buildListingPageUrl('?categories=beta&tags=blue&lang=fr&page=7', 2, { category: 'alpha' }),
			'http://localhost'
		);
		assert.deepEqual(url.searchParams.getAll('categories'), ['alpha']);
		assert.deepEqual(url.searchParams.getAll('tags'), ['blue']);
		assert.equal(url.searchParams.get('lang'), null);
		assert.deepEqual(url.searchParams.getAll('page'), ['2']);

		const tagUrl = new URL(buildListingPageUrl('?tags=blue', 3, { tag: 'red' }), 'http://localhost');
		assert.deepEqual(tagUrl.searchParams.getAll('tags'), ['red']);
	});

	it('ignores an empty scope and encodes ids', () => {
		assert.equal(
			buildListingPageUrl('?q=a', 2, { category: null, tag: undefined }),
			'/api/items/listing?q=a&page=2'
		);
		const url = new URL(buildListingPageUrl('', 2, { category: 'time & money' }), 'http://localhost');
		assert.equal(url.searchParams.get('categories'), 'time & money');
	});
});

describe('infinite scroll on a category or tag page gets that listing from /api/items/listing', () => {
	it('the query alone lists the whole catalogue (the bug: what scrolling a category page appended)', async () => {
		const body = await fetchPage(buildListingPageUrl('', 2));
		assert.equal(body.total, COUNT);
		assert.deepEqual(
			body.items.map((item) => item.slug),
			expectedPage(() => true, 2, 'content').slugs
		);
	});

	it("/categories/alpha: page 2 and 3 are the category's, in the default order", async () => {
		for (const sort of ['popularity', 'name-asc'] as const) {
			defaultSort = sort;
			for (const page of [2, 3]) {
				const body = await fetchPage(buildListingPageUrl('', page, { category: 'alpha' }));
				const expected = expectedPage(isAlpha, page, sort === 'name-asc' ? 'name-asc' : 'content');
				assert.equal(body.total, expected.total, `${sort} page ${page}`);
				assert.deepEqual(
					body.items.map((item) => item.slug),
					expected.slugs,
					`${sort} page ${page}`
				);
			}
		}
	});

	it("/categories/alpha?tags=red&sort=name-desc: the category's red items, Name Z-A", async () => {
		const body = await fetchPage(buildListingPageUrl('?tags=red&sort=name-desc', 2, { category: 'alpha' }));
		const expected = expectedPage((i) => isAlpha(i) && isRed(i), 2, 'name-desc');
		assert.equal(body.total, expected.total);
		assert.deepEqual(
			body.items.map((item) => item.slug),
			expected.slugs
		);
	});

	it("/tags/red/2: page 3 is the tag's", async () => {
		const body = await fetchPage(buildListingPageUrl('', 3, { tag: 'red' }));
		const expected = expectedPage(isRed, 3, 'content');
		assert.equal(body.total, expected.total);
		assert.deepEqual(
			body.items.map((item) => item.slug),
			expected.slugs
		);
	});

	it("/tags/red/2?categories=beta&sort=name-asc: the tag's beta items", async () => {
		const body = await fetchPage(buildListingPageUrl('?categories=beta&sort=name-asc', 2, { tag: 'red' }));
		const expected = expectedPage((i) => isRed(i) && !isAlpha(i), 2, 'name-asc');
		assert.equal(body.total, expected.total);
		assert.deepEqual(
			body.items.map((item) => item.slug),
			expected.slugs
		);
	});
});

describe('wiring', () => {
	const web = (file: string) => readFileSync(join(__dirname, '..', '..', file), 'utf8');

	it('the grid builds its next-page request with the path scope', () => {
		const card = web('components/shared-card/index.tsx');
		assert.ok(card.includes('buildListingPageUrl('));
		assert.ok(card.includes('{ category: initialCategory, tag: initialTag }'));
		assert.ok(!card.includes('`/api/items/listing?${'));
	});

	it('both listing layouts hand the scope to the grid', () => {
		// HOME_ONE spreads its props into <ListingClient>, which spreads them into the grid.
		const globals = web('app/[locale]/(listing)/globals-client.tsx');
		assert.ok(globals.includes('initialCategory?: string | null;'));
		assert.ok(globals.includes('initialTag?: string | null;'));
		assert.ok(/<ListingClient\s+\{\.\.\.props\}/.test(globals));
		// HOME_TWO lists its props one by one.
		const homeTwo = web('components/home-two/home-two-layout.tsx');
		assert.ok(homeTwo.includes('initialCategory={props.initialCategory}'));
		assert.ok(homeTwo.includes('initialTag={props.initialTag}'));
	});

	it('the routes that slice by path name their category or tag', () => {
		assert.ok(web('app/[locale]/categories/[category]/page.tsx').includes('initialCategory={resolvedCategory}'));
		assert.ok(web('app/[locale]/(listing)/tags/[...tag]/page.tsx').includes('initialTag={tag}'));
	});
});
