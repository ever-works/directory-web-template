/**
 * Atom 1.0 feed at /atom.xml.
 *
 * Sibling to /rss.xml and /feed.json. Atom is the more strictly
 * specified XML feed format; RSS readers, search-engine crawlers, and
 * AI agents alike accept both.
 */

import { NextResponse } from 'next/server';
import { generateAtom } from '@/lib/seo/feeds';
import { loadItemFeed } from '@/lib/seo/item-feed-source';

// Rendered per request, never prerendered: the image is built before the content is
// cloned, so the copy `next build` prerendered had no items and no site name, and the
// cache kept serving it (x-nextjs-cache: STALE). CDN-cached through `s-maxage`.
export const dynamic = 'force-dynamic';

export async function GET(): Promise<NextResponse> {
	const { config: feedConfig, entries } = await loadItemFeed();
	const xml = generateAtom(entries, feedConfig);

	return new NextResponse(xml, {
		status: 200,
		headers: {
			'Content-Type': 'application/atom+xml; charset=utf-8',
			'Cache-Control': 'public, max-age=600, s-maxage=3600'
		}
	});
}
