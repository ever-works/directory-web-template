import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isRootFilePath } from '../footer-utils';

/**
 * The footer's Sitemap link went through the locale-aware `Link`, so on `/fr` it pointed at
 * `/fr/sitemap.xml`, which answers 404. Files at the site root are linked as they are.
 *
 * Run with: `npx tsx --test apps/web/lib/utils/__tests__/footer-root-files.spec.ts`
 */
describe('isRootFilePath', () => {
	it('is true for a file at the site root', () => {
		for (const href of ['/sitemap.xml', '/items.json', '/llms.txt', '/feed.xml', '/rss.xml']) {
			assert.equal(isRootFilePath(href), true, href);
		}
	});

	it('is false for a page, a nested path, a query or an outside URL', () => {
		for (const href of ['/about', '/', '/pages/terms-of-service', '/data/items.json', '/blog?x=1.2', 'https://example.com/a.xml', 'mailto:a@example.com']) {
			assert.equal(isRootFilePath(href), false, href);
		}
	});
});
