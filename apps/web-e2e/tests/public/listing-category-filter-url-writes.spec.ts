import type { APIRequestContext, Page, Request } from '@playwright/test';
import { test, expect } from '../../fixtures';
import { refreshListings } from '../../helpers/refresh-listings';
import { SearchBar } from '../../page-objects/public/search-bar.page';

/**
 * Search, sort and tag edits on `/categories/<id>` go through the server.
 *
 * The category route filters, sorts and slices its category by `q`, `sort`, `tags` and `page`
 * (Spec 020), but its filter edits wrote nothing to the URL: a tag or search picked on the page
 * narrowed only the 12 items it shipped, while the page bar (`?page=<n>`) counted the category's
 * unfiltered pages and infinite scroll appended them (CodeRabbit on PR #1326). The edits now write
 * the URL without the path's own category (`/categories/<id>?tags=<tag>`), as a tag's listing does
 * since PR #1324, so the bar, its pages and the pages infinite scroll appends are the ones
 * `/api/items/listing?category=<id>&tags=<tag>` lists. An edit made on `?page=<n>` opens page 1
 * with the new filters, and the layout of the category route keeps the search box (and its focus)
 * across the switch from the cached twin to the dynamic route.
 *
 * On the CI seed (`apps/web-e2e/scripts/seed-ci-content.sh`) the category is `developer-tools`
 * (31 items, three pages), its tag `open-source` (30 of them) and its word `scroll` (30 of them).
 */

const PAGE_READY_TIMEOUT = 30_000;

type ListingItem = { slug: string; category?: unknown; tags?: unknown };
type Listing = { items: ListingItem[]; total: number; perPage: number };

async function listing(request: APIRequestContext, query: string): Promise<Listing> {
	const response = await request.get(`/api/items/listing?${query}&lang=en`);
	expect(response.status()).toBe(200);
	return (await response.json()) as Listing;
}

/** Ids (and names, when the field carries them) of a category or tag field. */
function entries(value: unknown): { id: string; name?: string }[] {
	const list = Array.isArray(value) ? value : value ? [value] : [];
	return list
		.map((entry) =>
			typeof entry === 'string'
				? { id: entry }
				: {
						id: (entry as { id?: unknown })?.id as string,
						name: (entry as { name?: unknown })?.name as string | undefined
					}
		)
		.filter((entry) => typeof entry.id === 'string' && entry.id.length > 0);
}

/** A category of the first catalogue items with at least `pages` pages, or null. */
async function findCategory(request: APIRequestContext, pages: number): Promise<string | null> {
	const candidates = new Set<string>();
	for (const pageNumber of [1, 2, 3]) {
		for (const item of (await listing(request, `page=${pageNumber}`)).items) {
			for (const { id } of entries(item.category)) if (!id.includes(',')) candidates.add(id);
		}
	}
	for (const id of candidates) {
		const { total, perPage } = await listing(request, `category=${encodeURIComponent(id)}&page=1`);
		if (total > perPage * (pages - 1)) return id;
	}
	return null;
}

/** Every item of the category, over all its pages. */
async function categoryItems(request: APIRequestContext, id: string): Promise<ListingItem[]> {
	const items: ListingItem[] = [];
	for (let n = 1; n <= 20; n++) {
		const body = await listing(request, `category=${encodeURIComponent(id)}&page=${n}`);
		items.push(...body.items);
		if (items.length >= body.total || body.items.length === 0) break;
	}
	return items;
}

/** A filter that narrows the category to more than one page but not all of it: `filter(value)` is its query. */
async function findNarrowing(
	request: APIRequestContext,
	id: string,
	values: string[],
	filter: (value: string) => string
): Promise<{ value: string; total: number; perPage: number } | null> {
	const whole = await listing(request, `category=${encodeURIComponent(id)}&page=1`);
	for (const value of values) {
		const { total, perPage } = await listing(request, `category=${encodeURIComponent(id)}&${filter(value)}&page=1`);
		if (total > perPage && total < whole.total) return { value, total, perPage };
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

/** The slugs of page `n` of the category narrowed by `filters`, as the listing API pages it. */
async function apiPage(request: APIRequestContext, id: string, filters: string, n: number): Promise<string[]> {
	const query = `category=${encodeURIComponent(id)}${filters ? `&${filters}` : ''}&page=${n}`;
	return (await listing(request, query)).items.map((item) => item.slug);
}

/** The address bar's path (decoded) and query, as `{ path, params }`. */
function address(page: Page): { path: string; params: URLSearchParams } {
	const url = new URL(page.url());
	return { path: decodeURIComponent(url.pathname), params: url.searchParams };
}

/** The highest page number the pagination bar offers. */
async function lastPageNumber(page: Page): Promise<number> {
	const nav = page.locator('nav[aria-label*="pagination" i]').first();
	await expect(nav).toBeVisible({ timeout: PAGE_READY_TIMEOUT });
	const numbers = (await nav.innerText()).match(/\d+/g)?.map(Number) ?? [];
	return Math.max(...numbers);
}

/** Clicks page `n` in the bar until the address bar names it (a click before hydration does nothing). */
async function clickPage(page: Page, n: number): Promise<void> {
	const nav = page.locator('nav[aria-label*="pagination" i]').first();
	await expect(nav).toBeVisible({ timeout: PAGE_READY_TIMEOUT });
	const button = nav.getByRole('button', { name: new RegExp(`^pagination item ${n}( active)?$`) });
	await expect(async () => {
		if (address(page).params.get('page') !== String(n)) await button.click({ timeout: 5_000 });
		await expect.poll(() => address(page).params.get('page'), { timeout: 5_000 }).toBe(String(n));
	}).toPass({ timeout: PAGE_READY_TIMEOUT });
}

/** Opens `url` and waits until React has hydrated the listing (a control used before that is reset). */
async function openHydrated(page: Page, url: string): Promise<void> {
	const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT });
	expect(response?.status()).toBe(200);
	await expect.poll(async () => (await gridSlugs(page)).length, { timeout: PAGE_READY_TIMEOUT }).toBeGreaterThan(0);
	const input = new SearchBar(page).input;
	await expect(input).toBeVisible({ timeout: PAGE_READY_TIMEOUT });
	await expect
		.poll(() => input.evaluate((el) => Object.keys(el).some((key) => key.startsWith('__reactProps$'))), {
			timeout: PAGE_READY_TIMEOUT
		})
		.toBe(true);
}

/**
 * Clicks the tag-bar button of `tag` (its label is the tag's name, or its id spelled as words);
 * false when the bar shows none.
 */
async function clickTag(page: Page, tag: { id: string; name?: string }): Promise<boolean> {
	const words = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
	const wanted = new Set([words(tag.id), ...(tag.name ? [words(tag.name)] : [])]);
	const buttons = page.locator('[data-tags-wrapper] button:has([data-tag-label])').filter({ visible: true });
	await expect(buttons.first()).toBeVisible({ timeout: PAGE_READY_TIMEOUT });
	const count = await buttons.count();
	for (let i = 0; i < count; i++) {
		const button = buttons.nth(i);
		if (!wanted.has(words(await button.locator('[data-tag-label]').innerText()))) continue;
		await button.scrollIntoViewIfNeeded();
		await button.click();
		return true;
	}
	return false;
}

/** The category's tags, most items first, with a name when the items carry one. */
async function categoryTags(request: APIRequestContext, id: string): Promise<{ id: string; name?: string }[]> {
	const counts = new Map<string, { id: string; name?: string; count: number }>();
	for (const item of await categoryItems(request, id)) {
		for (const tag of entries(item.tags)) {
			if (tag.id.includes(',')) continue;
			const known = counts.get(tag.id.toLowerCase()) ?? { ...tag, count: 0 };
			known.count++;
			counts.set(tag.id.toLowerCase(), known);
		}
	}
	return [...counts.values()].sort((a, b) => b.count - a.count);
}

// These tests compare the pages with the API.
test.beforeEach(({ adminContext }) => refreshListings(adminContext.request));

test.describe('Public: filter edits on /categories/<id> go through the server (standard pagination)', () => {
	test.beforeEach(async ({ page }) => {
		// `LayoutThemeContext` reads both after mount.
		await page.addInitScript(() => {
			try {
				localStorage.setItem('layoutHome', 'Home_One');
				localStorage.setItem('paginationType', 'standard');
			} catch {
				/* storage disabled: the default layout and mode are HOME_ONE and standard */
			}
		});
	});

	test('a tag picked in the tag bar writes /categories/<id>?tags=<tag>; the bar and its pages are the API\'s', async ({
		page,
		request
	}) => {
		test.setTimeout(120_000);
		const category = await findCategory(request, 3);
		test.skip(category === null, 'No category of the first catalogue items has three pages');
		const id = category as string;
		const tags = await categoryTags(request, id);
		const narrowing = await findNarrowing(
			request,
			id,
			tags.map((tag) => tag.id),
			(tag) => `tags=${encodeURIComponent(tag)}`
		);
		test.skip(narrowing === null, 'No tag narrows the category to more than one page');
		const { value: tagId, total, perPage } = narrowing as { value: string; total: number; perPage: number };
		const tag = tags.find((entry) => entry.id === tagId) as { id: string; name?: string };
		const filters = `tags=${encodeURIComponent(tagId)}`;
		const path = `/categories/${id}`;

		await openHydrated(page, `/categories/${encodeURIComponent(id)}`);
		test.skip(!(await clickTag(page, tag)), `The tag bar shows no button for ${tagId}`);

		// The URL carries the tag, without the path's category; the server's first page shows.
		await expect.poll(() => address(page).params.get('tags'), { timeout: PAGE_READY_TIMEOUT }).toBe(tagId);
		expect(address(page).path).toBe(path);
		expect(address(page).params.get('categories')).toBeNull();
		await expect.poll(() => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT }).toEqual(await apiPage(request, id, filters, 1));

		// The bar counts the tag's pages in the category, not the category's.
		await expect.poll(() => lastPageNumber(page), { timeout: PAGE_READY_TIMEOUT }).toBe(Math.ceil(total / perPage));

		// Its page 2 keeps the tag and lists the API's page 2.
		await clickPage(page, 2);
		expect(address(page).path).toBe(path);
		expect(address(page).params.get('tags')).toBe(tagId);
		await expect.poll(() => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT }).toEqual(await apiPage(request, id, filters, 2));
	});

	test('the search box writes /categories/<id>?q=… keeping its focus; the bar and its pages are the API\'s', async ({
		page,
		request
	}) => {
		test.setTimeout(120_000);
		const category = await findCategory(request, 3);
		test.skip(category === null, 'No category of the first catalogue items has three pages');
		const id = category as string;
		// Words of the category's item slugs: one narrows it to more than one page.
		const words = new Set<string>();
		for (const item of await categoryItems(request, id)) {
			for (const part of item.slug.split('-')) if (/^[a-z]{4,}$/.test(part)) words.add(part);
		}
		const narrowing = await findNarrowing(request, id, [...words], (word) => `q=${word}`);
		test.skip(narrowing === null, 'No word of the category narrows it to more than one page');
		const { value: word, total, perPage } = narrowing as { value: string; total: number; perPage: number };
		const filters = `q=${word}`;
		const path = `/categories/${id}`;

		const input = new SearchBar(page).input;
		await expect(async () => {
			await openHydrated(page, `/categories/${encodeURIComponent(id)}`);
			await input.click();
			// `page.keyboard` types into whatever has the focus, so a lost focus loses the rest.
			await page.keyboard.type(word.slice(0, 3));
			await expect(page).toHaveURL(/[?&]q=/, { timeout: 10_000 });
		}).toPass({ timeout: 60_000 });
		// `/categories/<id>` is the cached twin and `?q=…` the dynamic route: the box keeps the focus.
		await expect(input).toBeFocused();
		await page.keyboard.type(word.slice(3));
		await expect(input).toHaveValue(word);
		await expect.poll(() => address(page).params.get('q'), { timeout: PAGE_READY_TIMEOUT }).toBe(word);
		expect(address(page).path).toBe(path);
		expect(address(page).params.get('categories')).toBeNull();
		await expect.poll(() => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT }).toEqual(await apiPage(request, id, filters, 1));

		const last = Math.ceil(total / perPage);
		await expect.poll(() => lastPageNumber(page), { timeout: PAGE_READY_TIMEOUT }).toBe(last);
		await clickPage(page, last);
		expect(address(page).params.get('q')).toBe(word);
		await expect.poll(() => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT }).toEqual(await apiPage(request, id, filters, last));
		await expect(input).toHaveValue(word);
	});

	test('a link to ?page=2 with a tag stays there; a sort picked then opens page 1 with it', async ({ page, request }) => {
		test.setTimeout(120_000);
		const category = await findCategory(request, 3);
		test.skip(category === null, 'No category of the first catalogue items has three pages');
		const id = category as string;
		const narrowing = await findNarrowing(
			request,
			id,
			(await categoryTags(request, id)).map((tag) => tag.id),
			(tag) => `tags=${encodeURIComponent(tag)}`
		);
		test.skip(narrowing === null, 'No tag narrows the category to more than one page');
		const tagId = (narrowing as { value: string }).value;
		const filters = `tags=${encodeURIComponent(tagId)}`;
		const path = `/categories/${id}`;

		// The parser copies the tag into the filter state; the URL already shows it, so page 2 stays.
		await openHydrated(page, `/categories/${encodeURIComponent(id)}?${filters}&page=2`);
		await expect.poll(() => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT }).toEqual(await apiPage(request, id, filters, 2));
		await page.waitForTimeout(1_500);
		expect(address(page).path).toBe(path);
		expect(address(page).params.get('page')).toBe('2');
		expect(address(page).params.get('tags')).toBe(tagId);

		const trigger = page
			.locator('button[aria-haspopup="menu"]:visible')
			.filter({ hasText: /^(Popularity|Name A-Z|Name Z-A|Newest|Oldest)$/ })
			.first();
		await trigger.scrollIntoViewIfNeeded();
		await trigger.click();
		await page.getByRole('menuitem', { name: 'Name Z-A' }).click();

		// The server slices the page the URL names: page 2 of another order is other items.
		await expect.poll(() => address(page).params.get('sort'), { timeout: PAGE_READY_TIMEOUT }).toBe('name-desc');
		expect(address(page).path).toBe(path);
		expect(address(page).params.get('page')).toBeNull();
		expect(address(page).params.get('tags')).toBe(tagId);
		await expect
			.poll(() => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT })
			.toEqual(await apiPage(request, id, `${filters}&sort=name-desc`, 1));
	});
});

test.describe('Public: filter edits on /categories/<id> go through the server (infinite scroll)', () => {
	test.beforeEach(async ({ page }) => {
		await page.addInitScript(() => {
			try {
				localStorage.setItem('layoutHome', 'Home_One');
				localStorage.setItem('paginationType', 'infinite');
			} catch {
				/* storage disabled: the pagination check below fails */
			}
		});
	});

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

	test("scrolling after a tag is picked appends the tag's next page in the category", async ({ page, request }) => {
		test.setTimeout(120_000);
		const category = await findCategory(request, 3);
		test.skip(category === null, 'No category of the first catalogue items has three pages');
		const id = category as string;
		const tags = await categoryTags(request, id);
		const narrowing = await findNarrowing(
			request,
			id,
			tags.map((tag) => tag.id),
			(tag) => `tags=${encodeURIComponent(tag)}`
		);
		test.skip(narrowing === null, 'No tag narrows the category to more than one page');
		const tagId = (narrowing as { value: string }).value;
		const tag = tags.find((entry) => entry.id === tagId) as { id: string; name?: string };
		const filters = `tags=${encodeURIComponent(tagId)}`;

		await openHydrated(page, `/categories/${encodeURIComponent(id)}`);
		await expect(page.locator('nav[aria-label*="pagination" i]')).toHaveCount(0);
		test.skip(!(await clickTag(page, tag)), `The tag bar shows no button for ${tagId}`);
		await expect.poll(() => address(page).params.get('tags'), { timeout: PAGE_READY_TIMEOUT }).toBe(tagId);
		const first = await apiPage(request, id, filters, 1);
		await expect.poll(() => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT }).toEqual(first);

		const req = await scrollUntilRequest(page, 2);
		const sent = new URL(req.url()).searchParams;
		expect(sent.get('category')).toBe(id);
		expect(sent.get('tags')).toBe(tagId);
		const second = await apiPage(request, id, filters, 2);
		await expect.poll(() => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT }).toEqual([...first, ...second]);
	});
});

test.describe('Public: filter edits on /categories/<id> go through the server (HOME_TWO)', () => {
	test.beforeEach(async ({ page }) => {
		await page.addInitScript(() => {
			try {
				localStorage.setItem('layoutHome', 'Home_Two');
				localStorage.setItem('paginationType', 'standard');
			} catch {
				/* storage disabled: the layout check below fails */
			}
		});
	});

	test("HOME_TWO's tag and sort selectors write /categories/<id>?tags=…&sort=…; the grid and bar are the API's", async ({
		page,
		request
	}) => {
		test.setTimeout(120_000);
		const category = await findCategory(request, 3);
		test.skip(category === null, 'No category of the first catalogue items has three pages');
		const id = category as string;
		const tags = await categoryTags(request, id);
		const narrowing = await findNarrowing(
			request,
			id,
			tags.map((tag) => tag.id),
			(tag) => `tags=${encodeURIComponent(tag)}`
		);
		test.skip(narrowing === null, 'No tag narrows the category to more than one page');
		const { value: tagId, total, perPage } = narrowing as { value: string; total: number; perPage: number };
		const tag = tags.find((entry) => entry.id === tagId) as { id: string; name?: string };
		const filters = `tags=${encodeURIComponent(tagId)}`;
		const path = `/categories/${id}`;

		await openHydrated(page, `/categories/${encodeURIComponent(id)}`);
		// HOME_TWO's sticky filter bar replaces the HOME_ONE grid after mount.
		await expect(page.locator('.sticky.top-16').first()).toBeVisible({ timeout: PAGE_READY_TIMEOUT });

		// The tag selector is a popover of tag buttons, each labelled with the tag's name.
		// Small screens get a second, hidden copy of the bar: the visible one.
		const opener = page.locator('button[aria-label="Select tags"]').filter({ visible: true }).first();
		await expect(async () => {
			if ((await opener.getAttribute('aria-expanded')) !== 'true') await opener.click({ timeout: 5_000 });
			await expect(opener).toHaveAttribute('aria-controls', /.+/, { timeout: 5_000 });
		}).toPass({ timeout: PAGE_READY_TIMEOUT });
		const panel = page.locator(`[id="${await opener.getAttribute('aria-controls')}"]`);
		// `HomeTwoTagsSelector` lists every tag and shows a name over 20 characters as its first 20
		// and `...`; the button's name ends with the tag's item count.
		const name = tag.name ?? tag.id.replace(/-/g, ' ');
		const shown = name.length > 20 ? name.slice(0, 20) : name;
		const label = shown.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		const ending = name.length > 20 ? '\\.\\.\\.' : '(?=\\s|\\d|$)';
		const option = panel.getByRole('button', { name: new RegExp(`^\\s*${label}${ending}`, 'i') }).first();
		await expect(option, `The tag selector shows a button for ${tagId}`).toBeVisible({ timeout: PAGE_READY_TIMEOUT });
		await option.click();

		await expect.poll(() => address(page).params.get('tags'), { timeout: PAGE_READY_TIMEOUT }).toBe(tagId);
		expect(address(page).path).toBe(path);
		expect(address(page).params.get('categories')).toBeNull();
		await expect.poll(() => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT }).toEqual(await apiPage(request, id, filters, 1));
		await expect.poll(() => lastPageNumber(page), { timeout: PAGE_READY_TIMEOUT }).toBe(Math.ceil(total / perPage));
		await page.keyboard.press('Escape');

		await page.getByRole('button', { name: 'Sort By' }).first().click();
		await page.getByRole('menuitemradio', { name: 'Name Z-A' }).click();
		await expect.poll(() => address(page).params.get('sort'), { timeout: PAGE_READY_TIMEOUT }).toBe('name-desc');
		expect(address(page).path).toBe(path);
		expect(address(page).params.get('tags')).toBe(tagId);
		await expect
			.poll(() => gridSlugs(page), { timeout: PAGE_READY_TIMEOUT })
			.toEqual(await apiPage(request, id, `${filters}&sort=name-desc`, 1));
	});
});
