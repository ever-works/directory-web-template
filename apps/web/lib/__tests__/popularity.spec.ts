import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { SORT_OPTIONS, sortItems as sortGridItems } from '@/components/shared-card/utils/sort-utils';
import type { ItemData } from '@/lib/content';

import { parseItemTranslationYaml, parseItemYaml } from '../item-yaml';
import { sortItems } from '../listing-server';
import {
	activityOfItems,
	activityScores,
	attachActivity,
	type ItemSignals,
	rankByPopularity,
	sortByPopularity
} from '../popularity';
import { applyFeaturedFlags } from '../utils/featured-items';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * The "Popularity" order (Spec 020): featured items first, then new items and the ones people use,
 * mixed. The server kept the date order and never looked at a view or a vote.
 */
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 20);

type Fixture = { slug: string; age: number; featured?: boolean } & Partial<ItemSignals>;

const none: ItemSignals = { views: 0, votes: 0, favorites: 0, comments: 0 };

/** The items as the server's listings hold them, their activity worked out over the whole list. */
function catalogue(fixtures: Fixture[]): ItemData[] {
	const scores = activityScores(
		fixtures.map(({ slug, views = 0, votes = 0, favorites = 0, comments = 0 }) => [
			slug,
			{ views, votes, favorites, comments }
		])
	);
	const items = fixtures.map(({ slug, age, featured = false }) => ({
		slug,
		name: slug,
		featured,
		updatedAt: new Date(NOW - age * DAY)
	})) as unknown as ItemData[];
	return attachActivity(items, Object.fromEntries(scores));
}

/** `count` items one day apart: `new-0` is today's. */
const dated = (count: number, signals: Partial<ItemSignals> = {}): Fixture[] =>
	Array.from({ length: count }, (_, i) => ({ slug: `new-${i}`, age: i, ...signals }));

const order = (items: ItemData[]) => sortByPopularity(items).map((item) => item.slug);
const placeOf = (slug: string, fixtures: Fixture[]) => order(catalogue(fixtures)).indexOf(slug) + 1;

describe('the "Popularity" order', () => {
	it('is the date order, newest first, when nobody did anything yet', () => {
		const fixtures = dated(40);
		const shuffled = [...fixtures].sort((a, b) => (a.slug < b.slug ? 1 : -1));
		assert.deepEqual(
			order(catalogue(shuffled)),
			fixtures.map((f) => f.slug)
		);
		// Without a database there is no activity at all, not even zeros.
		const bare = catalogue(shuffled).map(({ popularityActivity: _activity, ...item }) => item as ItemData);
		assert.deepEqual(
			order(bare),
			fixtures.map((f) => f.slug)
		);
	});

	it('puts featured items first, whatever the others did', () => {
		const slugs = order(
			catalogue([
				...dated(5, { views: 5000, votes: 50 }),
				{ slug: 'featured-old', age: 900, featured: true },
				{ slug: 'featured-new', age: 2, featured: true }
			])
		);
		assert.deepEqual(slugs.slice(0, 2), ['featured-new', 'featured-old']);
	});

	it('orders the featured items among themselves the same way', () => {
		const featured = Array.from({ length: 30 }, (_, i) => ({ slug: `f-${i}`, age: i, featured: true }));
		const place = placeOf('f-hit', [...featured, { slug: 'f-hit', age: 400, featured: true, votes: 20 }]);
		assert.ok(place > 0 && place <= 12, `place ${place}`);
	});

	it("puts the admin's featured items in their Display Order, then those only a file features", () => {
		const items = catalogue([
			{ slug: 'file-liked', age: 1, featured: true, votes: 50 },
			{ slug: 'third-liked', age: 2, votes: 50 },
			{ slug: 'both', age: 300, featured: true },
			{ slug: 'second-old', age: 200 },
			{ slug: 'second-new', age: 100 },
			{ slug: 'not-featured', age: 0, votes: 50 }
		]);
		const featured = { both: 1, 'second-old': 2, 'second-new': 2, 'third-liked': 10 };
		const marked = applyFeaturedFlags(
			items,
			Object.entries(featured).map(([itemSlug, featuredOrder]) => ({ itemSlug, featuredOrder, isActive: true }))
		);
		const expected = ['both', 'second-new', 'second-old', 'third-liked', 'file-liked', 'not-featured'];
		assert.deepEqual(order(marked), expected);
	});

	it("keeps the server's Display Order when the browser adds its own, older list", () => {
		const mark = (itemSlug: string, featuredOrder: number) => ({ itemSlug, featuredOrder, isActive: true });
		const fromServer = applyFeaturedFlags(catalogue(dated(4)), [mark('new-1', 1), mark('new-2', 2)]);
		const inBrowser = applyFeaturedFlags(fromServer, [mark('new-2', 0), mark('new-1', 1)]);
		assert.deepEqual(order(inBrowser), ['new-1', 'new-2', 'new-0', 'new-3']);
		inBrowser.forEach((item, i) => assert.equal(item, fromServer[i]));
	});

	it('a `featuredOrder` in an item or translation file does not count', () => {
		assert.ok(!('featuredOrder' in parseItemYaml('name: A\nfeatured: true\nfeaturedOrder: -1', 'a')));
		assert.deepEqual(parseItemTranslationYaml('name: A\nfeaturedOrder: -1'), { name: 'A' });
	});

	it('brings an old item people like to the first page, behind the newest', () => {
		// 12 cards a page. By date it is the last of 1001.
		const old = { slug: 'hit', age: 2000, views: 400, votes: 12, favorites: 6 };
		const place = placeOf('hit', [...dated(1000), old]);
		assert.ok(place > 1 && place <= 12, `place ${place}`);
	});

	it('keeps new items on the first page of a busy site', () => {
		const hits = Array.from({ length: 500 }, (_, i) => ({
			slug: `hit-${i}`,
			age: 300 + i,
			views: 50_000 - i * 90,
			votes: 600 - i
		}));
		const first = order(catalogue([...hits, ...dated(60)])).slice(0, 12);
		const fresh = first.filter((slug) => slug.startsWith('new-')).length;
		assert.ok(fresh >= 5 && fresh <= 8, `${fresh} new items of 12: ${first.join(' ')}`);
		assert.ok(first.includes('new-0'));
		assert.ok(first.includes('hit-0'));
	});

	it('an item that is both new and liked is ahead of those that are one of the two', () => {
		const slugs = order(
			catalogue([...dated(30), { slug: 'both', age: 3.5, votes: 9 }, { slug: 'liked', age: 700, votes: 10 }])
		);
		assert.equal(slugs[0], 'both');
	});

	it('one view does not lift an old item; a vote does more than a view', () => {
		const items = dated(300);
		assert.ok(placeOf('old', [...items, { slug: 'old', age: 2000, views: 1 }]) > 100);
		const voted = placeOf('old', [...items, { slug: 'old', age: 2000, votes: 1 }]);
		assert.ok(voted < 40, `place ${voted}`);
	});

	it('views every item has, as from a crawler, change nothing', () => {
		const fixtures = dated(60, { views: 45 });
		assert.deepEqual(
			order(catalogue(fixtures)),
			fixtures.map((f) => f.slug)
		);
	});

	it('faked views do not beat what signed-in people did', () => {
		const liked = Array.from({ length: 40 }, (_, i) => ({
			slug: `liked-${i}`,
			age: 300 + i,
			votes: 30,
			favorites: 15
		}));
		const slugs = order(catalogue([...liked, { slug: 'faked', age: 299, views: 20_000 }]));
		assert.equal(slugs.at(-1), 'faked');
	});

	it('more downvotes than upvotes count as none', () => {
		const scores = activityScores([['bad', { ...none, votes: -8 }]]);
		assert.equal(scores.get('bad'), 0);
	});

	it('does not depend on the order the items come in', () => {
		const items = catalogue(dated(80).map((f, i) => ({ ...f, views: (i * 37) % 101, votes: (i * 13) % 7 })));
		assert.deepEqual(order([...items].reverse()), order(items));
	});

	it('items that tie keep the order they came in, undated items come last', () => {
		const same = ['c', 'a', 'b'].map((slug) => ({ slug, age: 5 }));
		const items = catalogue([...same, { slug: 'newer', age: 1 }]);
		const undated = { slug: 'undated', name: 'undated' } as unknown as ItemData;
		assert.deepEqual(order([undated, ...items]), ['newer', 'c', 'a', 'b', 'undated']);
	});
});

describe('the lists that use it', () => {
	const fixtures = dated(50).map((f, i) => ({ ...f, views: (i * 37) % 301, votes: (i * 13) % 7 }));

	it('the server listing and the grid in the browser order alike', () => {
		const items = catalogue(fixtures);
		const server = sortItems(items, 'popularity').map((item) => item.slug);
		assert.notDeepEqual(
			server,
			items.map((item) => item.slug)
		);
		assert.deepEqual(
			sortGridItems(items, SORT_OPTIONS.POPULARITY).map((item) => item.slug),
			server
		);
	});

	it('without activity from the server, the counts the cards show decide', () => {
		const items = catalogue(dated(30)).map(({ popularityActivity: _activity, ...item }) => ({
			...item,
			engagement: { views: 0, votes: item.slug === 'new-29' ? 40 : 0, favorites: 0, comments: 0, avgRating: 0 }
		})) as ItemData[];
		const place = order(items).indexOf('new-29') + 1;
		assert.ok(place > 0 && place <= 5, `place ${place}`);
	});

	it("an `activity` in an item's own file neither decides the order nor gets lost", () => {
		const counts = { views: 900, votes: 40, favorites: 12, comments: 6, avgRating: 5 };
		const items = catalogue([]).concat(
			dated(30).map(({ slug, age }) => ({
				slug,
				name: slug,
				updatedAt: new Date(NOW - age * DAY),
				...(age === 29 && { activity: 'hiking', engagement: counts }),
				...(age === 28 && { activity: 100 })
			})) as unknown as ItemData[]
		);
		assert.ok(order(items).indexOf('new-29') < 3, order(items).slice(0, 5).join());
		assert.equal(order(items).at(-1), 'new-28');
		const own = attachActivity(items, {}).map((item) => (item as { activity?: unknown }).activity);
		assert.deepEqual(own.slice(-2), [100, 'hiking']);
	});

	it('a `popularityActivity` in an item or translation file does not count either', () => {
		const counts = { views: 900, votes: 40, favorites: 12, comments: 6, avgRating: 5 };
		const read = (slug: string, age: number, number: number) => {
			const file = `name: ${slug}\nupdated_at: '${new Date(NOW - age * DAY).toISOString()}'\npopularityActivity: ${number}`;
			return {
				...parseItemYaml(file, slug),
				...parseItemTranslationYaml(`popularityActivity: ${number}`)
			} as ItemData;
		};
		const items = dated(30).map(({ slug, age }) => read(slug, age, age === 28 ? 100 : 0));
		// The counts could not be read: by date.
		assert.deepEqual(
			order(attachActivity(items, undefined)),
			dated(30).map(({ slug }) => slug)
		);
		// The browser's counts still apply, also where a file says 0.
		const counted = items.map((item) => (item.slug === 'new-29' ? { ...item, engagement: counts } : item));
		assert.ok(order(counted).indexOf('new-29') < 3, order(counted).slice(0, 5).join());
		// A 0 from the server is an answer: the counts in the browser do not replace it.
		assert.equal(order(attachActivity(counted, { other: 1 })).at(-1), 'new-29');
	});

	it('an item named like a built-in property has no activity of its own', () => {
		const [item] = attachActivity([{ slug: 'constructor', name: 'Constructor' } as ItemData], { other: 2 });
		assert.equal(item.popularityActivity, 0);
	});

	it('a page sends the browser the activity of its own items only, not that of hidden ones', () => {
		const items = [{ slug: 'shown' }, { slug: 'quiet' }, { slug: 'constructor' }];
		assert.deepEqual(activityOfItems(items, { shown: 2, hidden: 5 }), { shown: 2 });
		assert.equal(activityOfItems(items, undefined), undefined);

		const page = readFileSync(join(__dirname, '../../app/[locale]/favorites/page.tsx'), 'utf8');
		assert.ok(page.includes('activity={activityOfItems(items, activity)}'));
	});

	it('the counts do not move a list the server already ordered', () => {
		const items = catalogue(fixtures);
		const withCounts = items.map((item, i) => ({
			...item,
			engagement: { views: i * 1000, votes: i, favorites: 0, comments: 0, avgRating: 0 }
		})) as ItemData[];
		assert.deepEqual(order(withCounts), order(items));
	});

	it('ranks a large catalogue fast enough for every request', () => {
		const items = catalogue(
			Array.from({ length: 6000 }, (_, i) => ({ slug: `i-${i}`, age: (i * 7919) % 900, views: (i * 31) % 500 }))
		);
		rankByPopularity(items);
		const start = performance.now();
		for (let i = 0; i < 5; i++) rankByPopularity(items);
		const each = (performance.now() - start) / 5;
		// About 5 ms on a desktop; the limit only catches a change of order of magnitude.
		assert.ok(each < 150, `${each.toFixed(1)} ms`);
	});
});
