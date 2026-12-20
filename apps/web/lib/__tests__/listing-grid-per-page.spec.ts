import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { PER_PAGE } from '../paginate';
import { buildListingPageUrl, listingGridPerPage } from '../utils/listing-page-url';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * HOME_TWO hands the listing grid the visitor's page size (`itemsPerPage`, kept in the browser),
 * while the server slices every listing it pages (discover, `/categories/<id>`, `/tags/<id>/<n>`)
 * and `/api/items/listing` into pages of `PER_PAGE` (12). The grid counted the server's pages and
 * asked for the next one in the visitor's size. On a production build of develop (2026-12-13) with
 * `itemsPerPage = 24`, the bar of `/categories/project-management` (64 items) ended at page 3 of 6,
 * `/` at page 138 of 275, and infinite scroll stopped after 36 of the category's 64 items and
 * fetched nothing on `/tags/gtd/2`; with 6 the bars ran past the server's last page onto empty pages
 * (11 of 6, 549 of 275). `listingGridPerPage` makes the grid page a server-sliced listing by
 * `PER_PAGE`; the visitor's size still pages a listing the browser holds whole (a collection page).
 *
 * The grid's paging is modelled with the formulas of `usePaginationLogic` and
 * `useServerInfiniteLoading` (pinned by the wiring checks at the end) over the real
 * `/api/items/listing` route, loaded with `next/server`, `@/lib/content` (a 64-item catalogue) and
 * `@/lib/utils/settings` replaced.
 */
type Handler = (request: unknown) => Promise<Response>;
type Listing = { items: { slug: string }[]; total: number; page: number; perPage: number };

const COUNT = 64;
const slugOf = (i: number) => `item-${String(i).padStart(2, '0')}`;
const CATALOGUE: Record<string, unknown>[] = Array.from({ length: COUNT }, (_, i) => ({
	slug: slugOf(i),
	name: `Name ${String(i).padStart(2, '0')}`,
	description: '',
	featured: false,
	category: [i % 2 === 0 ? { id: 'alpha', name: 'Alpha' } : { id: 'beta', name: 'Beta' }],
	tags: i % 3 === 0 ? [{ id: 'red', name: 'Red' }] : [],
	updatedAt: '2026-11-01T10:00:00.000Z'
}));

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
	'@/lib/utils/settings': { getListingDefaultSort: () => 'popularity' }
};

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(routeStubs, request)) return routeStubs[request];
	return originalLoad.call(this, request, ...rest);
};
const listingRoute = require('../../app/api/items/listing/route') as { GET: Handler };
loader._load = originalLoad;

async function fetchPage(url: string): Promise<Listing> {
	const nextUrl = new URL(`${url}&lang=en`, 'http://localhost');
	const response = await listingRoute.GET({ url: nextUrl.toString(), nextUrl });
	assert.equal(response.status, 200, url);
	return (await response.json()) as Listing;
}

/** The pages of the bar: `usePaginationLogic` on a server-sliced listing. */
const barPages = (total: number, perPage: number) => Math.max(1, Math.ceil(total / perPage));

/**
 * What infinite scroll shows once it has loaded everything it will, starting on server page
 * `startPage`: `useServerInfiniteLoading` keeps fetching `nextPage` while
 * `nextPage <= ceil(total / perPage)` and fewer than `total` items are shown.
 */
async function scrollAll(scope: { category?: string; tag?: string }, startPage: number, perPage: number) {
	const first = await fetchPage(buildListingPageUrl('', startPage, scope));
	const shown = first.items.map((item) => item.slug);
	const requested: number[] = [];
	for (let next = startPage + 1; next <= barPages(first.total, perPage) && shown.length < first.total; next++) {
		requested.push(next);
		shown.push(...(await fetchPage(buildListingPageUrl('', next, scope))).items.map((item) => item.slug));
	}
	return { shown, requested, total: first.total };
}

/** Slugs of the listing from item `from` (0-based) to its end. */
function listingFrom(keep: (i: number) => boolean, from: number): string[] {
	return Array.from({ length: COUNT }, (_, i) => i)
		.filter(keep)
		.slice(from)
		.map(slugOf);
}

const CHOSEN = [1, 6, 12, 24, 100];

describe('listingGridPerPage', () => {
	it("pages a server-sliced listing by the server's PER_PAGE, whatever size the visitor chose", () => {
		for (const chosen of [...CHOSEN, undefined]) assert.equal(listingGridPerPage(true, chosen), PER_PAGE);
		assert.equal(PER_PAGE, 12);
	});

	it("pages a listing the browser holds whole by the visitor's size", () => {
		for (const chosen of CHOSEN) assert.equal(listingGridPerPage(false, chosen), chosen);
	});

	it('falls back to PER_PAGE when no usable size is given', () => {
		for (const chosen of [undefined, 0, -3, Number.NaN]) assert.equal(listingGridPerPage(false, chosen), PER_PAGE);
	});
});

describe("the grid's pages line up with /api/items/listing", () => {
	it("the API serves pages of the grid's size", async () => {
		const body = await fetchPage(buildListingPageUrl('', 1));
		for (const chosen of CHOSEN) assert.equal(body.perPage, listingGridPerPage(true, chosen));
	});

	it("the bar's last page is the server's last non-empty page", async () => {
		for (const scope of [{}, { category: 'alpha' }, { tag: 'red' }]) {
			const { total, perPage } = await fetchPage(buildListingPageUrl('', 1, scope));
			for (const chosen of CHOSEN) {
				const last = barPages(total, listingGridPerPage(true, chosen));
				const label = `${JSON.stringify(scope)}, ${chosen} per page`;
				assert.equal(last, Math.ceil(total / perPage), label);
				assert.ok((await fetchPage(buildListingPageUrl('', last, scope))).items.length > 0, label);
				assert.equal((await fetchPage(buildListingPageUrl('', last + 1, scope))).items.length, 0, label);
			}
		}
	});

	it('infinite scroll shows the rest of the listing once each, from any start page', async () => {
		const cases = [
			{ scope: {}, keep: () => true },
			{ scope: { category: 'alpha' }, keep: (i: number) => i % 2 === 0 },
			{ scope: { tag: 'red' }, keep: (i: number) => i % 3 === 0 }
		];
		for (const { scope, keep } of cases) {
			for (const startPage of [1, 2]) {
				for (const chosen of CHOSEN) {
					const { shown, requested, total } = await scrollAll(
						scope,
						startPage,
						listingGridPerPage(true, chosen)
					);
					const label = `${JSON.stringify(scope)} from page ${startPage}, ${chosen} per page`;
					assert.deepEqual(shown, listingFrom(keep, (startPage - 1) * PER_PAGE), label);
					// No request for a page past the server's last.
					assert.equal(requested.at(-1) ?? startPage, Math.ceil(total / PER_PAGE), label);
				}
			}
		}
	});

	it("paging by the visitor's size instead loses or overshoots pages (the bug)", async () => {
		// 64 items, 6 server pages. 24 per page: the bar ends at 3, scrolling stops at 36 items.
		const { total } = await fetchPage(buildListingPageUrl('', 1));
		assert.equal(barPages(total, 24), 3);
		assert.equal((await scrollAll({}, 1, 24)).shown.length, 36);
		// `/tags/gtd/2` (40 items) with 24 per page: page 2 is the last of ceil(40 / 24), so nothing loads.
		assert.equal(barPages(40, 24), 2);
		// 6 per page: the bar runs to 11, and pages 7 to 11 are empty.
		assert.equal(barPages(total, 6), 11);
		assert.equal((await fetchPage(buildListingPageUrl('', 7))).items.length, 0);
	});
});

describe('wiring', () => {
	const web = (file: string) => readFileSync(join(__dirname, '..', '..', file), 'utf8');

	it('the grid pages a server-sliced listing by listingGridPerPage, in both modes and in its header', () => {
		const card = web('components/shared-card/index.tsx');
		assert.ok(card.includes('const perPage = listingGridPerPage(isServerSliced, mergedConfig.perPage);'));
		assert.ok(
			card.includes('const config = useMemo(() => ({ ...mergedConfig, perPage }), [mergedConfig, perPage]);')
		);
		// usePaginationLogic, useInfiniteLoading and useServerInfiniteLoading all get that size.
		assert.equal(card.match(/^\s+perPage,\r?$/gm)?.length, 3);
		assert.ok(!card.includes('perPage: config.perPage'));
		assert.ok(card.includes('(currentPage - 1) * perPage}'));
		assert.ok(!card.includes('config.perPage ?? PER_PAGE'));
	});

	it('the paging hooks use the formulas the model above follows', () => {
		const logic = web('components/shared-card/hooks/use-pagination-logic.ts');
		assert.ok(logic.includes('if (isServer) return Math.max(1, Math.ceil(serverTotal / perPage));'));
		const infinite = web('components/shared-card/hooks/use-server-infinite-loading.ts');
		assert.ok(infinite.includes('const totalPages = Math.max(1, Math.ceil(total / perPage));'));
		// `rereadPending` is false unless the order changed while the visitor scrolled.
		assert.ok(
			infinite.includes(
				'const hasMore = displayedItems.length < total && (nextPage <= totalPages || rereadPending);'
			)
		);
		assert.ok(infinite.includes('const [nextPage, setNextPage] = useState(initialPage + 1);'));
	});

	it("HOME_TWO still hands the grid the visitor's size, for listings the browser holds whole", () => {
		assert.ok(web('components/home-two/home-two-layout.tsx').includes('perPage: itemsPerPage'));
	});

	it("a filtered collection is not taken for a server slice, so it keeps the visitor's size", () => {
		// The collection page ships every item and the browser filters them. Handed the collection's
		// count, the grid took 13 of 20 matches for page 1 of a server listing: a 2-page bar at 24 per
		// page, and in infinite mode catalogue page 2 fetched from /api/items/listing (review: CodeRabbit).
		const detail = web('components/collections/collection-detail.tsx');
		assert.ok(detail.includes('total={listingGridTotal(total, items.length, filteredItems.length)}'));
		assert.ok(detail.includes('total={listingGridTotal(props.total, props.items.length, filteredItems.length)}'));
		assert.equal(detail.match(/<ListingClient/g)?.length, 2);
	});

	it('every listing route and the API slice by PER_PAGE', () => {
		for (const file of [
			'app/api/items/listing/route.ts',
			'app/[locale]/(listing)/discover/[page]/page.tsx',
			// `/categories/<id>` slices through `categoryListingPage`.
			'lib/category-listing-page.ts',
			// Both tag routes, `/tags/<id>` and `/tags/<id>/<n>`, slice through `tagListingPage`.
			'lib/tag-listing-page.ts'
		]) {
			assert.ok(web(file).includes('.slice(start, start + PER_PAGE)'), file);
		}
		for (const file of ['app/[locale]/(listing)/tags/[...tag]/page.tsx', 'app/[locale]/tags/[tag]/page.tsx']) {
			assert.ok(web(file).includes('tagListingPage('), file);
		}
		assert.ok(web('app/[locale]/categories/[category]/page.tsx').includes('categoryListingPage('));
	});
});
