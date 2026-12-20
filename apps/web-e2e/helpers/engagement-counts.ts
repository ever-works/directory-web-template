import { expect, type Locator, type Page } from '@playwright/test';

/** A views count of its own for nearly every item (501 to 900), so a card with another item's count shows. */
export function viewsOf(slug: string): number {
	return 501 + [...slug].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 400, 7);
}

/** Answers the page's engagement-count requests with `views`, and returns the slugs it asked for. */
export async function answerEngagementCounts(page: Page, views: (slug: string) => number = viewsOf): Promise<string[]> {
	const asked: string[] = [];
	await page.route('**/api/items/engagement?**', async (route) => {
		const slugs = (new URL(route.request().url()).searchParams.get('slugs') ?? '').split(',');
		asked.push(...slugs);
		const metrics = Object.fromEntries(
			slugs.map((slug) => [slug, { views: views(slug), votes: 0, favorites: 0, comments: 0, avgRating: 0 }])
		);
		await route.fulfill({ json: { metrics } });
	});
	return asked;
}

/** The item cards in `scope`: a card is one link around its title and its counts. */
function cardsIn(scope: Locator): Locator {
	return scope.locator('a[href*="/items/"]').filter({ has: scope.page().locator('svg') });
}

/** The slugs of the item cards in `scope`, in page order. */
export async function cardSlugs(scope: Locator): Promise<string[]> {
	return cardsIn(scope).evaluateAll((links) =>
		links.map((link) => decodeURIComponent(new URL((link as HTMLAnchorElement).href).pathname.split('/items/')[1]))
	);
}

/** Waits until `scope` shows `count` item cards, each with its own item's views. */
export async function expectCardsWithOwnViews(
	scope: Locator,
	count: number,
	views: (slug: string) => number = viewsOf
): Promise<void> {
	// One reading for both: a second one can come while the page redraws the cards, and find none to check.
	let slugs: string[] = [];
	await expect.poll(async () => (slugs = await cardSlugs(scope)).length, { message: 'item cards shown' }).toBe(count);
	for (const slug of slugs) {
		const card = scope.locator(`a[href$="/items/${encodeURIComponent(slug)}"]`);
		await expect(card.getByText(String(views(slug)), { exact: true }), `views on the card of ${slug}`).toHaveCount(
			1
		);
	}
}
