/**
 * RSS 2.0 feed at /rss.xml.
 *
 * Sibling to /atom.xml and /feed.json, intended for traditional RSS
 * readers and search-engine feed crawlers.
 */

import { NextResponse } from 'next/server';
import { generateRss } from '@/lib/seo/feeds';
import { loadItemFeed } from '@/lib/seo/item-feed-source';

// Rendered per request, never prerendered: the image is built before the content is
// cloned, so the copy `next build` prerendered had no items and no site name, and the
// cache kept serving it (x-nextjs-cache: STALE). CDN-cached through `s-maxage`.
export const dynamic = 'force-dynamic';

export async function GET(): Promise<NextResponse> {
	const { config: feedConfig, entries } = await loadItemFeed();
	const xml = generateRss(entries, feedConfig);

	return new NextResponse(xml, {
		status: 200,
		headers: {
			'Content-Type': 'application/rss+xml; charset=utf-8',
			'Cache-Control': 'public, max-age=600, s-maxage=3600'
		}
	});
}
