import { type Page } from '@playwright/test';
import { test, expect } from '../../fixtures';
import { answerEngagementCounts, cardSlugs, expectCardsWithOwnViews, viewsOf } from '../../helpers/engagement-counts';

/**
 * The favorites page's cards show their items' counts (spec 020), in its three lists: the favorites,
 * the items it recommends under them and, with no favorites, the popular items. The favorites are
 * answered here: favorites-toggle.spec.ts changes the same user's real ones while this runs.
 */

async function openWithFavorites(page: Page, slugs: string[]): Promise<void> {
	await page.route('**/api/favorites', async (route) => {
		if (route.request().method() !== 'GET') return route.fallback();
		const now = new Date().toISOString();
		const favorites = slugs.map((slug) => ({
			id: `favorite-${slug}`,
			userId: 'client',
			itemSlug: slug,
			itemName: slug,
			createdAt: now,
			updatedAt: now
		}));
		return route.fulfill({ json: { success: true, favorites } });
	});
	const response = await page.goto('/favorites', { waitUntil: 'domcontentloaded' });
	test.skip(response?.status() === 404, 'Favorites are not enabled');
	expect(response?.status()).toBe(200);
}

test.describe('Client: engagement counts on the favorites page', () => {
	test('the favorites follow their counts, and they and the recommended items show them', async ({ clientPage }) => {
		const favorites = ['scroll-fixture-01', 'scroll-fixture-02', 'scroll-fixture-03'];
		const views = (slug: string) =>
			({ 'scroll-fixture-01': 100, 'scroll-fixture-02': 900, 'scroll-fixture-03': 400 })[slug] ?? viewsOf(slug);
		const asked = await answerEngagementCounts(clientPage, views);
		await openWithFavorites(clientPage, favorites);

		// Three favorites and the twelve items recommended under them.
		const main = clientPage.locator('main');
		await expectCardsWithOwnViews(main, 15, views);
		// Popularity is the order the page opens with: the most viewed is ahead of the newest, 03.
		expect((await cardSlugs(main)).slice(0, 3)).toEqual(['02', '03', '01'].map((n) => `scroll-fixture-${n}`));
		// The catalogue's other items are not asked for.
		expect([...asked].sort()).toEqual((await cardSlugs(main)).sort());
	});

	test('with no favorites, the popular items show their counts on every page', async ({ clientPage }) => {
		await answerEngagementCounts(clientPage);
		await openWithFavorites(clientPage, []);

		const main = clientPage.locator('main');
		await expectCardsWithOwnViews(main, 12);
		const firstPage = await cardSlugs(main);

		await clientPage.locator('nav[aria-label*="pagination" i]').getByText('2', { exact: true }).first().click();
		await expect.poll(async () => cardSlugs(main)).not.toEqual(firstPage);
		await expectCardsWithOwnViews(main, 12);
	});
});
