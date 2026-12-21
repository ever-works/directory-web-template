import { fetchManifest, type PublicManifest, type PublicPins } from './release';

/** Project the approved public fields. Never enrich a release with a local item or Markdown file. */
export function releaseDataset(manifest: PublicManifest, mcpEnabled = true) {
	const { origin, work_si_release } = manifest;
	const items = manifest.sources.map(({ slug, title, description, digest }) => ({
		slug,
		name: title,
		description,
		digest,
		url: origin + '/items/' + slug,
		work_si_release,
		website: null,
		categories: [],
		category_ids: [],
		tags: [],
		tag_ids: [],
		featured: false,
		logo: null,
		updated_at: null
	}));
	return {
		info: {
			version: 1 as const,
			work_si_release,
			generator: 'ever-works' as const,
			name: new URL(origin).hostname,
			description: 'Public directory',
			url: origin,
			item_name: 'Item',
			items_name: 'Items',
			counts: { items: items.length, categories: 0, tags: 0, collections: 0, comparisons: 0 },
			updated_at: null,
			data_repository: null,
			submit_url: null,
			endpoints: {
				items: origin + '/data/items.json',
				item: origin + '/data/items/{slug}.json',
				categories: origin + '/data/categories.json',
				tags: origin + '/data/tags.json',
				openapi: origin + '/data/openapi.json',
				llms: origin + '/llms.txt',
				llms_full: origin + '/llms-full.txt',
				sitemap: '',
				mcp: mcpEnabled ? origin + '/mcp' : null,
				a2a: mcpEnabled ? origin + '/a2a' : null,
				agent_card: mcpEnabled ? origin + '/.well-known/agent-card.json' : null,
				search: mcpEnabled ? origin + '/.well-known/search?q={query}' : null
			}
		},
		categories: [],
		tags: [],
		items,
		async getItem(slug: string) {
			const row = items.find((item) => item.slug === slug);
			return row
				? {
						...row,
						markdown: null,
						markdown_url: row.url,
						images: [],
						brand: null,
						publisher: null,
						related: []
					}
				: null;
		}
	};
}

function plain(value: string) {
	return value.replace(/\s+/g, ' ').replace(/[\\<>\[\]()*_`!#|]/g, '\\$&');
}

export function releaseText(manifest: PublicManifest, full: boolean, mcpEnabled = true): Response {
	const { info, items } = releaseDataset(manifest, mcpEnabled);
	const lines = ['# ' + info.name, '', 'work_si_release: ' + manifest.work_si_release, ''];
	if (info.endpoints.mcp) lines.push('[Directory tools](' + info.endpoints.mcp + ')', '');
	for (const item of items) {
		const description = full && item.description ? ' — ' + plain(item.description) : '';
		lines.push('- [' + plain(item.name) + '](' + item.url + ')' + description);
	}
	return new Response(lines.join('\n') + '\n', {
		headers: {
			'Access-Control-Allow-Origin': '*',
			'Cache-Control': 'no-store',
			'Content-Type': 'text/plain; charset=utf-8',
			'X-Work-SI-Release': manifest.work_si_release
		}
	});
}

/** Static hosts cannot verify revocation, so never bake a release into their output. */
export async function hostedSummary(
	pins: PublicPins,
	full: boolean,
	isStatic = false,
	mcpEnabled = true
): Promise<Response> {
	if (isStatic)
		return new Response('# ' + new URL(pins.origin).hostname + '\n\n[Browse directory](' + pins.origin + '/)\n', {
			headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' }
		});
	try {
		return releaseText(await fetchManifest(pins), full, mcpEnabled);
	} catch {
		return unavailable();
	}
}

export function unavailable(): Response {
	return new Response('Directory release unavailable', { status: 503, headers: { 'Cache-Control': 'no-store' } });
}
