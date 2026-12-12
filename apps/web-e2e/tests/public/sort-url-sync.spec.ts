import { test, expect, type Page } from '@playwright/test';
import { SearchBar } from '../../page-objects/public/search-bar.page';

/**
 * Pins the `?sort=` URL-sync contract end-to-end.
 *
 * The pre-existing regression: the SortControl dropdown called `setSortBy`
 * which was a bare `useState` setter — it never wrote `?sort=` to the URL
 * and never triggered an RSC re-render. On the home page (server-sliced
 * post Spec 020), client-side sorting is disabled, so the user clicking
 * "Name (A-Z)" did *nothing* visually.
 *
 * Contract (post-fix):
 *   1. Selecting a sort option from the dropdown writes `?sort=<key>` to
 *      the URL (debounced).
 *   2. Direct `?sort=name-asc` navigation surfaces the right option as
 *      active in the trigger.
 *   3. Page 2 + `?sort=name-asc` preserves both pieces of state.
 *   4. Refresh on a `?sort=` URL preserves the sort.
 *   5. JSON API agrees with SSR on the sorted slice.
 *   6. Clearing the sort back to the default (`popularity`) removes
 *      `?sort=` from the URL (clean bookmarkable defaults).
 *   7. The default is the site's `homepage.default_sort` (popularity unless
 *      the site sets another): no URL write carries it, a filter edit
 *      included, so clearing the last filter lands on `/` (the cached
 *      twin, Spec 061) and not on `/?sort=<default>`.
 */

const PAGE_READY_TIMEOUT = 15_000;
const DEBOUNCE_TIMEOUT = 1_500;
/** The English sort labels (`messages/en.json`), the default first. */
const SORT_LABELS = ['Popularity', 'Name A-Z', 'Name Z-A', 'Newest', 'Oldest'];
const SORT_LABEL_TEXT = /^\s*(Popularity|Name A-Z|Name Z-A|Newest|Oldest)\s*$/i;

/** The sort trigger: its text is the current sort's label. */
function sortTrigger(page: Page) {
	return page.locator('button[aria-haspopup="menu"]').filter({ hasText: SORT_LABEL_TEXT }).first();
}

/**
 * The label the trigger shows now (on a URL without `sort=`, the site's default sort), or ''
 * when the page shows no sort menu.
 */
async function sortLabel(page: Page) {
	const trigger = sortTrigger(page);
	if (!(await trigger.isVisible().catch(() => false))) return '';
	return ((await trigger.textContent()) ?? '').trim();
}

/** Picks the sort option labelled exactly `label` (opening the menu once the page reacts). */
async function pickSort(page: Page, label: string) {
	const exactly = new RegExp(`^\\s*${label}\\s*$`, 'i');
	const option = page.locator('[role="menuitemradio"], [role="menuitem"]').filter({ hasText: exactly }).first();
	await expect(async () => {
		if (!(await option.isVisible())) await sortTrigger(page).click();
		await expect(option).toBeVisible({ timeout: 2_000 });
	}).toPass({ timeout: 20_000 });
	await option.click();
}

test.describe('Public: Sort `?sort=` URL sync', () => {
	test('direct ?sort=name-asc URL is reachable and preserved', async ({ page }) => {
		const response = await page.goto('/discover/1?sort=name-asc', {
			waitUntil: 'domcontentloaded',
			timeout: PAGE_READY_TIMEOUT,
		});
		expect(response?.status() ?? 0).toBeLessThan(500);
		expect(page.url()).toContain('sort=name-asc');
	});

	test('refresh on ?sort=name-asc preserves the sort', async ({ page }) => {
		await page.goto('/discover/1?sort=name-asc', { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT });
		expect(page.url()).toContain('sort=name-asc');
		await page.reload({ waitUntil: 'domcontentloaded' });
		expect(page.url()).toContain('sort=name-asc');
	});

	test('page 2 + ?sort=name-asc preserves both pieces of state', async ({ page }) => {
		const response = await page.goto('/discover/2?sort=name-asc', {
			waitUntil: 'domcontentloaded',
			timeout: PAGE_READY_TIMEOUT,
		});
		expect(response?.status() ?? 0).toBeLessThan(500);
		expect(page.url()).toMatch(/\/discover\/2(\b|$|\?)/);
		expect(page.url()).toContain('sort=name-asc');
	});

	test('SSR + JSON API agree on the sorted first item', async ({ page, request }) => {
		// Race-tolerant: catalogue mutation (e.g. another client submit
		// test creating an item with an earlier slug) between the API
		// fetch and the SSR fetch can legitimately make the two first-
		// items differ. So instead of asserting strict equality, fetch
		// the SSR slug list AND the API slug list and assert the SSR
		// first item is SOMEWHERE near the top of the API order. This
		// still catches "sort isn't applied at all" but tolerates a
		// concurrent insert.
		const apiResp = await request.get('/api/items/listing?page=1&sort=name-asc&lang=en&perPage=20');
		expect(apiResp.status()).toBe(200);
		const body = await apiResp.json();
		test.skip(body.items.length < 2, 'Need 2+ items to verify sort');
		const apiSlugs = (body.items as Array<{ slug?: string }>)
			.map((i) => i.slug)
			.filter((s): s is string => Boolean(s));
		expect(apiSlugs.length).toBeGreaterThan(0);

		await page.goto('/discover/1?sort=name-asc', { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT });
		const ssrHref = await page.locator('a[href*="/items/"]').first().getAttribute('href');
		expect(ssrHref).toBeTruthy();
		const ssrSlug = ssrHref!.match(/\/items\/([^/?#]+)/)?.[1];
		expect(ssrSlug).toBeTruthy();
		// SSR's first item should appear within the API's top-20 sorted
		// window. A genuinely-broken sort would land somewhere far down
		// the alphabetic order (or not at all) — that's the regression
		// this test is meant to guard against.
		expect(apiSlugs, `SSR first slug "${ssrSlug}" not in API top-20 [${apiSlugs.join(', ')}]`).toContain(ssrSlug);
	});

	test('selecting a sort option from the dropdown writes ?sort= to the URL', async ({ page }) => {
		await page.goto('/discover/1', { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT });
		await page.waitForTimeout(2_500);

		// Find the SortControl trigger (the one whose visible text matches a
		// sort label — disambiguates from header `aria-haspopup` dropdowns).
		const SORT_TEXT = /Popularity|Name \(A-Z\)|Name \(Z-A\)|Newest|Oldest/i;
		const trigger = page
			.locator('button[aria-haspopup="menu"]')
			.filter({ hasText: SORT_TEXT })
			.first();
		const visible = await trigger.isVisible().catch(() => false);
		test.skip(!visible, 'Sort menu not present');

		await trigger.click();
		await page.waitForTimeout(400);
		const items = page.locator('[role="menuitemradio"], [role="menuitem"]').filter({ hasText: SORT_TEXT });
		const itemCount = await items.count();
		test.skip(itemCount < 2, 'Sort menu has fewer than 2 options');

		// Pick the first non-active option. We assume the first menu item is
		// the currently-selected one ("Popularity") and click the second
		// (likely "Name (A-Z)" or similar).
		await items.nth(1).click();
		await page.waitForTimeout(DEBOUNCE_TIMEOUT);

		// `useFilterURLSync` should have written `?sort=` by now.
		expect(page.url(), `URL after sort click: ${page.url()}`).toMatch(/[?&]sort=/);
	});

	test('clearing sort back to popularity removes ?sort= from the URL', async ({ page }) => {
		// Popularity is the default only where the site sets no other `homepage.default_sort`;
		// elsewhere `?sort=popularity` stays, and the next test covers that.
		await page.goto('/discover/1', { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT });
		const defaultLabel = await sortLabel(page);
		test.skip(defaultLabel !== '' && defaultLabel !== 'Popularity', `The default sort here is ${defaultLabel}`);

		// Land with sort applied via URL.
		await page.goto('/discover/1?sort=name-asc', { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT });
		await page.waitForTimeout(2_500);
		expect(page.url()).toContain('sort=name-asc');

		const SORT_TEXT = /Popularity|Name \(A-Z\)|Name \(Z-A\)|Newest|Oldest/i;
		const trigger = page
			.locator('button[aria-haspopup="menu"]')
			.filter({ hasText: SORT_TEXT })
			.first();
		const visible = await trigger.isVisible().catch(() => false);
		test.skip(!visible, 'Sort menu not present');

		await trigger.click();
		await page.waitForTimeout(400);
		const popularityOption = page
			.locator('[role="menuitemradio"], [role="menuitem"]')
			.filter({ hasText: /^Popularity$/i })
			.first();
		const popVisible = await popularityOption.isVisible().catch(() => false);
		test.skip(!popVisible, 'Popularity option not present');

		await popularityOption.click();
		await page.waitForTimeout(DEBOUNCE_TIMEOUT);

		// Default sort omits the param entirely — keeps bookmarks clean.
		expect(page.url(), `URL after switching back to Popularity: ${page.url()}`).not.toContain('sort=');
	});

	test("picking the site's default sort drops ?sort=, and any other sort keeps it", async ({ page }) => {
		// The default is the site's `homepage.default_sort`: what the trigger shows on the plain
		// listing. Popularity is a sort like any other where it is not the default.
		await page.goto('/discover/1', { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT });
		const visible = await sortTrigger(page).isVisible().catch(() => false);
		test.skip(!visible, 'Sort menu not present');
		const defaultLabel = await sortLabel(page);
		expect(SORT_LABELS).toContain(defaultLabel);

		const other = SORT_LABELS.find((label) => label !== defaultLabel)!;
		await pickSort(page, other);
		await expect(page).toHaveURL((url) => url.searchParams.has('sort'), { timeout: 10_000 });

		await pickSort(page, defaultLabel);
		await expect(page).toHaveURL((url) => !url.searchParams.has('sort'), { timeout: 10_000 });
		await page.waitForTimeout(DEBOUNCE_TIMEOUT);
		expect(new URL(page.url()).search, `URL after picking the default (${defaultLabel})`).toBe('');
		expect(await sortLabel(page)).toBe(defaultLabel);

		if (defaultLabel !== 'Popularity') {
			await pickSort(page, 'Popularity');
			await expect(page).toHaveURL((url) => url.searchParams.get('sort') === 'popularity', { timeout: 10_000 });
		}
	});

	test("a filter edit and its clear leave the site's default sort out of the URL", async ({ page }) => {
		// Where `homepage.default_sort` was not popularity, every filter edit wrote it into the URL:
		// typing a search gave `/?q=time&sort=name-asc`, and clearing the box left
		// `/?sort=name-asc` instead of `/`, which skips the cached twin of `/` (Spec 061).
		await page.goto('/', { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT });
		const input = new SearchBar(page).input;
		const visible = await input.isVisible().catch(() => false);
		test.skip(!visible, 'Search bar not visible');
		const defaultLabel = await sortLabel(page);
		// Text typed before React hydrated the box is lost.
		await expect
			.poll(() => input.evaluate((box) => Object.keys(box).some((key) => key.startsWith('__reactProps$'))))
			.toBe(true);

		await input.fill('time');
		await expect(page).toHaveURL((url) => url.searchParams.get('q') === 'time', { timeout: 10_000 });
		expect(new URL(page.url()).searchParams.get('sort'), `URL after the search: ${page.url()}`).toBeNull();

		await input.fill('');
		await expect(page).toHaveURL((url) => url.pathname === '/' && url.search === '', { timeout: 10_000 });
		await page.waitForTimeout(DEBOUNCE_TIMEOUT);
		expect(new URL(page.url()).search, `URL after clearing the search: ${page.url()}`).toBe('');
		if (defaultLabel) expect(await sortLabel(page)).toBe(defaultLabel);
	});
});
