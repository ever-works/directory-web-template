import { test, expect, type APIRequestContext, type Page, type Request } from '@playwright/test';

/**
 * Infinite scroll on a category page and on a paged tag page appends that listing's next page.
 *
 * `/categories/<id>` lists its category and `/tags/<id>/<n>` its tag by the path. In infinite mode
 * the grid fetches its next pages from `/api/items/listing` with the page's query string, which
 * holds neither, so scrolling appended pages of the whole catalogue: on a production build of
 * develop (2026-12-12), the 12 items appended on `/categories/project-management` were catalogue
 * page 2, none of them in the category, and `/tags/gtd/2` appended catalogue page 3. The request
 * now carries `categories=<id>` or `tags=<id>` (`buildListingPageUrl`), and the items it appends
 * are the ones the route's own next page lists, in the same order.
 *
 * The expected items are read from the grid of the next page itself (`?page=2`, `/tags/<id>/3`),
 * which renders its server slice on load in infinite mode too.
 */

const PAGE_READY_TIMEOUT = 30_000;

type ListingItem = { slug: string; category?: unknown; tags?: unknown };
type Listing = { items: ListingItem[]; total: number; perPage: number };

async function listing(request: APIRequestContext, query: string): Promise<Listing> {
	const response = await request.get(`/api/items/listing?${query}&lang=en`);
	expect(response.status()).toBe(200);
	return (await response.json()) as Listing;
}

/** Ids of a category or tag field: one value or a list, each a string or `{ id }`. */
function ids(value: unknown): string[] {
	const list = Array.isArray(value) ? value : value ? [value] : [];
	return list
		.map((entry) => (typeof entry === 'string' ? entry : (entry as { id?: unknown })?.id))
		.filter((id): id is string => typeof id === 'string' && id.length > 0);
}

/**
 * A category or tag of the first catalogue items whose listing has at least `pages` pages, or null.
 * `param` is the API filter that names it.
 */
async function findListing(
	request: APIRequestContext,
	field: 'category' | 'tags',
	param: 'categories' | 'tags',
	pages: number
): Promise<string | null> {
	const candidates = new Set<string>();
	for (const pageNumber of [1, 2, 3]) {
		for (const item of (await listing(request, `page=${pageNumber}`)).items) {
			for (const id of ids(item[field])) candidates.add(id);
		}
	}
	for (const id of candidates) {
		const { total, perPage } = await listing(request, `${param}=${encodeURIComponent(id)}&page=1`);
		if (total > perPage * (pages - 1)) return id;
	}
	return null;
}

/** Item slugs of the listing grid, in order, each once (a card can link to its item twice). */
async function gridSlugs(page: Page): Promise<string[]> {
	return page.evaluate(() => [
		...new Set(
			[...document.querySelectorAll<HTMLAnchorElement>('.listing-client a[href*="/items/"]')].map(
				(link) => new URL(link.href).pathname.split('/items/')[1]
			)
		)
	]);
}

async function openInInfiniteMode(page: Page, path: string): Promise<string[]> {
	await page.goto(path, { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT });
	await expect.poll(async () => (await gridSlugs(page)).length, { timeout: PAGE_READY_TIMEOUT }).toBeGreaterThan(0);
	// The numbered pagination is gone once the stored mode is read (after mount).
	await expect(page.locator('nav[aria-label*="pagination" i]')).toHaveCount(0);
	return gridSlugs(page);
}

/** Scrolls the grid's end into view until the next-page request goes out. */
async function scrollUntilRequest(page: Page, nextPage: number): Promise<Request> {
	const requestPromise = page.waitForRequest(
		(req) =>
			req.url().includes('/api/items/listing') &&
			new URL(req.url()).searchParams.get('page') === String(nextPage),
		{ timeout: PAGE_READY_TIMEOUT }
	);
	let sent: Request | null = null;
	void requestPromise.then((req) => (sent = req)).catch(() => undefined);
	for (let attempt = 0; attempt < 20 && !sent; attempt++) {
		await page.evaluate(() => {
			const links = document.querySelectorAll('.listing-client a[href*="/items/"]');
			links[links.length - 1]?.scrollIntoView({ block: 'end' });
			window.scrollBy(0, 150 + Math.random() * 200);
		});
		await page.waitForTimeout(400);
	}
	return requestPromise;
}

test.describe('Public: infinite scroll on category and tag pages', () => {
	test.beforeEach(async ({ page }) => {
		// `LayoutThemeContext` reads `paginationType` from localStorage after mount.
		await page.addInitScript(() => {
			try {
				localStorage.setItem('paginationType', 'infinite');
			} catch {
				/* storage disabled: the pagination check in openInInfiniteMode fails */
			}
		});
	});

	test("scrolling a category page appends the category's page 2, as /categories/<id>?page=2 lists it", async ({
		page,
		request
	}) => {
		const category = await findListing(request, 'category', 'categories', 2);
		test.skip(category === null, 'No category of the first catalogue items has two pages');
		const id = category as string;

		const expected = await openInInfiniteMode(page, `/categories/${encodeURIComponent(id)}?page=2`);
		const first = await openInInfiniteMode(page, `/categories/${encodeURIComponent(id)}`);
		expect(first).toHaveLength(12);

		const req = await scrollUntilRequest(page, 2);
		expect(new URL(req.url()).searchParams.get('categories')).toBe(id);
		const body = (await (await req.response())?.json()) as Listing;
		for (const item of body.items) {
			expect(ids(item.category), `${item.slug} is in ${id}`).toContain(id);
		}

		await expect.poll(async () => (await gridSlugs(page)).length).toBe(first.length + expected.length);
		expect((await gridSlugs(page)).slice(first.length)).toEqual(expected);
	});

	test("scrolling /tags/<id>/2 appends the tag's page 3, as /tags/<id>/3 lists it", async ({ page, request }) => {
		const tag = await findListing(request, 'tags', 'tags', 3);
		test.skip(tag === null, 'No tag of the first catalogue items has three pages');
		const id = tag as string;

		const expected = await openInInfiniteMode(page, `/tags/${encodeURIComponent(id)}/3`);
		const first = await openInInfiniteMode(page, `/tags/${encodeURIComponent(id)}/2`);
		expect(first).toHaveLength(12);

		const req = await scrollUntilRequest(page, 3);
		expect(new URL(req.url()).searchParams.get('tags')).toBe(id);
		const body = (await (await req.response())?.json()) as Listing;
		for (const item of body.items) {
			expect(ids(item.tags), `${item.slug} has tag ${id}`).toContain(id);
		}

		await expect.poll(async () => (await gridSlugs(page)).length).toBe(first.length + expected.length);
		expect((await gridSlugs(page)).slice(first.length)).toEqual(expected);
	});
});
