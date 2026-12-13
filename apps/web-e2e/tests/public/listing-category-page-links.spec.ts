import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

/**
 * The numbered pagination bar of a category page opens that category's pages.
 *
 * `/categories/<id>` reads its page from `?page=<n>` (its canonical and JSON-LD name page 2 on as
 * `?page=<n>`) and has no page segment. The bar built `<basePath>/<n>`, as it does for
 * `/discover/<n>` and `/tags/<id>/<n>`: on a production build of develop (2026-12-13), clicking page 2
 * on `/categories/project-management` (64 items, 6 pages) opened `/categories/project-management/2`,
 * a 404, on HOME_ONE and HOME_TWO alike. The bar now opens `?page=<n>`, keeps the filters in the
 * URL, and opens page 1 as the plain `/categories/<id>`, which the cached twin serves.
 *
 * Each page's items are checked against `/api/items/listing?category=<id>&page=<n>`, the same
 * filter and sort the category route applies.
 */

const PAGE_READY_TIMEOUT = 30_000;

type ListingItem = { slug: string; category?: unknown };
type Listing = { items: ListingItem[]; total: number; perPage: number };

async function listing(request: APIRequestContext, query: string): Promise<Listing> {
	const response = await request.get(`/api/items/listing?${query}&lang=en`);
	expect(response.status()).toBe(200);
	return (await response.json()) as Listing;
}

/** Category ids of an item: one value or a list, each a string or `{ id }`. */
function ids(value: unknown): string[] {
	const list = Array.isArray(value) ? value : value ? [value] : [];
	return list
		.map((entry) => (typeof entry === 'string' ? entry : (entry as { id?: unknown })?.id))
		.filter((id): id is string => typeof id === 'string' && id.length > 0);
}

/** A category of the first catalogue items with at least `pages` pages, or null. */
async function findCategory(request: APIRequestContext, pages: number): Promise<string | null> {
	const candidates = new Set<string>();
	for (const pageNumber of [1, 2, 3]) {
		for (const item of (await listing(request, `page=${pageNumber}`)).items) {
			for (const id of ids(item.category)) candidates.add(id);
		}
	}
	for (const id of candidates) {
		const { total, perPage } = await listing(request, `category=${encodeURIComponent(id)}&page=1`);
		if (total > perPage * (pages - 1)) return id;
	}
	return null;
}

/** Item slugs of the listing grid, one per card, in order. */
async function gridSlugs(page: Page): Promise<string[]> {
	return page.evaluate(() =>
		[...document.querySelectorAll('.listing-client [data-testid="listing-card"]')]
			.map((card) => card.querySelector<HTMLAnchorElement>('a[href*="/items/"]'))
			.filter((link): link is HTMLAnchorElement => link !== null)
			.map((link) => new URL(link.href).pathname.split('/items/')[1])
	);
}

/** The slugs of page `n` of the category, as the listing API pages it. */
async function apiPage(request: APIRequestContext, id: string, n: number, filters = ''): Promise<string[]> {
	const query = `category=${encodeURIComponent(id)}${filters ? `&${filters}` : ''}&page=${n}`;
	return (await listing(request, query)).items.map((item) => item.slug);
}

/** The address bar's path and query. */
function pathAndSearch(page: Page): string {
	const url = new URL(page.url());
	return `${url.pathname}${url.search}`;
}

/**
 * Opens a category URL and waits for the stored layout: HOME_TWO's sticky filter bar
 * (`home-two-layout.tsx`) replaces the HOME_ONE grid after mount, bar included.
 */
async function openCategory(page: Page, url: string, layout: Layout): Promise<void> {
	const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT });
	expect(response?.status()).toBe(200);
	const homeTwoBar = page.locator('.sticky.top-16');
	if (layout === 'Home_Two') await expect(homeTwoBar.first()).toBeVisible({ timeout: PAGE_READY_TIMEOUT });
	else await expect(homeTwoBar).toHaveCount(0);
}

/**
 * Clicks page `n` in the grid's pagination bar and waits for the address bar to read `expected`.
 * A click that lands before the bar is hydrated does nothing, so it clicks again until the URL changes.
 */
async function clickPage(page: Page, n: number, expected: string): Promise<void> {
	const nav = page.locator('nav[aria-label*="pagination" i]').first();
	await expect(nav).toBeVisible({ timeout: PAGE_READY_TIMEOUT });
	const button = nav.getByRole('button', { name: new RegExp(`^pagination item ${n}( active)?$`) });
	const from = pathAndSearch(page);
	await expect(async () => {
		if (pathAndSearch(page) === from) await button.click({ timeout: 5_000 });
		await expect.poll(() => pathAndSearch(page), { timeout: 5_000 }).not.toBe(from);
	}).toPass({ timeout: PAGE_READY_TIMEOUT });
	expect(pathAndSearch(page)).toBe(expected);
}

/** Waits until the address bar is `expected`, the page is no 404, and the grid lists `slugs` in order. */
async function expectPage(page: Page, expected: string, slugs: string[]): Promise<void> {
	await expect.poll(() => pathAndSearch(page), { timeout: PAGE_READY_TIMEOUT }).toBe(expected);
	await expect(page).not.toHaveTitle(/404/);
	await expect.poll(() => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT }).toEqual(slugs);
}

type Layout = 'Home_One' | 'Home_Two';

for (const layout of ['Home_One', 'Home_Two'] as Layout[]) {
	test.describe(`Public: category page numbers (${layout}, standard pagination)`, () => {
		test.beforeEach(async ({ page }) => {
			// `LayoutThemeContext` reads both after mount.
			await page.addInitScript((layoutHome) => {
				try {
					localStorage.setItem('layoutHome', layoutHome);
					localStorage.setItem('paginationType', 'standard');
				} catch {
					/* storage disabled: the default layout and mode are HOME_ONE and standard */
				}
			}, layout);
		});

		test('page numbers open /categories/<id>?page=<n> with that page of the category, page 1 the plain URL', async ({
			page,
			request
		}) => {
			test.setTimeout(120_000);
			const category = await findCategory(request, 3);
			test.skip(category === null, 'No category of the first catalogue items has three pages');
			const id = category as string;
			const path = `/categories/${encodeURIComponent(id)}`;

			await openCategory(page, path, layout);
			await expectPage(page, path, await apiPage(request, id, 1));

			await clickPage(page, 2, `${path}?page=2`);
			await expectPage(page, `${path}?page=2`, await apiPage(request, id, 2));

			await clickPage(page, 3, `${path}?page=3`);
			await expectPage(page, `${path}?page=3`, await apiPage(request, id, 3));

			await clickPage(page, 1, path);
			await expectPage(page, path, await apiPage(request, id, 1));
		});

		test('a page number keeps the sort in the URL', async ({ page, request }) => {
			test.setTimeout(120_000);
			const category = await findCategory(request, 2);
			test.skip(category === null, 'No category of the first catalogue items has two pages');
			const id = category as string;
			const path = `/categories/${encodeURIComponent(id)}`;

			const sorted = `${path}?sort=name-asc`;
			await openCategory(page, sorted, layout);
			await expectPage(page, sorted, await apiPage(request, id, 1, 'sort=name-asc'));

			await clickPage(page, 2, `${sorted}&page=2`);
			await expectPage(page, `${sorted}&page=2`, await apiPage(request, id, 2, 'sort=name-asc'));

			await clickPage(page, 1, sorted);
			await expectPage(page, sorted, await apiPage(request, id, 1, 'sort=name-asc'));
		});
	});
}
