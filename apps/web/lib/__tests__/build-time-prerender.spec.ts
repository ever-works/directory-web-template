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

/** The exported `generateStaticParams`, async or not, as a function or a const: up to its closing brace. */
const GENERATE_STATIC_PARAMS =
	/^export\s+(?:async\s+)?function\s+generateStaticParams\b|^export\s+const\s+generateStaticParams\s*=/m;

function generateStaticParamsBody(source: string): string | null {
	const match = GENERATE_STATIC_PARAMS.exec(source);
	if (!match) return null;
	const end = source.indexOf('\n}', match.index);
	return source.slice(match.index, end < 0 ? undefined : end);
}

/** True when the build would prerender this page for a locale it names. */
function namesLocaleAtBuild(source: string): boolean {
	if (FORCE_DYNAMIC.test(source)) return false; // never prerendered
	const body = generateStaticParamsBody(source);
	return body !== null && /\blocale\b/.test(body);
}

const FORCE_DYNAMIC = /^export const dynamic = 'force-dynamic';/m;

/** True when the page, or a layout between it and `app/[locale]`, renders it per request. */
function rendersPerRequest(pageFile: string): boolean {
	if (FORCE_DYNAMIC.test(fs.readFileSync(pageFile, 'utf8'))) return true;
	for (let dir = path.dirname(pageFile); dir.startsWith(LOCALE_ROOT); dir = path.dirname(dir)) {
		const layout = path.join(dir, 'layout.tsx');
		if (fs.existsSync(layout) && FORCE_DYNAMIC.test(fs.readFileSync(layout, 'utf8'))) return true;
		if (dir === LOCALE_ROOT) break;
	}
	return false;
}

describe('build-time prerender', () => {
	it('prerenders no locale in the locale layout and renders any locale on demand', () => {
		const layout = read('app/[locale]/layout.tsx');
		assert.equal(
			generateStaticParamsBody(layout)?.replace(/\s+/g, ' ').trim(),
			'export async function generateStaticParams() { return [];'
		);
		assert.match(layout, /^export const dynamicParams = true;/m);
	});

	it('has no static page that names a locale for the build to prerender', () => {
		const offenders = pagesBelow(LOCALE_ROOT)
			.filter((file) => namesLocaleAtBuild(fs.readFileSync(file, 'utf8')))
			.map((file) => path.relative(WEB_ROOT, file));
		assert.deepEqual(offenders, [], 'these pages would be prerendered at build without content');
	});

	it('finds a locale in async, synchronous and const generateStaticParams, and exempts force-dynamic pages', () => {
		const forms = [
			"export async function generateStaticParams() {\n\treturn [{ locale: 'en' }];\n}\n",
			"export function generateStaticParams() {\n\treturn [{ locale: 'en' }];\n}\n",
			"export const generateStaticParams = async () => {\n\treturn [{ locale: 'en' }];\n};\n",
			"export const generateStaticParams = () => {\r\n\treturn [{ locale: 'en' }];\r\n};\r\n"
		];
		for (const form of forms) {
			assert.equal(namesLocaleAtBuild(form), true, form);
			assert.equal(namesLocaleAtBuild(`export const dynamic = 'force-dynamic';\n${form}`), false, form);
		}
		assert.equal(namesLocaleAtBuild('export function generateStaticParams() {\n\treturn [];\n}\n'), false);
		assert.equal(namesLocaleAtBuild('export default function Page() {\n\treturn null;\n}\n'), false);
	});

	// With nothing made at build, a cached page is first rendered on a request, and a cached render
	// that reads the request (headers, cookies, the query string) fails with DYNAMIC_SERVER_USAGE, a
	// 500 (the blog pages, 2026-12-10). next-intl reads the locale from the request headers unless the
	// page sets it, so every cached page sets it.
	it('sets the request locale on every page that is rendered into the page cache', () => {
		const offenders = pagesBelow(LOCALE_ROOT)
			.filter((file) => !rendersPerRequest(file))
			.filter((file) => !/\bsetRequestLocale\(/.test(fs.readFileSync(file, 'utf8')))
			.map((file) => path.relative(WEB_ROOT, file));
		assert.deepEqual(offenders, [], 'these cached pages let next-intl read the locale from the request headers');
	});

	it('renders the blog listings per request, as they search and paginate from the query string', () => {
		for (const page of ['blog/(index)/page.tsx', 'blog/category/[slug]/page.tsx', 'blog/tag/[slug]/page.tsx']) {
			assert.match(read(`app/[locale]/${page}`), FORCE_DYNAMIC, page);
		}
	});
});
