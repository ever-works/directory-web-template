import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';

/**
 * No localized page is prerendered at build (spec 061, Q-061g).
 *
 * The image is built without content (no DATA_REPOSITORY; the content is cloned at run time), so a
 * build-time copy of a page is its no-data version. The page cache keeps runtime renders in memory
 * only, and whenever an entry was missing (a new pod, or evicted under crawler traffic) Next read
 * the build-time copy back from disk and served it `STALE`: a 404 on `/alternatives` and `/map`,
 * generic text on `/about`, `/faq`, `/privacy-policy`, … on all 15 classic sites (2026-12-10).
 *
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const WEB_ROOT = path.resolve(__dirname, '../..');
const LOCALE_ROOT = path.join(WEB_ROOT, 'app', '[locale]');

function read(relativePath: string): string {
	return fs.readFileSync(path.join(WEB_ROOT, relativePath), 'utf8');
}

function pagesBelow(dir: string): string[] {
	const found: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) found.push(...pagesBelow(full));
		else if (entry.name === 'page.tsx') found.push(full);
	}
	return found;
}

function generateStaticParamsBody(source: string): string | null {
	const start = source.indexOf('export async function generateStaticParams');
	if (start < 0) return null;
	const end = source.indexOf('\n}', start);
	return source.slice(start, end < 0 ? undefined : end);
}

describe('build-time prerender', () => {
	it('prerenders no locale in the locale layout and renders any locale on demand', () => {
		const layout = read('app/[locale]/layout.tsx').replace(/\s+/g, ' ');
		assert.ok(layout.includes('export async function generateStaticParams() { return []; }'));
		assert.ok(layout.includes('export const dynamicParams = true;'));
	});

	it('has no static page that names a locale for the build to prerender', () => {
		const offenders: string[] = [];
		for (const file of pagesBelow(LOCALE_ROOT)) {
			const source = fs.readFileSync(file, 'utf8');
			if (/^export const dynamic = 'force-dynamic';/m.test(source)) continue; // never prerendered
			const body = generateStaticParamsBody(source);
			if (body && /\blocale\b/.test(body)) offenders.push(path.relative(WEB_ROOT, file));
		}
		assert.deepEqual(offenders, [], 'these pages would be prerendered at build without content');
	});
});
