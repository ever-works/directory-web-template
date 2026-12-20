import type { APIRequestContext } from '@playwright/test';
import { test, expect } from '../../fixtures';
import { cardSlugs } from '../../helpers/engagement-counts';
import { refreshListings } from '../../helpers/refresh-listings';

/**
 * The "Popularity" order (spec 020, docs/features/popularity-order.md): `/api/items/popularity-scores`
 * reports it with the places behind it, and the listing's pages follow it. What the order is depends
 * on the views, votes, favorites and comments in the database, so only the agreement is checked here;
 * the order itself is covered by `lib/__tests__/popularity.spec.ts`.
 */
type Ref = string | { id: string };
type Item = { slug: string; name: string; category: Ref | Ref[]; tags: Ref[] };
type Listing = { items: Item[]; total: number; perPage: number };
type Scores = {
	items: {
		slug: string;
		featured: boolean;
		featuredOrder: number | null;
		score: number;
		activity: number;
		places: { date: number };
	}[];
};

async function json<T>(request: APIRequestContext, path: string): Promise<T> {
	const response = await request.get(path);
	expect(response.status(), path).toBe(200);
	return (await response.json()) as T;
}

/** The categories and tags of an item. */
const groupsOf = ({ category, tags }: Item) =>
	[category, tags].flat().map((ref) => (typeof ref === 'string' ? ref : ref.id));

// One at a time: the last test changes the order the other ones compare.
test.describe.configure({ mode: 'default' });

test.describe('Public: the popularity order of the listing', () => {
	test("the listing's pages follow the reported order, each item once", async ({ request }) => {
		const first = await json<Listing>(request, '/api/items/listing?sort=popularity&page=1');
		test.skip(first.total === 0, 'this content repository lists no items');
		const slugs = first.items.map((item) => item.slug);
		for (let page = 2; page <= Math.min(Math.ceil(first.total / first.perPage), 4); page++) {
			const next = await json<Listing>(request, `/api/items/listing?sort=popularity&page=${page}`);
			slugs.push(...next.items.map((item) => item.slug));
		}
		expect(new Set(slugs).size).toBe(slugs.length);

		const { items } = await json<Scores>(request, '/api/items/popularity-scores?limit=100');
		expect(slugs).toEqual(items.slice(0, slugs.length).map((item) => item.slug));
	});

	test('featured items come first, then the rest, each group by its score', async ({ request }) => {
		const { items } = await json<Scores>(request, '/api/items/popularity-scores?limit=100');
		test.skip(items.length === 0, 'this content repository lists no items');
		const featured = items.filter((item) => item.featured);
		expect(items.slice(0, featured.length).every((item) => item.featured)).toBe(true);
		// The admin's, by Display Order, then those only a file features.
		const orders = featured.map((item) => item.featuredOrder ?? Number.MAX_SAFE_INTEGER);
		expect(orders).toEqual([...orders].sort((a, b) => a - b));
		const groups = [...new Set(orders)].map((order) => featured.filter((_, i) => orders[i] === order));
		for (const group of [...groups, items.filter((item) => !item.featured)]) {
			const scores = group.map((item) => item.score);
			expect(scores).toEqual([...scores].sort((a, b) => b - a));
			// Without any activity, popularity is the date order.
			if (group.every((item) => item.activity === 0)) {
				const places = group.map((item) => item.places.date);
				expect(places).toEqual([...places].sort((a, b) => a - b));
			}
		}
	});

	test('the page shows the order of the API, and keeps it once the counts are in', async ({
		adminContext,
		page,
		request
	}) => {
		await refreshListings(adminContext.request);
		const { items, total } = await json<Listing>(request, '/api/items/listing?sort=popularity&page=1');
		test.skip(total <= items.length, 'this content repository lists one page');
		const counts = page.waitForResponse((response) => response.url().includes('/api/items/engagement'));
		await page.goto('/discover/1?sort=popularity', { waitUntil: 'domcontentloaded' });
		await counts;
		const grid = page.locator('.listing-client').first();
		await expect
			.poll(async () => (await cardSlugs(grid)).slice(0, items.length))
			.toEqual(items.map((item) => item.slug));
	});

	test('items the admin features come first in their Display Order until removed, also on the cached home page', async ({
		adminPage,
		page,
		request,
		browserName
	}) => {
		test.skip(
			browserName !== 'chromium',
			'The server orders: once is enough, and two browsers would take the same items'
		);
		const { total, perPage, items } = await json<Listing>(request, '/api/items/listing?sort=popularity&page=1');
		for (let next = 2; next <= Math.ceil(total / perPage); next++) {
			items.push(...(await json<Listing>(request, `/api/items/listing?sort=popularity&page=${next}`)).items);
		}
		const ranking = async () => (await json<Scores>(request, '/api/items/popularity-scores?limit=100')).items;
		// In no category or tag of two pages, as tests running at the same time scroll through those.
		const size = (group: string) => items.filter((item) => groupsOf(item).includes(group)).length;
		const targets = items
			.slice(perPage)
			.filter((item) => groupsOf(item).every((group) => size(group) <= perPage))
			.slice(-2);
		test.skip(
			targets.length < 2 || total > 100,
			'No two items behind the first page to feature, or too many items'
		);
		const [a, b] = targets.map((item) => item.slug);
		// A site can open with another order, where a featured item does not lead.
		const opened = (await json<Listing>(request, '/api/items/listing?page=1')).items.map((item) => item.slug);
		const homeByPopularity =
			opened.join() ===
			items
				.slice(0, perPage)
				.map((item) => item.slug)
				.join();
		const home = async () => {
			await page.goto('/', { waitUntil: 'domcontentloaded' });
			const grid = page.locator('.listing-client').first();
			await expect(grid.getByTestId('listing-card').nth(perPage - 1)).toBeAttached();
			return cardSlugs(grid);
		};
		// Puts the page in the cache. It can be the one from the build, with an older order.
		await home();

		const api = '/api/admin/featured-items';
		const admin = adminPage.request;
		const ids: string[] = [];
		const feature = async ({ slug, name }: Item, featuredOrder: number) => {
			const created = await admin.post(api, { data: { itemSlug: slug, itemName: name, featuredOrder } });
			expect(created.status(), await created.text()).toBe(200);
			ids.push((await created.json()).data.id);
		};
		const expectLeading = async (...slugs: string[]) => {
			const now = await ranking();
			const featured = now.filter((item) => item.featured).map((item) => item.slug);
			expect(featured.filter((slug) => slugs.includes(slug))).toEqual(slugs);
			expect(now.slice(0, featured.length).map((item) => item.slug)).toEqual(featured);
			const leading = featured.slice(0, perPage);
			if (homeByPopularity) expect((await home()).slice(0, leading.length)).toEqual(leading);
		};
		try {
			await feature(targets[0], 2);
			await feature(targets[1], 1);
			await expectLeading(b, a);
			// As the arrows of the panel do.
			expect((await admin.put(`${api}/${ids[0]}`, { data: { featuredOrder: 0 } })).status()).toBe(200);
			await expectLeading(a, b);
		} finally {
			// Each one, also when another fails: a row that stays changes the order for the other tests.
			const removed = await Promise.allSettled(ids.map((id) => admin.delete(`${api}/${id}`)));
			expect(
				removed.map((result) => (result.status === 'fulfilled' ? result.value.status() : result.reason))
			).toEqual(ids.map(() => 200));
		}
		const first = (await ranking()).slice(0, perPage).map((item) => item.slug);
		for (const slugs of homeByPopularity ? [first, await home()] : [first]) {
			expect(slugs).not.toContain(a);
			expect(slugs).not.toContain(b);
		}
	});
});
