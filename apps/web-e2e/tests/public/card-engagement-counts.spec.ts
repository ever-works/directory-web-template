import { test, expect, type Page } from '@playwright/test';
import { answerEngagementCounts, cardSlugs, expectCardsWithOwnViews } from '../../helpers/engagement-counts';

/**
 * Item cards outside the main listing (spec 020): the views, votes and comments of a card come from
 * `/api/items/engagement`, as on the listing. The collection, alternatives and item pages never asked,
 * so every card there said 0. The pages and items below are those of scripts/seed-ci-content.sh.
 */

const PAGE_READY_TIMEOUT = 30_000;

async function open(page: Page, path: string): Promise<void> {
	const response = await page.goto(path, { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT });
	test.skip(response?.status() === 404, `${path} is not in this content repository`);
	expect(response?.status(), path).toBe(200);
}

test.describe('Public: engagement counts on item cards', () => {
	test("a collection's cards show their items' counts", async ({ page }) => {
		await answerEngagementCounts(page);
		await open(page, '/collections/scroll-collection');

		const grid = page.locator('.listing-client');
		await expectCardsWithOwnViews(grid, 6);
		// The collection still opens in name order.
		expect(await cardSlugs(grid)).toEqual([1, 2, 3, 4, 5, 6].map((n) => `scroll-fixture-0${n}`));
	});

	test('a collection sorted by popularity follows the counts', async ({ page }) => {
		const views: Record<string, number> = {
			'scroll-fixture-01': 100,
			'scroll-fixture-02': 400,
			'scroll-fixture-03': 900,
			'scroll-fixture-04': 200,
			'scroll-fixture-05': 650,
			'scroll-fixture-06': 300
		};
		await answerEngagementCounts(page, (slug) => views[slug] ?? 0);
		await open(page, '/collections/scroll-collection');
		const grid = page.locator('.listing-client');
		await expect.poll(async () => (await cardSlugs(grid)).length, { timeout: PAGE_READY_TIMEOUT }).toBe(6);

		const trigger = page
			.locator('button[aria-haspopup="menu"]:visible')
			.filter({ hasText: /^(Popularity|Name A-Z|Name Z-A|Newest|Oldest)$/ })
			.first();
		await trigger.scrollIntoViewIfNeeded();
		// A click before the page is hydrated is lost, so click again until the menu is open.
		const popularity = page.getByRole('menuitem', { name: 'Popularity' });
		await expect(async () => {
			if (!(await popularity.isVisible())) await trigger.click();
			await expect(popularity).toBeVisible({ timeout: 2_000 });
		}).toPass({ timeout: PAGE_READY_TIMEOUT });
		await popularity.click();

		// 06 is the newest and 01 the oldest: by date alone the collection runs from 06 to 01, by views
		// alone it starts with 03. The order adds up both places (docs/features/popularity-order.md).
		await expect
			.poll(async () => cardSlugs(grid))
			.toEqual(['05', '03', '06', '02', '04', '01'].map((n) => `scroll-fixture-${n}`));
	});

	test("an alternatives page's cards show their items' counts, in both groups", async ({ page }) => {
		await answerEngagementCounts(page);
		await open(page, '/alternatives/grid-maker');

		await expectCardsWithOwnViews(page.locator('section[aria-labelledby="alternatives-open-source"]'), 2);
		await expectCardsWithOwnViews(page.locator('section[aria-labelledby="alternatives-other"]'), 1);
	});

	test('the similar items of an item page show their counts, asked for when the rail comes near', async ({
		page
	}) => {
		const asked = await answerEngagementCounts(page);
		await open(page, '/items/scroll-fixture-10');

		const heading = page.getByRole('heading', { name: /^(Alternatives to|Similar Products)/ });
		await expect(heading).toBeAttached({ timeout: PAGE_READY_TIMEOUT });
		await heading.scrollIntoViewIfNeeded();
		// The heading's block, then the rail's section around both.
		const rail = heading.locator('xpath=../..');
		// Kept from the reading that found them: the page takes the rail down for a moment while it loads.
		let similar: string[] = [];
		await expect.poll(async () => (similar = await cardSlugs(rail)).length).toBeGreaterThan(0);
		await expectCardsWithOwnViews(rail, similar.length);
		// Only the rail's own items, and each once.
		expect([...asked].sort()).toEqual([...similar].sort());
	});
});
