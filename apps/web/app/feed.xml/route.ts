/**
 * RSS 2.0 feed at /feed.xml: the newest items by `updated_at`, the same entries as /rss.xml.
 *
 * Every Ever Works directory publishes its feed at this URL (the footer links to it, and so does
 * `<head>`). /rss.xml, /atom.xml and /feed.json stay as they were for existing subscribers.
 */

import { NextResponse } from 'next/server';
import { generateRss } from '@/lib/seo/feeds';
import { loadItemFeed } from '@/lib/seo/item-feed-source';

// Rendered per request, never prerendered: the image is built before the content is
// cloned, so a copy prerendered by `next build` would have no items. CDN-cached through `s-maxage`.
export const dynamic = 'force-dynamic';

export async function GET(): Promise<NextResponse> {
	const { config: feedConfig, entries } = await loadItemFeed({ rssFilename: 'feed.xml' });
	const xml = generateRss(entries, feedConfig);

	return new NextResponse(xml, {
		status: 200,
		headers: {
			'Content-Type': 'application/rss+xml; charset=utf-8',
			'Cache-Control': 'public, max-age=600, s-maxage=3600'
		}
	});
}
