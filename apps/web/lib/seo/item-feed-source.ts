import { getCachedConfig, getCachedItems, type ItemData } from '@/lib/content';
import { getBaseUrl } from '@/lib/utils/url-cleaner';
import { buildFeedEntries, resolveFeedConfig, type FeedConfig, type FeedEntry } from '@/lib/seo/feeds';

/**
 * The site-wide item feed: its configuration and its newest entries (by `updated_at`), shared by
 * every route that publishes it (`/rss.xml`, `/atom.xml`, `/feed.json`). `rssFilename` is the
 * path the RSS document is served at, which it announces as its own (`atom:link rel="self"`).
 */
export async function loadItemFeed(options: { rssFilename?: string } = {}): Promise<{
	config: FeedConfig;
	entries: FeedEntry[];
}> {
	const [config, fetched] = await Promise.all([
		getCachedConfig(),
		getCachedItems().catch(() => ({ items: [] }))
	]);
	const items = (fetched as { items?: ItemData[] }).items ?? [];

	const description =
		(config as { description?: string; tagline?: string }).description ||
		(config as { tagline?: string }).tagline ||
		`Latest items from ${config.company_name ?? 'Ever Works'}.`;

	const feedConfig = resolveFeedConfig({
		title: config.company_name ?? 'Ever Works Directory',
		description,
		siteUrl: getBaseUrl(),
		rssFilename: options.rssFilename
	});

	return { config: feedConfig, entries: buildFeedEntries(items, feedConfig) };
}
