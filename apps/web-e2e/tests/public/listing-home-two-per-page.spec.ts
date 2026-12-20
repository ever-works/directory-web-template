import type { APIRequestContext, Page } from '@playwright/test';
import { test, expect } from '../../fixtures';
import { refreshListings } from '../../helpers/refresh-listings';

/**
 * On the HOME_TWO layout, a listing the server slices pages like the server does, whatever page
 * size the visitor chose.
 *
 * HOME_TWO hands the listing grid the visitor's page size (`itemsPerPage`, kept in localStorage),
 * while the server slices discover, `/categories/<id>` and `/tags/<id>/<n>`, and
 * `/api/items/listing`, into pages of 12. The grid counted the server's pages and asked for the
 * next one in the visitor's size. On a production build of develop (2026-12-13) with 24 per page,
 * the bar of `/categories/project-management` (64 items) ended at page 3 of 6, `/` at page 138 of
 * 275, and infinite scroll stopped after 36 of the category's items and loaded nothing on
 * `/tags/gtd/2`; with 6 per page the bars ran on to page 11, 549 and 7, past the server's last
 * page, onto empty pages. The grid now pages a server-sliced listing by the server's page size
 * (`listingGridPerPage`).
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
		.filter((id): id is string => typeof id === 'string' && id.length > 0 && !id.includes(','));
}

/**
 * A category or tag of the first catalogue items whose listing has at least `pages` server pages
 * and at most `maxTotal` items, or null. `param` is the single-id API filter that names it.
 */
async function findListing(
	request: APIRequestContext,
	field: 'category' | 'tags',
	param: 'category' | 'tag',
	pages: number,
	maxTotal: number
): Promise<{ id: string; total: number; perPage: number } | null> {
	const candidates = new Set<string>();
	for (const pageNumber of [1, 2, 3]) {
		for (const item of (await listing(request, `page=${pageNumber}`)).items) {
			for (const id of ids(item[field])) candidates.add(id);
		}
	}
	for (const id of candidates) {
		const { total, perPage } = await listing(request, `${param}=${encodeURIComponent(id)}&page=1`);
		if (total > perPage * (pages - 1) && total <= maxTotal) return { id, total, perPage };
	}
	return null;
}

/** Item slugs of the listing grid, one per card, in order (a card shown twice counts twice). */
async function gridSlugs(page: Page): Promise<string[]> {
	return page.evaluate(() =>
		[...document.querySelectorAll('.listing-client [data-testid="listing-card"]')]
			.map((card) => card.querySelector<HTMLAnchorElement>('a[href*="/items/"]'))
			.filter((link): link is HTMLAnchorElement => link !== null)
			.map((link) => new URL(link.href).pathname.split('/items/')[1])
	);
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

/** The HOME_TWO layout, a pagination mode and a page size, as `LayoutThemeContext` reads them after mount. */
async function storeHomeTwo(page: Page, paginationType: 'standard' | 'infinite', itemsPerPage: number): Promise<void> {
	await page.addInitScript(
		([mode, size]) => {
			try {
				localStorage.setItem('layoutHome', 'Home_Two');
				localStorage.setItem('paginationType', mode);
				localStorage.setItem('itemsPerPage', size);
			} catch {
				/* storage disabled: the layout and mode checks below fail */
			}
		},
		[paginationType, String(itemsPerPage)] as const
	);
}

async function openListing(page: Page, path: string): Promise<void> {
	await page.goto(path, { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT });
	await expect.poll(async () => (await gridSlugs(page)).length, { timeout: PAGE_READY_TIMEOUT }).toBeGreaterThan(0);
	// HOME_TWO's sticky filter bar (`home-two-layout.tsx`), which HOME_ONE does not render: the
	// stored layout is read after mount.
	await expect(page.locator('.sticky.top-16').first()).toBeVisible({ timeout: PAGE_READY_TIMEOUT });
}

/** The highest page number in the pagination bar, once it shows the stored page size's count. */
async function barLastPage(page: Page): Promise<number> {
	const nav = page.locator('nav[aria-label*="pagination" i]').first();
	await expect(nav).toBeVisible({ timeout: PAGE_READY_TIMEOUT });
	// The stored page size is read after mount; let the bar settle on it.
	await page.waitForTimeout(1_000);
	const numbers = (await nav.innerText()).match(/\d+/g)?.map(Number) ?? [];
	return Math.max(...numbers);
}

// These tests compare the pages with the API.
test.beforeEach(({ adminContext }) => refreshListings(adminContext.request));

for (const itemsPerPage of [24, 6]) {
	test.describe(`Public: HOME_TWO with ${itemsPerPage} items per page, standard pagination`, () => {
		test.beforeEach(async ({ page }) => {
			await storeHomeTwo(page, 'standard', itemsPerPage);
		});

		test("the home listing's bar ends at the server's last page", async ({ page, request }) => {
			const { total, perPage } = await listing(request, 'page=1');
			test.skip(total <= perPage * 2, 'The catalogue has fewer than three pages');

			await openListing(page, '/');
			expect((await gridSlugs(page)).length).toBe(perPage);
			expect(await barLastPage(page)).toBe(Math.ceil(total / perPage));
		});

		test("a category's bar ends at its last server page", async ({ page, request }) => {
			const found = await findListing(request, 'category', 'category', 3, Number.POSITIVE_INFINITY);
			test.skip(found === null, 'No category of the first catalogue items has three pages');
			const { id, total, perPage } = found as { id: string; total: number; perPage: number };

			await openListing(page, `/categories/${encodeURIComponent(id)}`);
			expect((await gridSlugs(page)).length).toBe(perPage);
			expect(await barLastPage(page)).toBe(Math.ceil(total / perPage));
		});

		test("a tag's bar ends at its last server page, which lists the tag's last items", async ({
			page,
			request
		}) => {
			const found = await findListing(request, 'tags', 'tag', 3, Number.POSITIVE_INFINITY);
			test.skip(found === null, 'No tag of the first catalogue items has three pages');
			const { id, total, perPage } = found as { id: string; total: number; perPage: number };
			const lastPage = Math.ceil(total / perPage);

			await openListing(page, `/tags/${encodeURIComponent(id)}/1`);
			expect(await barLastPage(page)).toBe(lastPage);

			// The bar's page buttons (HeroUI `data-slot="item"`; the current page's number is also drawn
			// in a `cursor` overlay).
			await page
				.locator('nav[aria-label*="pagination" i] [data-slot="item"]')
				.filter({ hasText: new RegExp(`^${lastPage}$`) })
				.first()
				.click();
			await expect.poll(() => new URL(page.url()).pathname).toBe(`/tags/${encodeURIComponent(id)}/${lastPage}`);
			await expect
				.poll(async () => (await gridSlugs(page)).length, { timeout: PAGE_READY_TIMEOUT })
				.toBe(total - perPage * (lastPage - 1));
		});
	});
}

test.describe('Public: HOME_TWO with 24 items per page, infinite scroll', () => {
	// Finding a listing, opening it and the 90 s scroll poll must fit in the test's own time.
	test.describe.configure({ timeout: 180_000 });

	test.beforeEach(async ({ page }) => {
		await storeHomeTwo(page, 'infinite', 24);
	});

	test('scrolling a category shows each of its items once, in server pages', async ({ page, request }) => {
		const found = await findListing(request, 'category', 'category', 4, 120);
		test.skip(found === null, 'No category of the first catalogue items has 37 to 120 items');
		const { id, total, perPage } = found as { id: string; total: number; perPage: number };
		const requested: number[] = [];
		page.on('request', (req) => {
			if (req.url().includes('/api/items/listing')) requested.push(Number(new URL(req.url()).searchParams.get('page')));
		});

		await openListing(page, `/categories/${encodeURIComponent(id)}`);
		await expect(page.locator('nav[aria-label*="pagination" i]')).toHaveCount(0);
		expect((await gridSlugs(page)).length).toBe(perPage);

		await expect
			.poll(
				async () => {
					await scrollToEnd(page);
					return (await gridSlugs(page)).length;
				},
				{ timeout: 90_000 }
			)
			.toBe(total);
		const shown = await gridSlugs(page);
		expect(new Set(shown).size).toBe(total);
		// Never a page past the server's last.
		expect(Math.max(...requested)).toBe(Math.ceil(total / perPage));
	});

	test('scrolling /tags/<id>/2 appends the rest of the tag', async ({ page, request }) => {
		const found = await findListing(request, 'tags', 'tag', 3, 120);
		test.skip(found === null, 'No tag of the first catalogue items has 25 to 120 items');
		const { id, total, perPage } = found as { id: string; total: number; perPage: number };

		await openListing(page, `/tags/${encodeURIComponent(id)}/2`);
		const first = await gridSlugs(page);
		expect(first).toHaveLength(perPage);

		await expect
			.poll(
				async () => {
					await scrollToEnd(page);
					return (await gridSlugs(page)).length;
				},
				{ timeout: 90_000 }
			)
			.toBe(total - perPage);
		expect(new Set(await gridSlugs(page)).size).toBe(total - perPage);
	});
});

test.describe('Public: HOME_TWO with 24 items per page, /tags/<id>', () => {
	test.beforeEach(async ({ page }) => {
		await storeHomeTwo(page, 'standard', 24);
	});

	test("/tags/<id> pages by the server's size, as its numbered pages do", async ({ page, request }) => {
		// `/tags/<id>` ships page 1 of the tag, sliced on the server as `/tags/<id>/<n>` is, so the grid
		// pages it by the server's PER_PAGE. It paged by the visitor's 24 while the route shipped the
		// whole catalogue and the browser narrowed it to the tag.
		const found = await findListing(request, 'tags', 'tag', 3, 60);
		test.skip(found === null, 'No tag of the first catalogue items has 25 to 60 items');
		const { id, total, perPage } = found as { id: string; total: number; perPage: number };

		await openListing(page, `/tags/${encodeURIComponent(id)}`);
		await expect.poll(async () => (await gridSlugs(page)).length, { timeout: PAGE_READY_TIMEOUT }).toBe(perPage);
		expect(await barLastPage(page)).toBe(Math.ceil(total / perPage));
	});
});
