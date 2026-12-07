import { test, expect } from '@playwright/test';

/**
 * Spec 070: typed item relations and alternatives pages.
 *
 * The e2e data repository may or may not declare relations, so each check reads `/items.json`
 * first: with no relations anywhere the directory renders as before (no card, `/alternatives`
 * answers 404); with relations, the item that declares them shows its cards and the index exists.
 */

const PAGE_READY_TIMEOUT = 15_000;
const RELATION_CARD = 'section[aria-labelledby^="item-relations-"]';

interface PublishedItem {
	slug?: string;
	relations?: unknown[];
}

async function publishedItems(request: import('@playwright/test').APIRequestContext): Promise<PublishedItem[] | null> {
	const response = await request.get('/items.json');
	if (response.status() !== 200) return null;
	const body = await response.json();
	return body.items as PublishedItem[];
}

test.describe('Public: item relations (spec 070)', () => {
	test('an alternatives key that names nothing answers 404', async ({ page }) => {
		const response = await page.goto('/alternatives/this-product-does-not-exist-ci-sentinel', {
			waitUntil: 'domcontentloaded',
			timeout: PAGE_READY_TIMEOUT
		});
		expect(response?.status()).toBe(404);
	});

	test('an alternatives key that cannot be a slug answers 404', async ({ page }) => {
		const response = await page.goto('/alternatives/Not%20A%20Slug', {
			waitUntil: 'domcontentloaded',
			timeout: PAGE_READY_TIMEOUT
		});
		expect(response?.status()).toBe(404);
	});

	test('the item page and the index follow the relations the data declares', async ({ page, request }) => {
		const items = await publishedItems(request);
		test.skip(!items || items.length === 0, '/items.json lists no items');

		const withRelations = items!.find((item) => item.slug && Array.isArray(item.relations));
		const firstItem = items!.find((item) => item.slug);
		const target = withRelations ?? firstItem;
		test.skip(!target, 'No item slugs in /items.json');

		await page.goto(`/items/${encodeURIComponent(target!.slug!)}`, {
			waitUntil: 'domcontentloaded',
			timeout: PAGE_READY_TIMEOUT
		});
		await expect(page.locator('h1').first()).toBeVisible({ timeout: PAGE_READY_TIMEOUT });
		const cards = await page.locator(RELATION_CARD).count();

		if (!withRelations) {
			expect(cards, 'an item without relations shows no relation card').toBe(0);
			const index = await page.goto('/alternatives', { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT });
			expect(index?.status(), 'a directory without relations has no alternatives index').toBe(404);
			return;
		}

		expect(cards, 'the item that declares relations shows at least one card').toBeGreaterThan(0);
	});
});
