import type { APIRequestContext } from '@playwright/test';
import { test, expect } from '../../fixtures';
import { cardSlugs } from '../../helpers/engagement-counts';

/**
 * An item the admin features leads the "Popularity" order (spec 020) from the next visit on, also on
 * the cached home page, and goes back to its place when the admin removes it.
 */
type Ranked = { slug: string; name: string; featured: boolean };

async function ranking(request: APIRequestContext): Promise<Ranked[]> {
	const response = await request.get('/api/items/popularity-scores?limit=100');
	expect(response.status()).toBe(200);
	return (await response.json()).items;
}

test('an item the admin features comes first until it is removed', async ({ adminPage, page }) => {
	const admin = adminPage.request;
	const before = await ranking(page.request);
	// Not one of the `scroll-fixture` items: tests running at the same time compare their listings.
	const target = before.findLast((item) => !item.featured && !item.slug.startsWith('scroll-fixture-'));
	test.skip(!target || before.indexOf(target) < 12, 'No item behind the first page to feature');
	const { slug, name } = target as Ranked;
	const home = async () => {
		await page.goto('/', { waitUntil: 'domcontentloaded' });
		await expect(page.locator('.listing-client [data-testid="listing-card"]').nth(11)).toBeAttached();
		return cardSlugs(page.locator('.listing-client').first());
	};
	expect(await home()).not.toContain(slug);

	const created = await admin.post('/api/admin/featured-items', { data: { itemSlug: slug, itemName: name } });
	expect(created.status(), await created.text()).toBe(200);
	const { id } = (await created.json()).data;
	try {
		const now = await ranking(page.request);
		const featured = now.filter((item) => item.featured).map((item) => item.slug);
		expect(featured).toContain(slug);
		expect(now.slice(0, featured.length).map((item) => item.slug)).toEqual(featured);
		expect((await home()).slice(0, Math.min(featured.length, 12))).toEqual(featured.slice(0, 12));
	} finally {
		expect((await admin.delete(`/api/admin/featured-items/${id}`)).status()).toBe(200);
	}
	expect((await ranking(page.request)).map((item) => item.slug)).toEqual(before.map((item) => item.slug));
	expect(await home()).not.toContain(slug);
});
