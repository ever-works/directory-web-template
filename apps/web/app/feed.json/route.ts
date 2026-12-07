/**
 * JSON Feed 1.1 at /feed.json.
 *
 * JSON-native alternative to RSS/Atom. Useful for AI agents,
 * dashboards, and any consumer that prefers JSON over XML.
 *
 * @see https://www.jsonfeed.org/version/1.1/
 */

import { NextResponse } from 'next/server';
import { generateJsonFeed } from '@/lib/seo/feeds';
import { loadItemFeed } from '@/lib/seo/item-feed-source';

// Rendered per request, never prerendered: the image is built before the content is
// cloned, so the copy `next build` prerendered had no items and no site name, and the
// cache kept serving it (x-nextjs-cache: STALE). CDN-cached through `s-maxage`.
export const dynamic = 'force-dynamic';

export async function GET(): Promise<NextResponse> {
	const { config: feedConfig, entries } = await loadItemFeed();
	const json = generateJsonFeed(entries, feedConfig);

	return new NextResponse(json, {
		status: 200,
		headers: {
			'Content-Type': 'application/feed+json; charset=utf-8',
			'Cache-Control': 'public, max-age=600, s-maxage=3600',
			'Access-Control-Allow-Origin': '*'
		}
	});
}
