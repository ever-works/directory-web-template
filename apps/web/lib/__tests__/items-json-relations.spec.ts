import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';

/**
 * `/items.json` publishes each item's relations (spec 070): `{ type, item }` for an item of the
 * directory, `{ type, name, url? }` for a product outside it, and nothing for an item without
 * relations, whose entry keeps its earlier shape.
 *
 * The real route is loaded with `next/server`, the content reads and the origin helper replaced.
 *
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

class StubNextResponse extends Response {
	static json(body: unknown, init?: ResponseInit) {
		return new StubNextResponse(JSON.stringify(body), {
			...init,
			headers: { 'content-type': 'application/json', ...(init?.headers as Record<string, string>) }
		});
	}
}

const ITEMS = [
	{
		slug: 'relaybox',
		name: 'Relaybox',
		description: 'Self-hosted automation.',
		category: 'Automation',
		tags: ['open-source'],
		relations: [
			{ type: 'open_source_alternative_to', name: 'Flowpilot', url: 'https://flowpilot.example.com' },
			{ type: 'integrates_with', item: 'acme-chat' },
			{ type: 'alternative_to', item: 'unknown-item' },
			'not a relation'
		]
	},
	{ slug: 'acme-chat', name: 'Acme Chat', description: 'Team chat.', category: 'Chat', tags: [] }
];

const stubs: Record<string, unknown> = {
	'server-only': {},
	'next/server': { NextResponse: StubNextResponse },
	'@/lib/content': {
		getCachedConfig: async () => ({ company_name: 'Example Tools', description: 'Tools.' }),
		getCachedItems: async () => ({ items: ITEMS })
	},
	'@/lib/utils/url-cleaner': { getCanonicalOrigin: () => 'https://tools.example.com' }
};

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
	return originalLoad.call(this, request, ...rest);
};
const route = require('../../app/items.json/route') as { GET: () => Promise<Response> };
loader._load = originalLoad;

describe('/items.json relations', () => {
	it('publishes resolved relations on the items that declare them', async () => {
		const body = (await (await route.GET()).json()) as { items: Array<Record<string, unknown>> };
		const relaybox = body.items.find((item) => item.slug === 'relaybox');
		assert.deepEqual(relaybox?.relations, [
			{ type: 'open_source_alternative_to', name: 'Flowpilot', url: 'https://flowpilot.example.com/' },
			{ type: 'integrates_with', item: 'acme-chat' }
		]);
	});

	it('keeps the earlier shape for an item without relations', async () => {
		const body = (await (await route.GET()).json()) as { items: Array<Record<string, unknown>> };
		const chat = body.items.find((item) => item.slug === 'acme-chat');
		assert.deepEqual(Object.keys(chat ?? {}).sort(), ['categories', 'description', 'name', 'slug', 'tags', 'url']);
	});
});
