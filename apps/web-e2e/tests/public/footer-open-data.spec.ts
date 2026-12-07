import { test, expect } from '@playwright/test';

// Every directory links its open data (/items.json), /llms.txt and its RSS feed (/feed.xml) from
// the footer of every page (spec 062). They are files at the site root: on a translated page the
// links must not get a locale prefix (/fr/items.json answers 404), and neither must the sitemap.

const ROOT_FILES = ['/items.json', '/llms.txt', '/feed.xml', '/sitemap.xml'];

test.describe('Footer open data links', () => {
	for (const path of ['/', '/fr']) {
		test(`${path} links the open data, llms.txt, feed and sitemap at the site root`, async ({ page }) => {
			await page.goto(path, { waitUntil: 'domcontentloaded' });
			const footer = page.locator('footer').last();
			for (const file of ROOT_FILES) {
				await expect(footer.locator(`a[href="${file}"]`), `${path}: ${file}`).toHaveCount(1);
			}
		});
	}

	test('each linked file answers', async ({ request }) => {
		for (const file of ROOT_FILES) {
			const response = await request.get(file);
			expect(response.status(), file).toBe(200);
		}
	});
});
