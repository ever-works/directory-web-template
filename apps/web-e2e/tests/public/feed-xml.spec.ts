import { test, expect } from '@playwright/test';

// /feed.xml is the RSS feed every Ever Works directory publishes (spec 062): the newest items by
// `updated_at`, announced as its own self link and advertised in <head>. /rss.xml stays.

test.describe('/feed.xml', () => {
	test('serves RSS 2.0 that names itself', async ({ request }) => {
		const response = await request.get('/feed.xml');
		expect(response.status()).toBe(200);
		expect(response.headers()['content-type'] ?? '').toContain('application/rss+xml');
		const body = await response.text();
		expect(body).toMatch(/<rss\b[^>]*version="2\.0"/);
		expect(body).toContain('<channel>');
		expect(body).toMatch(/<atom:link href="[^"]*\/feed\.xml" rel="self"/);
	});

	test('is advertised in <head> next to /rss.xml', async ({ page }) => {
		await page.goto('/', { waitUntil: 'domcontentloaded' });
		const hrefs = await page
			.locator('link[rel="alternate"][type="application/rss+xml"]')
			.evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''));
		expect(hrefs.some((href) => href.endsWith('/feed.xml'))).toBe(true);
		expect(hrefs.some((href) => href.endsWith('/rss.xml'))).toBe(true);
	});
});
