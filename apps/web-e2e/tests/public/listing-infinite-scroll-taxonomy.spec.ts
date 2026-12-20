import type { APIRequestContext, Page, Request } from '@playwright/test';
import { test, expect } from '../../fixtures';
import { refreshListings } from '../../helpers/refresh-listings';
import { SearchBar } from '../../page-objects/public/search-bar.page';

/**
 * Infinite scroll on a category page and on a paged tag page appends that listing's next page.
 *
 * `/categories/<id>` lists its category and `/tags/<id>/<n>` its tag by the path. In infinite mode
 * the grid fetches its next pages from `/api/items/listing` with the page's query string, which
 * holds neither, so scrolling appended pages of the whole catalogue: on a production build of
 * develop (2026-12-12), the 12 items appended on `/categories/project-management` were catalogue
 * page 2, none of them in the category, and `/tags/gtd/2` appended catalogue page 3. The request
 * now carries `category=<id>` or `tag=<id>` (`buildListingPageUrl`), and the items it appends
 * are the ones the route's own next page lists, in the same order.
 *
 * The expected items are read from the grid of the next page itself (`?page=2`, `/tags/<id>/3`),
 * which renders its server slice on load in infinite mode too.
 *
 * `/tags/<id>` itself shipped the whole catalogue and the browser narrowed it to the tag (3,294
 * items, 3.1 MB of HTML for `/tags/gtd` on the demo content). It now ships page 1 of the tag, as
 * `/tags/<id>/1` lists it, and scrolling asks `/api/items/listing` for the tag's next pages
 * (`tag=<id>`). Its sort control and search box write the URL (`/tags/<id>?sort=name-asc`), which
 * the route reads; they used to work on the catalogue in the browser. A tag selection other than
 * the page's tag opens the main listing with it (`/?tags=<id>,<other>`).
 *
 * The page asks for the engagement counts after it opened. When they came
 * after the reader had scrolled, the grid dropped every page but the first: 12, 24, 30 items, then
 * back to 12 for good. The counts now only fill in the cards. They were asked for the first page's
 * items only, so the cards of later pages showed 0; each loaded page now asks for its own. They
 * were also asked for with the popularity sort only, so in any other order every card showed 0.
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
 * The keys the listing filter compares (`filterItems`, apps/web/lib/utils.ts): category ids as slugs,
 * tag ids case-insensitively. Ids the YAML does not list keep their own spelling, so `Practices`
 * and `practices` are one category and `GTD` and `gtd` one tag.
 */
function categoryKey(id: string): string {
	return id
		.toLowerCase()
		.replace(/[&]/g, '')
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/(^-|-$)/g, '');
}

function tagKey(id: string): string {
	return id.toLowerCase();
}

/**
 * A category or tag of the first catalogue items whose listing has at least `pages` pages, or null.
 * `param` is the API filter that names it.
 */
async function findListing(
	request: APIRequestContext,
	field: 'category' | 'tags',
	param: 'categories' | 'tags',
	pages: number,
	maxTotal = Number.POSITIVE_INFINITY
): Promise<string | null> {
	const candidates = new Set<string>();
	for (const pageNumber of [1, 2, 3]) {
		for (const item of (await listing(request, `page=${pageNumber}`)).items) {
			// Ids with a comma would be split by the comma-separated filter used to count them.
			for (const id of ids(item[field])) if (!id.includes(',')) candidates.add(id);
		}
	}
	for (const id of candidates) {
		const { total, perPage } = await listing(request, `${param}=${encodeURIComponent(id)}&page=1`);
		if (total > perPage * (pages - 1) && total <= maxTotal) return id;
	}
	return null;
}

/**
 * Item slugs of the listing grid, one per card, in order. A card can link to its item twice, so each
 * card gives its first item link; a card shown twice gives its slug twice, so a page appended twice
 * fails the count and order checks.
 */
async function gridSlugs(page: Page): Promise<string[]> {
	return page.evaluate(() =>
		[...document.querySelectorAll('.listing-client [data-testid="listing-card"]')]
			.map((card) => card.querySelector<HTMLAnchorElement>('a[href*="/items/"]'))
			.filter((link): link is HTMLAnchorElement => link !== null)
			.map((link) => new URL(link.href).pathname.split('/items/')[1])
	);
}

/** Cards in the listing grid, one per item shown (duplicates included). */
async function cardCount(page: Page): Promise<number> {
	return page.locator('.listing-client [data-testid="listing-card"]').count();
}

/** Scrolls down to the end of the page the way a wheel does, so the load-more sentinel is crossed. */
async function scrollToEnd(page: Page): Promise<void> {
	for (let step = 0; step < 200; step++) {
		await page.mouse.wheel(0, 300);
		await page.waitForTimeout(100);
		const atEnd = await page.evaluate(() => window.innerHeight + window.scrollY >= document.body.scrollHeight - 5);
		if (atEnd) return;
	}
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
			const links = document.querySelectorAll('.listing-client [data-testid="listing-card"] a[href*="/items/"]');
			links[links.length - 1]?.scrollIntoView({ block: 'end' });
			window.scrollBy(0, 150 + Math.random() * 200);
		});
		await page.waitForTimeout(400);
	}
	return requestPromise;
}

// These tests compare the pages with the API.
test.beforeEach(({ adminContext }) => refreshListings(adminContext.request));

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
		expect(new URL(req.url()).searchParams.get('category')).toBe(id);
		const body = (await (await req.response())?.json()) as Listing;
		for (const item of body.items) {
			expect(ids(item.category).map(categoryKey), `${item.slug} is in ${id}`).toContain(categoryKey(id));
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
		expect(new URL(req.url()).searchParams.get('tag')).toBe(id);
		const body = (await (await req.response())?.json()) as Listing;
		for (const item of body.items) {
			expect(ids(item.tags).map(tagKey), `${item.slug} has tag ${id}`).toContain(tagKey(id));
		}

		await expect.poll(async () => (await gridSlugs(page)).length).toBe(first.length + expected.length);
		expect((await gridSlugs(page)).slice(first.length)).toEqual(expected);
	});

	test("scrolling /tags/<id> appends the tag's pages from /api/items/listing?tag=<id>, each item once", async ({
		page,
		request
	}) => {
		const tag = await findListing(request, 'tags', 'tags', 2, 60);
		test.skip(tag === null, 'No tag of the first catalogue items has 13 to 60 items');
		const id = tag as string;
		const { total } = await listing(request, `tags=${encodeURIComponent(id)}&page=1`);
		const requests: string[] = [];
		page.on('request', (req) => {
			if (req.url().includes('/api/items/listing')) requests.push(req.url());
		});

		const expected = await openInInfiniteMode(page, `/tags/${encodeURIComponent(id)}/2`);
		requests.length = 0;
		const first = await openInInfiniteMode(page, `/tags/${encodeURIComponent(id)}`);
		// Page 1 only: the server no longer ships the catalogue for the browser to narrow.
		expect(first).toHaveLength(12);
		expect(requests).toEqual([]);

		const req = await scrollUntilRequest(page, 2);
		expect(new URL(req.url()).searchParams.get('tag')).toBe(id);
		const body = (await (await req.response())?.json()) as Listing;
		for (const item of body.items) {
			expect(ids(item.tags).map(tagKey), `${item.slug} has tag ${id}`).toContain(tagKey(id));
		}
		await expect
			.poll(async () => (await gridSlugs(page)).length)
			.toBeGreaterThanOrEqual(first.length + expected.length);
		expect((await gridSlugs(page)).slice(first.length, first.length + expected.length)).toEqual(expected);

		await expect
			.poll(
				async () => {
					await scrollToEnd(page);
					return (await gridSlugs(page)).length;
				},
				{ timeout: 60_000 }
			)
			.toBe(total);
		await scrollToEnd(page);
		const slugs = await gridSlugs(page);
		expect(await cardCount(page)).toBe(total);
		expect(new Set(slugs).size).toBe(total);
		for (const url of requests) expect(new URL(url).searchParams.get('tag')).toBe(id);
	});

	/**
	 * A tag's listing whose last item becomes the first once page 1 is shown, as after a new popularity
	 * count: page 2 starts with the last item of page 1, and the one that moved up is on a page the
	 * visitor already has. The pages in `failing` answer with an error.
	 */
	async function changeOrderAfterPageOne(page: Page, request: APIRequestContext) {
		const tag = await findListing(request, 'tags', 'tags', 2, 60);
		test.skip(tag === null, 'No tag of the first catalogue items has 13 to 60 items');
		const id = tag as string;
		const { total, perPage, items } = await listing(request, `tags=${encodeURIComponent(id)}&page=1`);
		for (let next = 2; items.length < total; next++) {
			const { items: more } = await listing(request, `tags=${encodeURIComponent(id)}&page=${next}`);
			expect(more.length, `items on page ${next}`).toBeGreaterThan(0);
			items.push(...more);
		}

		const failing = new Set<number>();
		const changed = [items[total - 1], ...items.slice(0, total - 1)];
		await page.route('**/api/items/listing?**', (route) => {
			const asked = Number(new URL(route.request().url()).searchParams.get('page'));
			if (failing.has(asked)) return route.fulfill({ status: 500, json: { error: 'test' } });
			return route.fulfill({
				json: { items: changed.slice((asked - 1) * perPage, asked * perPage), total, page: asked, perPage }
			});
		});
		const first = await openInInfiniteMode(page, `/tags/${encodeURIComponent(id)}`);
		return { first, total, slugs: items.map((item) => item.slug), failing };
	}

	async function scrollUntil(page: Page, cards: number): Promise<void> {
		await expect
			.poll(
				async () => {
					await scrollToEnd(page);
					return cardCount(page);
				},
				{ timeout: 60_000 }
			)
			.toBe(cards);
	}

	test('when the order changes after the page opened, each item still shows once', async ({ page, request }) => {
		const { first, total, slugs } = await changeOrderAfterPageOne(page, request);
		await scrollUntil(page, total);

		const shown = await gridSlugs(page);
		expect(shown.slice(0, first.length)).toEqual(first);
		expect([...shown].sort()).toEqual([...slugs].sort());
	});

	test('an item that moved up can still be loaded at the end when its page failed', async ({ page, request }) => {
		const { total, slugs, failing } = await changeOrderAfterPageOne(page, request);
		failing.add(1);
		await scrollUntil(page, total - 1);
		expect(await gridSlugs(page)).not.toContain(slugs[total - 1]);

		const retry = page.getByRole('button', { name: 'Retry', exact: true });
		await expect(retry).toBeVisible();
		failing.clear();
		// The click scrolls to the button, which can make the list try again itself and remove the button.
		await expect(async () => {
			if (await retry.isVisible()) await retry.click({ timeout: 1000 });
			expect([...(await gridSlugs(page))].sort()).toEqual([...slugs].sort());
		}).toPass({ timeout: 30_000 });
		await expect(retry).toHaveCount(0);
	});

	for (const [order, query] of [
		['in the default order', ''],
		['sorted by name', '?sort=name-asc']
	]) {
		test(`engagement counts that arrive after scrolling keep the loaded pages and show on every card, ${order}`, async ({
			page,
			request
		}) => {
			const tag = await findListing(request, 'tags', 'tags', 2, 60);
			test.skip(tag === null, 'No tag of the first catalogue items has 13 to 60 items');
			const id = tag as string;
			const { total } = await listing(request, `tags=${encodeURIComponent(id)}&page=1`);

			// Every count is 734, sent when the test says so.
			let sendCounts: () => void = () => undefined;
			const countsSent = new Promise<void>((resolve) => (sendCounts = resolve));
			await page.route('**/api/items/engagement?**', async (route) => {
				const slugs = (new URL(route.request().url()).searchParams.get('slugs') ?? '').split(',');
				await countsSent;
				const counts = { views: 734, votes: 734, favorites: 734, comments: 734, avgRating: 0 };
				await route.fulfill({ json: { metrics: Object.fromEntries(slugs.map((slug) => [slug, counts])) } });
			});

			await openInInfiniteMode(page, `/tags/${encodeURIComponent(id)}${query}`);
			await expect
				.poll(
					async () => {
						await scrollToEnd(page);
						return cardCount(page);
					},
					{ timeout: 60_000 }
				)
				.toBe(total);
			const loaded = await gridSlugs(page);
			const cardsWithCounts = page
				.locator('.listing-client [data-testid="listing-card"]')
				.filter({ has: page.getByText('734', { exact: true }) });
			await expect(cardsWithCounts).toHaveCount(0);

			sendCounts();

			await expect(cardsWithCounts).toHaveCount(total);
			expect(await gridSlugs(page)).toEqual(loaded);
		});
	}
});

test.describe('Public: /tags/<id> in standard pagination', () => {
	test("shows the tag's first page under a bar of the tag's pages, not the catalogue's", async ({
		page,
		request
	}) => {
		const tag = await findListing(request, 'tags', 'tags', 2, 60);
		test.skip(tag === null, 'No tag of the first catalogue items has 13 to 60 items');
		const id = tag as string;
		const { total, perPage } = await listing(request, `tags=${encodeURIComponent(id)}&page=1`);

		await page.goto(`/tags/${encodeURIComponent(id)}`, {
			waitUntil: 'domcontentloaded',
			timeout: PAGE_READY_TIMEOUT
		});
		const nav = page.locator('nav[aria-label*="pagination" i]').first();
		await expect(nav).toBeVisible({ timeout: PAGE_READY_TIMEOUT });
		expect(await cardCount(page)).toBe(perPage);
		const pageNumbers = (await nav.innerText()).match(/\d+/g)?.map(Number) ?? [];
		expect(Math.max(...pageNumbers)).toBe(Math.ceil(total / perPage));

		// Page 2 is the server's `/tags/<id>/2`, as from `/tags/<id>/1`.
		const other = await page.context().newPage();
		await other.goto(`/tags/${encodeURIComponent(id)}/2`, { waitUntil: 'domcontentloaded' });
		await expect
			.poll(async () => (await gridSlugs(other)).length, { timeout: PAGE_READY_TIMEOUT })
			.toBeGreaterThan(0);
		const expected = await gridSlugs(other);
		await other.close();

		await nav.getByText('2', { exact: true }).first().click();
		await expect
			.poll(() => decodeURIComponent(new URL(page.url()).pathname), { timeout: PAGE_READY_TIMEOUT })
			.toBe(`/tags/${id}/2`);
		await expect.poll(async () => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT }).toEqual(expected);
	});

	test("the sort control writes /tags/<id>?sort=… and the server's sorted first page shows", async ({
		page,
		request
	}) => {
		const tag = await findListing(request, 'tags', 'tags', 2, 60);
		test.skip(tag === null, 'No tag of the first catalogue items has 13 to 60 items');
		const id = tag as string;
		const sorted = await listing(request, `tag=${encodeURIComponent(id)}&sort=name-desc&page=1`);

		await page.goto(`/tags/${encodeURIComponent(id)}`, {
			waitUntil: 'domcontentloaded',
			timeout: PAGE_READY_TIMEOUT
		});
		await expect.poll(async () => (await gridSlugs(page)).length, { timeout: PAGE_READY_TIMEOUT }).toBe(12);

		// The sidebar's sort control (the e2e content's default sort is popularity).
		const trigger = page
			.locator('button[aria-haspopup="menu"]:visible')
			.filter({ hasText: /^(Popularity|Name A-Z|Name Z-A|Newest|Oldest)$/ })
			.first();
		await trigger.scrollIntoViewIfNeeded();
		await trigger.click();
		await page.getByRole('menuitem', { name: 'Name Z-A' }).click();

		await expect
			.poll(() => new URL(page.url()).searchParams.get('sort'), { timeout: PAGE_READY_TIMEOUT })
			.toBe('name-desc');
		expect(decodeURIComponent(new URL(page.url()).pathname)).toBe(`/tags/${id}`);
		expect(new URL(page.url()).searchParams.get('tags')).toBeNull();
		await expect
			.poll(async () => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT })
			.toEqual(sorted.items.map((item) => item.slug));
		await expect(trigger).toHaveText('Name Z-A');

		// Page 2 keeps the sort and the tag: `/tags/<id>/2?sort=name-desc` lists the tag's sorted page 2.
		const sortedPage2 = await listing(request, `tag=${encodeURIComponent(id)}&sort=name-desc&page=2`);
		const nav = page.locator('nav[aria-label*="pagination" i]').first();
		await nav.getByText('2', { exact: true }).first().click();
		await expect
			.poll(() => decodeURIComponent(new URL(page.url()).pathname), { timeout: PAGE_READY_TIMEOUT })
			.toBe(`/tags/${id}/2`);
		await expect
			.poll(async () => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT })
			.toEqual(sortedPage2.items.map((item) => item.slug));
		// It stays there: the tag is still the filter state's tag on page 2.
		await page.waitForTimeout(1_500);
		expect(decodeURIComponent(new URL(page.url()).pathname)).toBe(`/tags/${id}/2`);
		expect(new URL(page.url()).searchParams.get('sort')).toBe('name-desc');
	});

	test("a link to /tags/<id>/2 with filters stays there; a sort picked then opens the tag's first page", async ({
		page,
		request
	}) => {
		const tag = await findListing(request, 'tags', 'tags', 2, 60);
		test.skip(tag === null, 'No tag of the first catalogue items has 13 to 60 items');
		const id = tag as string;
		const pageTwo = await listing(request, `tag=${encodeURIComponent(id)}&sort=name-desc&page=2`);
		const sorted = await listing(request, `tag=${encodeURIComponent(id)}&sort=name-asc&page=1`);

		// Another key, and `sort` before it: the filters it shows are what the state copies, so it stays.
		await page.goto(`/tags/${encodeURIComponent(id)}/2?sort=name-desc&utm_source=e2e`, {
			waitUntil: 'domcontentloaded',
			timeout: PAGE_READY_TIMEOUT
		});
		await expect
			.poll(async () => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT })
			.toEqual(pageTwo.items.map((item) => item.slug));
		await page.waitForTimeout(1500);
		expect(decodeURIComponent(new URL(page.url()).pathname)).toBe(`/tags/${id}/2`);

		const trigger = page
			.locator('button[aria-haspopup="menu"]:visible')
			.filter({ hasText: /^(Popularity|Name A-Z|Name Z-A|Newest|Oldest)$/ })
			.first();
		await trigger.scrollIntoViewIfNeeded();
		await trigger.click();
		await page.getByRole('menuitem', { name: 'Name A-Z' }).click();

		// The server slices the page the path names: staying on page 2 of a narrower listing could be empty.
		await expect
			.poll(() => decodeURIComponent(new URL(page.url()).pathname), { timeout: PAGE_READY_TIMEOUT })
			.toBe(`/tags/${id}`);
		await expect
			.poll(async () => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT })
			.toEqual(sorted.items.map((item) => item.slug));
	});

	test("the search box writes /tags/<id>?q=… keeping its focus, and the tag's matches show", async ({
		page,
		request
	}) => {
		const tag = await findListing(request, 'tags', 'tags', 2, 60);
		test.skip(tag === null, 'No tag of the first catalogue items has 13 to 60 items');
		const id = tag as string;
		// A word of the tag's first item: it matches that item, and the tag narrows it.
		const first = (await listing(request, `tag=${encodeURIComponent(id)}&page=1`)).items[0];
		const word = first.slug.split('-').find((part) => /^[a-z]{4,}$/.test(part));
		test.skip(!word, 'The first item of the tag has no plain word in its slug');
		const expected = await listing(request, `tag=${encodeURIComponent(id)}&q=${word}&page=1`);

		const input = new SearchBar(page).input;
		await expect(async () => {
			await page.goto(`/tags/${encodeURIComponent(id)}`, {
				waitUntil: 'domcontentloaded',
				timeout: PAGE_READY_TIMEOUT
			});
			await expect(input).toBeVisible({ timeout: PAGE_READY_TIMEOUT });
			// Typed once React has hydrated the box (text typed before that is reset).
			await expect
				.poll(() => input.evaluate((el) => Object.keys(el).some((key) => key.startsWith('__reactProps$'))), {
					timeout: PAGE_READY_TIMEOUT
				})
				.toBe(true);
			await input.click();
			// `page.keyboard` types into whatever has the focus, so a lost focus loses the rest.
			await page.keyboard.type((word as string).slice(0, 3));
			await expect(page).toHaveURL(/[?&]q=/, { timeout: 10_000 });
		}).toPass({ timeout: 45_000 });
		// `/tags/<id>` is the cached twin and `/tags/<id>?q=…` the dynamic route: the box keeps the focus.
		await expect(input).toBeFocused();
		await page.keyboard.type((word as string).slice(3));
		await expect(input).toHaveValue(word as string);
		await expect.poll(() => new URL(page.url()).searchParams.get('q'), { timeout: PAGE_READY_TIMEOUT }).toBe(word);
		expect(decodeURIComponent(new URL(page.url()).pathname)).toBe(`/tags/${id}`);
		expect(new URL(page.url()).searchParams.get('tags')).toBeNull();
		await expect
			.poll(async () => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT })
			.toEqual(expected.items.map((item) => item.slug));
	});
});

test.describe('Public: a tag selection that reaches outside /tags/<id>', () => {
	// The page ships only its tag's items, so these open the main listing with the selection.
	async function openTag(page: Page, request: APIRequestContext): Promise<string> {
		const tag = await findListing(request, 'tags', 'tags', 2, 60);
		test.skip(tag === null, 'No tag of the first catalogue items has 13 to 60 items');
		const id = tag as string;
		await page.goto(`/tags/${encodeURIComponent(id)}`, {
			waitUntil: 'domcontentloaded',
			timeout: PAGE_READY_TIMEOUT
		});
		await expect.poll(async () => (await gridSlugs(page)).length, { timeout: PAGE_READY_TIMEOUT }).toBe(12);
		// The cards are in the server's HTML: a click before React runs is lost, and the test clicks once.
		const clearAll = page.getByRole('button', { name: 'Clear All', exact: true }).first();
		await expect
			.poll(() => clearAll.evaluate((el) => Object.keys(el).some((key) => key.startsWith('__reactProps$'))), {
				timeout: PAGE_READY_TIMEOUT
			})
			.toBe(true);
		return id;
	}

	test('picking a second tag in the tag bar opens /?tags=<id>,<other> and its listing', async ({ page, request }) => {
		const id = await openTag(page, request);

		// The desktop tag bar: the path's tag is selected, the first unselected tag button is another tag.
		const bar = page.locator('[data-tags-wrapper]:visible').first();
		await expect(bar).toBeVisible({ timeout: PAGE_READY_TIMEOUT });
		// (A selected tag button is drawn dark, `bg-[#0a0a0a]`.)
		const other = bar.locator('button:has([data-tag-label]):not([class*="#0a0a0a"])').first();
		await other.click();

		await expect.poll(() => new URL(page.url()).pathname, { timeout: PAGE_READY_TIMEOUT }).toBe('/');
		const selected = (new URL(page.url()).searchParams.get('tags') ?? '').split(',').filter(Boolean);
		expect(selected).toHaveLength(2);
		expect(selected.map(tagKey)).toContain(tagKey(id));
		const expected = await listing(request, `tags=${encodeURIComponent(selected.join(','))}&page=1`);
		await expect
			.poll(async () => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT })
			.toEqual(expected.items.map((item) => item.slug));
	});

	test('Clear All opens the whole catalogue at /', async ({ page, request }) => {
		await openTag(page, request);
		const catalogue = await listing(request, 'page=1');

		await page.getByRole('button', { name: 'Clear All', exact: true }).first().click();

		await expect.poll(() => new URL(page.url()).pathname, { timeout: PAGE_READY_TIMEOUT }).toBe('/');
		expect(new URL(page.url()).search).toBe('');
		await expect
			.poll(async () => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT })
			.toEqual(catalogue.items.map((item) => item.slug));
	});
});

test.describe('Public: a tag page named by its display name', () => {
	test("/tags/Open%20Source and its page 2 keep listing the tag's items once the filters load", async ({
		page,
		request
	}) => {
		const first = await listing(request, 'tag=open-source&page=1');
		test.skip(first.total === 0, 'No item carries the tag open-source in this content');
		const pages = first.total > first.perPage ? [1, 2] : [1];
		for (const pageNumber of pages) {
			const expected = pageNumber === 1 ? first : await listing(request, `tag=open-source&page=${pageNumber}`);
			const slugs = expected.items.map((item) => item.slug);
			await page.goto(pageNumber === 1 ? '/tags/Open%20Source' : `/tags/Open%20Source/${pageNumber}`, {
				waitUntil: 'domcontentloaded',
				timeout: PAGE_READY_TIMEOUT
			});
			await expect.poll(async () => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT }).toEqual(slugs);
			// The parser copies the path's tag into the filter state after hydration: the id the
			// route resolved ("open-source"), which the items carry, not the name "Open Source".
			await page.waitForTimeout(1500);
			expect(await gridSlugs(page)).toEqual(slugs);
		}
	});
});
