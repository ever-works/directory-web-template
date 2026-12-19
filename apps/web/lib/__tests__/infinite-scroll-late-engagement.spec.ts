import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { act, createElement, useMemo } from 'react';

import { useServerInfiniteLoading } from '../../components/shared-card/hooks/use-server-infinite-loading';
import { useItemEngagement, type ItemWithEngagement } from '../../hooks/use-item-engagement';
import type { ItemData } from '../content';
import { PER_PAGE } from '../paginate';
import { applyFeaturedFlags, type FeaturedItem } from '../utils/featured-items';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * With the popularity sort (the default), the listing asks for the engagement counts and the
 * featured items in the browser. Their answers give the first page's items new objects, and
 * `useServerInfiniteLoading` dropped every page the visitor had scrolled to whenever the
 * `initialItems` array was a new one. On a production build with those answers 9 s late, the grid
 * of `/tags/open-source` went 12, 24, 30 items and back to 12, and stayed there.
 *
 * The counts were asked for the first page's items only, so every card scrolled to showed 0 views,
 * votes and comments. Each loaded page now asks for its own items' counts (`loadEngagement`).
 *
 * These tests run the real `useItemEngagement`, `applyFeaturedFlags` and `useServerInfiniteLoading`,
 * wired as `globals-client.tsx` and `shared-card/index.tsx` wire them, in React DOM. The component
 * renders nothing, so the root is a plain object with the few members React reads (the repo has no
 * DOM library); `fetch` is replaced, and the test decides when each engagement answer arrives.
 */
type ListingProps = {
	items: ItemData[];
	total: number;
	page: number;
	locale: string;
	filterKey: string;
	featured: FeaturedItem[];
	/** The sort is popularity, the only one the listing asks for counts in. */
	loadEngagement: boolean;
};
type Grid = Omit<ReturnType<typeof useServerInfiniteLoading>, 'displayedItems'> & {
	displayedItems: ItemWithEngagement[];
};

const TOTAL = 30;

/** Page `page` of a listing whose slugs start with `name`. */
function pageOf(name: string, page: number, total = TOTAL): ItemData[] {
	const start = (page - 1) * PER_PAGE;
	return Array.from(
		{ length: Math.max(0, Math.min(PER_PAGE, total - start)) },
		(_, index) => ({ slug: `${name}-${start + index + 1}`, name: `${name} ${start + index + 1}` }) as ItemData
	);
}

/** Slugs of pages 1 to `pages` of a listing, in order. */
function slugsOf(name: string, pages: number): string[] {
	return Array.from({ length: pages }, (_, index) => pageOf(name, index + 1))
		.flat()
		.map((item) => item.slug);
}

const browser = globalThis as unknown as Record<string, unknown>;
const originals = {
	window: browser.window,
	fetch: browser.fetch,
	IS_REACT_ACT_ENVIRONMENT: browser.IS_REACT_ACT_ENVIRONMENT
};
browser.window = { event: undefined, HTMLIFrameElement: class {} };
browser.IS_REACT_ACT_ENVIRONMENT = true;

/** The listing `/api/items/listing` serves: which items, under the filters the URL shows. */
let served = 'popular';
/** Every `/api/items/listing` page asked for. */
let requestedPages: number[] = [];
/** Holds the next listing answers back until called. */
let releaseListing: (() => void) | null = null;
let listingGate: Promise<void> | null = null;
/** The slugs of every `/api/items/engagement` request, in order. */
let askedCounts: string[][] = [];
/**
 * Sends the answers of those requests, in the same order: every item asked for gets `views` views,
 * and `null` is a failed request.
 */
let answerEngagement: ((views: number | null) => void)[] = [];

browser.fetch = async (input: string) => {
	const url = new URL(input, 'http://localhost');
	if (url.pathname === '/api/items/engagement') {
		const slugs = (url.searchParams.get('slugs') ?? '').split(',');
		askedCounts.push(slugs);
		const views = await new Promise<number | null>((resolve) => answerEngagement.push(resolve));
		if (views === null) return new Response(null, { status: 500 });
		return Response.json({ metrics: Object.fromEntries(slugs.map((slug) => [slug, { views }])) });
	}
	const page = Number(url.searchParams.get('page'));
	const name = served;
	requestedPages.push(page);
	if (listingGate) await listingGate;
	return Response.json({ items: pageOf(name, page), total: TOTAL, page, perPage: PER_PAGE });
};

let grid: Grid;

function ListingHarness({ items, total, page, locale, filterKey, featured, loadEngagement }: ListingProps): null {
	const { items: itemsWithEngagement } = useItemEngagement(items, { enabled: loadEngagement });
	const initialItems = useMemo(
		() => (featured.length > 0 ? applyFeaturedFlags(itemsWithEngagement, featured) : itemsWithEngagement),
		[itemsWithEngagement, featured]
	);
	grid = useServerInfiniteLoading({
		initialItems,
		total,
		initialPage: page,
		perPage: PER_PAGE,
		buildPageUrl: (next) => `/api/items/listing?page=${next}`,
		locale,
		filterKey,
		loadEngagement
	});
	return null;
}

const shownSlugs = () => grid.displayedItems.map((item) => item.slug);
/** The views each card shows, one entry per page of the grid: `undefined` is a page without counts. */
const shownViews = () =>
	Array.from({ length: Math.ceil(grid.displayedItems.length / PER_PAGE) }, (_, index) => {
		const views = new Set(
			grid.displayedItems.slice(index * PER_PAGE, (index + 1) * PER_PAGE).map((item) => item.engagement?.views)
		);
		assert.equal(views.size, 1, `page ${index + 1} shows one count`);
		return [...views][0];
	});

describe('useServerInfiniteLoading: late answers and listing changes', () => {
	const base: ListingProps = {
		items: pageOf('popular', 1),
		total: TOTAL,
		page: 1,
		locale: 'en',
		filterKey: '',
		featured: [],
		loadEngagement: true
	};
	let root: { render: (node: unknown) => void; unmount: () => void };

	const show = (props: Partial<ListingProps> = {}) =>
		act(async () => root.render(createElement(ListingHarness, { ...base, ...props })));
	const loadMore = () => act(async () => grid.loadMore());

	beforeEach(async () => {
		served = 'popular';
		requestedPages = [];
		askedCounts = [];
		answerEngagement = [];
		listingGate = null;
		releaseListing = null;
		// After `window` is set: React DOM reads it while it commits.
		const { createRoot } = await import('react-dom/client');
		root = createRoot({
			nodeType: 1,
			nodeName: 'DIV',
			tagName: 'DIV',
			ownerDocument: null,
			addEventListener: () => undefined,
			removeEventListener: () => undefined
		} as unknown as Element) as unknown as typeof root;
	});

	afterEach(() => act(async () => root.unmount()));

	after(() => Object.assign(browser, originals));

	it('keeps the loaded pages when the engagement counts arrive late, and shows the counts', async () => {
		await show();
		await loadMore();
		await loadMore();
		assert.deepEqual(shownSlugs(), slugsOf('popular', 3));
		assert.equal(grid.displayedItems[0].engagement, undefined);

		await act(async () => answerEngagement[0](7));

		assert.deepEqual(shownSlugs(), slugsOf('popular', 3));
		assert.equal(grid.hasMore, false);
		for (const item of grid.displayedItems.slice(0, PER_PAGE)) assert.equal(item.engagement?.views, 7, item.slug);
	});

	it('keeps the loaded pages when the featured items arrive late, and flags them', async () => {
		await show();
		await loadMore();

		await show({ featured: [{ itemSlug: 'popular-3', isActive: true } as FeaturedItem] });

		assert.deepEqual(shownSlugs(), slugsOf('popular', 2));
		assert.equal(grid.displayedItems[2].featured, true);
	});

	it('appends a page that was on its way when the engagement counts arrived', async () => {
		await show();
		listingGate = new Promise((resolve) => (releaseListing = resolve));
		let loading: Promise<void> | undefined;
		await act(async () => {
			loading = grid.loadMore();
		});
		await act(async () => answerEngagement[0](7));
		assert.equal(grid.displayedItems.length, PER_PAGE);

		await act(async () => {
			releaseListing?.();
			await loading;
		});

		assert.deepEqual(shownSlugs(), slugsOf('popular', 2));
		await loadMore();
		assert.deepEqual(requestedPages, [2, 3]);
		assert.deepEqual(shownSlugs(), slugsOf('popular', 3));
	});

	it('asks for the counts of each loaded page once, and shows them on its cards', async () => {
		await show();
		await loadMore();
		await loadMore();
		assert.deepEqual(
			askedCounts,
			[1, 2, 3].map((page) => pageOf('popular', page).map((item) => item.slug))
		);
		// The cards are there before their counts.
		assert.deepEqual(shownSlugs(), slugsOf('popular', 3));
		assert.deepEqual(shownViews(), [undefined, undefined, undefined]);

		await act(async () => answerEngagement[2](3));
		assert.deepEqual(shownViews(), [undefined, undefined, 3]);
		await act(async () => answerEngagement[0](1));
		assert.deepEqual(shownViews(), [1, undefined, 3]);
		await act(async () => answerEngagement[1](2));
		assert.deepEqual(shownViews(), [1, 2, 3]);

		assert.deepEqual(shownSlugs(), slugsOf('popular', 3));
		assert.equal(askedCounts.length, 3);
	});

	it('asks for no counts when the listing loads none', async () => {
		await show({ loadEngagement: false });
		await loadMore();

		assert.deepEqual(shownSlugs(), slugsOf('popular', 2));
		assert.deepEqual(askedCounts, []);
	});

	it('asks for no counts of a page that arrives after the listing stopped loading them', async () => {
		await show();
		listingGate = new Promise((resolve) => (releaseListing = resolve));
		let loading: Promise<void> | undefined;
		await act(async () => {
			loading = grid.loadMore();
		});
		// Another sort is picked, and the server has not listed the items for it yet.
		await show({ loadEngagement: false });
		await act(async () => {
			releaseListing?.();
			await loading;
		});

		assert.deepEqual(shownSlugs(), slugsOf('popular', 2));
		assert.equal(askedCounts.length, 1);
	});

	it('keeps a loaded page, and loads the next one, when its counts fail', async (t) => {
		const logged = t.mock.method(console, 'error', () => undefined);
		await show();
		await loadMore();
		await act(async () => answerEngagement[1](null));

		assert.equal(logged.mock.callCount(), 1);
		assert.equal(grid.error, null);
		assert.deepEqual(shownSlugs(), slugsOf('popular', 2));
		await loadMore();
		assert.deepEqual(shownSlugs(), slugsOf('popular', 3));
	});

	it('drops counts asked for before the listing changed', async () => {
		await show();
		await loadMore();
		await show({ filterKey: 'sort=name-asc' });
		// The new listing has the same page 2, so its cards carry the slugs the old answer counts.
		await loadMore();
		assert.equal(askedCounts.length, 3);

		await act(async () => answerEngagement[1](1));
		assert.deepEqual(shownViews(), [undefined, undefined]);
		await act(async () => answerEngagement[2](2));
		assert.deepEqual(shownViews(), [undefined, 2]);
	});

	const changes: [string, Partial<ListingProps>][] = [
		['the first page lists other items', { items: pageOf('filtered', 1) }],
		['the first page lists the same items in another order', { items: [...base.items].reverse() }],
		['the page number changes', { page: 2 }],
		['the total changes', { total: TOTAL - 1 }],
		['the language changes', { locale: 'fr' }],
		['the filters change but the first page and the total do not', { filterKey: 'sort=name-asc' }]
	];
	for (const [name, change] of changes) {
		it(`starts over when ${name}`, async () => {
			await show();
			await loadMore();
			assert.equal(grid.displayedItems.length, 2 * PER_PAGE);

			await show(change);

			const { items, page } = { ...base, ...change };
			assert.deepEqual(
				shownSlugs(),
				items.map((item) => item.slug)
			);
			requestedPages = [];
			await loadMore();
			assert.deepEqual(requestedPages, [page + 1]);
		});
	}

	it('drops a page that was on its way when the filters changed', async () => {
		await show();
		listingGate = new Promise((resolve) => (releaseListing = resolve));
		let loading: Promise<void> | undefined;
		await act(async () => {
			loading = grid.loadMore();
		});
		served = 'by-name';
		await show({ filterKey: 'sort=name-asc' });

		await act(async () => {
			releaseListing?.();
			await loading;
		});

		assert.deepEqual(shownSlugs(), slugsOf('popular', 1));
		await loadMore();
		assert.deepEqual(shownSlugs().slice(PER_PAGE), slugsOf('by-name', 2).slice(PER_PAGE));
	});
});

describe('what the listing hands useServerInfiniteLoading', () => {
	const flat = (path: string) => readFileSync(join(__dirname, '../..', path), 'utf8').replace(/\s+/g, ' ');
	const grid = flat('components/shared-card/index.tsx');
	const call = grid.slice(grid.indexOf('useServerInfiniteLoading({'));
	const options = call.slice(0, call.indexOf('});'));

	it('names the filters by the query and the path scope the server listed the items for', () => {
		assert.match(
			options,
			/filterKey: JSON\.stringify\(\[props\.search \?\? '', initialCategory \?\? '', initialTag \?\? ''\]\)/
		);
	});

	it('loads the counts of the next pages when it loads those of the first, in both layouts', () => {
		const listing = flat('app/[locale]/(listing)/globals-client.tsx');
		assert.ok(options.includes('loadEngagement,'));
		assert.ok(listing.includes('useItemEngagement(props.items, { enabled: shouldLoadPopularityData })'));
		assert.equal(listing.split('loadEngagement={shouldLoadPopularityData}').length - 1, 2);
		assert.ok(flat('components/home-two/home-two-layout.tsx').includes('loadEngagement={props.loadEngagement}'));
	});
});
