import { test, expect, type APIRequestContext } from '@playwright/test';

/**
 * Spec 067: the public item search needs every word of the search text, in any order, in the
 * item's name, description, category or tags, ignoring case and accents.
 *
 * Runs on the CI content fixture (`.github/workflows/e2e.yml`): the approved items
 * `sample-item-one` and `sample-item-two` are named "Sample sample-item-…", described
 * "CI placeholder item sample-item-…", sit in the `productivity` category and are tagged `e2e`
 * and `sample`. Every query below found nothing before spec 067. On another catalogue the
 * tests skip.
 */

const PAGE_READY_TIMEOUT = 60_000;
const ONE = 'sample-item-one';
const TWO = 'sample-item-two';

async function search(request: APIRequestContext, q: string) {
	const response = await request.get(`/api/items/listing?page=1&lang=en&q=${encodeURIComponent(q)}`);
	expect(response.status(), `q=${q}`).toBe(200);
	const body = (await response.json()) as { items: Array<{ slug?: string }>; total: number };
	return { total: body.total, slugs: body.items.map((item) => item.slug ?? '').sort() };
}

test.describe('Public: multi-word item search (spec 067)', () => {
	test.beforeEach(async ({ request }) => {
		const { slugs } = await search(request, 'sample');
		test.skip(!slugs.includes(ONE) || !slugs.includes(TWO), 'CI fixture items are not in this catalogue');
	});

	test('words match in any order and across fields', async ({ request }) => {
		// "item-one" is in the name, "placeholder" only in the description.
		expect((await search(request, 'item-one placeholder')).slugs).toEqual([ONE]);
		expect((await search(request, 'placeholder item-one')).slugs).toEqual([ONE]);
		expect((await search(request, 'placeholder Sample')).slugs).toEqual([ONE, TWO]);
	});

	test('every word must match', async ({ request }) => {
		expect((await search(request, 'item-one zzqx-nowhere')).slugs).toEqual([]);
	});

	test('case and accents are ignored', async ({ request }) => {
		expect((await search(request, 'PLÂCEHÖLDÉR ítem-ONE')).slugs).toEqual([ONE]);
	});

	test('a tag or a category matches, alone or with other words', async ({ request }) => {
		// Neither "e2e" nor "productivity" is in a name or a description.
		expect((await search(request, 'e2e')).slugs).toEqual(expect.arrayContaining([ONE, TWO]));
		expect((await search(request, 'item-two e2e')).slugs).toEqual([TWO]);
		expect((await search(request, 'productivity item-one')).slugs).toEqual([ONE]);
	});

	test('an empty or blank search lists the same items as no search', async ({ request }) => {
		const response = await request.get('/api/items/listing?page=1&lang=en');
		expect(response.status()).toBe(200);
		const all = (await response.json()) as { total: number };
		expect((await search(request, '')).total).toBe(all.total);
		expect((await search(request, '   ')).total).toBe(all.total);
	});

	test('the discover page shows an item found by a tag and a word out of order', async ({ page }) => {
		const response = await page.goto(`/discover/1?q=${encodeURIComponent('item-two e2e')}`, {
			waitUntil: 'domcontentloaded',
			timeout: PAGE_READY_TIMEOUT
		});
		expect(response?.status() ?? 0).toBeLessThan(500);
		await expect(page.locator(`a[href*="/items/${TWO}"]`).first()).toBeVisible({ timeout: PAGE_READY_TIMEOUT });
	});
});
