import { test, expect, type APIRequestContext } from '@playwright/test';
import { cardSlugs } from '../../helpers/engagement-counts';

/**
 * The "Popularity" order (spec 020, docs/features/popularity-order.md): `/api/items/popularity-scores`
 * reports it with the places behind it, and the listing's pages follow it. What the order is depends
 * on the views, votes, favorites and comments in the database, so only the agreement is checked here;
 * the order itself is covered by `lib/__tests__/popularity.spec.ts`.
 */
type Listing = { items: { slug: string }[]; total: number; perPage: number };
type Scores = {
	items: { slug: string; featured: boolean; score: number; activity: number; places: { date: number } }[];
};

async function json<T>(request: APIRequestContext, path: string): Promise<T> {
	const response = await request.get(path);
	expect(response.status(), path).toBe(200);
	return (await response.json()) as T;
}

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
		for (const group of [featured, items.filter((item) => !item.featured)]) {
			const scores = group.map((item) => item.score);
			expect(scores).toEqual([...scores].sort((a, b) => b - a));
			// Without any activity, popularity is the date order.
			if (group.every((item) => item.activity === 0)) {
				const places = group.map((item) => item.places.date);
				expect(places).toEqual([...places].sort((a, b) => a - b));
			}
		}
	});

	test('the page shows the order of the API, and keeps it once the counts are in', async ({ page, request }) => {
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
});
