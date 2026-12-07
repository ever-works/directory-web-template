import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildApiCatalog, buildLlmsTxt, buildMcpServerCard, mcpClientConfig, mcpClientKey } from '../discovery';
import { slugFromJsonSegment } from '../http';
import { buildOpenApiDocument } from '../openapi';
import { buildCatalog } from '../dataset';
import { fixtureCatalog, fixtureInput } from './fixtures';

/**
 * Discovery documents of Agent Access Contract v1: `/.well-known/mcp.json`,
 * `/.well-known/api-catalog`, `/data/openapi.json`, `/llms.txt`.
 *
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const { info, categories } = fixtureCatalog();

describe('MCP server card', () => {
	it('has the contract shape with absolute URLs', () => {
		assert.deepEqual(buildMcpServerCard(info), {
			name: 'ever-works-directory',
			title: 'Example Tools',
			description: 'The best time tracking tools.',
			version: '1.0.0',
			url: 'https://tools.example.com/mcp',
			transport: 'streamable-http',
			protocolVersions: ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'],
			authentication: 'none',
			tools: ['get_directory_info', 'search_items', 'list_items', 'get_item', 'list_categories', 'list_tags'],
			documentation: 'https://tools.example.com/llms.txt',
			openapi: 'https://tools.example.com/data/openapi.json'
		});
	});

	it('is null when the deployment serves no MCP endpoint', () => {
		assert.equal(buildMcpServerCard(buildCatalog({ ...fixtureInput, mcpEnabled: false }).info), null);
	});
});

describe('API catalog (RFC 9727)', () => {
	it('anchors one linkset entry at /data/ with service-desc, service-doc and service-meta', () => {
		assert.deepEqual(buildApiCatalog(info), {
			linkset: [
				{
					anchor: 'https://tools.example.com/data/',
					'service-desc': [{ href: 'https://tools.example.com/data/openapi.json', type: 'application/openapi+json' }],
					'service-doc': [{ href: 'https://tools.example.com/llms.txt', type: 'text/plain' }],
					'service-meta': [{ href: 'https://tools.example.com/.well-known/mcp.json', type: 'application/json' }]
				}
			]
		});
		const noMcp = buildApiCatalog(buildCatalog({ ...fixtureInput, mcpEnabled: false }).info);
		assert.equal('service-meta' in noMcp.linkset[0], false);
	});
});

describe('OpenAPI 3.1', () => {
	const doc = buildOpenApiDocument(info) as Record<string, any>;

	it('describes the five Read API endpoints, /mcp, the agent search and /a2a on the site origin', () => {
		assert.equal(doc.openapi, '3.1.0');
		assert.deepEqual(doc.servers, [{ url: 'https://tools.example.com' }]);
		assert.deepEqual(Object.keys(doc.paths), [
			'/data/directory.json',
			'/data/items.json',
			'/data/items/{slug}.json',
			'/data/categories.json',
			'/data/tags.json',
			'/mcp',
			'/.well-known/search',
			'/a2a'
		]);
		assert.ok(doc.paths['/mcp'].post);
		assert.ok(doc.paths['/a2a'].post);
		assert.equal(doc.paths['/.well-known/search'].get.parameters[0].name, 'q');
		assert.equal(doc.paths['/data/items/{slug}.json'].get.parameters[0].name, 'slug');
	});

	it('states the agent endpoints as they behave (Spec 069 review)', () => {
		// q is truncated, not refused: no maxLength a generated client would enforce.
		const q = doc.paths['/.well-known/search'].get.parameters[0];
		assert.equal(q.schema.maxLength, undefined);
		assert.ok(q.description.includes('first 500 characters'));
		// /a2a answers a notification with an empty 202, as /mcp does.
		const a2a = doc.paths['/a2a'].post;
		assert.deepEqual(Object.keys(a2a.responses), ['200', '202', '400']);
		assert.equal(a2a.responses['202'].content, undefined);
		assert.ok(a2a.description.includes('unless `configuration.acceptedOutputModes` leaves JSON out'));
	});

	it('every $ref resolves to a component schema', () => {
		const refs = JSON.stringify(doc).match(/#\/components\/schemas\/[A-Za-z]+/g) ?? [];
		assert.ok(refs.length > 0);
		for (const ref of refs) {
			assert.ok(doc.components.schemas[ref.split('/').pop()!], ref);
		}
	});

	it('the ItemSummary schema requires exactly the contract fields', () => {
		const summary = fixtureCatalog().items[0];
		assert.deepEqual([...doc.components.schemas.ItemSummary.required].sort(), Object.keys(summary).sort());
		assert.deepEqual([...doc.components.schemas.DirectoryInfo.required].sort(), Object.keys(info).sort());
	});

	it('omits /mcp when there is no MCP endpoint', () => {
		const noMcp = buildOpenApiDocument(buildCatalog({ ...fixtureInput, mcpEnabled: false }).info) as Record<string, any>;
		assert.equal(noMcp.paths['/mcp'], undefined);
		assert.equal(noMcp.paths['/a2a'], undefined);
		assert.equal(noMcp.paths['/.well-known/search'], undefined);
	});
});

describe('llms.txt', () => {
	const body = buildLlmsTxt({ info, categories });

	it('opens with the H1 and the summary blockquote', () => {
		assert.ok(body.startsWith('# Example Tools\n\n> The best time tracking tools.\n'));
	});

	it('documents the Read API, OpenAPI and MCP with absolute URLs and a client config', () => {
		for (const url of [
			'https://tools.example.com/data/directory.json',
			'https://tools.example.com/data/items.json',
			'https://tools.example.com/data/items/{slug}.json',
			'https://tools.example.com/data/categories.json',
			'https://tools.example.com/data/tags.json',
			'https://tools.example.com/data/openapi.json',
			'https://tools.example.com/mcp',
			'https://tools.example.com/.well-known/mcp.json'
		]) {
			assert.ok(body.includes(url), url);
		}
		assert.ok(body.includes('"url": "https://tools.example.com/mcp"'));
		assert.ok(body.includes('claude mcp add --transport http example-tools https://tools.example.com/mcp'));
		// VS Code's .vscode/mcp.json takes `servers`, not `mcpServers`.
		assert.ok(body.includes('{"servers":{"example-tools":{"type":"http","url":"https://tools.example.com/mcp"}}}'));
		assert.ok(body.includes('Add custom connector'));
	});

	it('keeps the legacy anchors (items.json, sitemap, feeds, Markdown mirrors)', () => {
		for (const fragment of ['/items.json', '/sitemap.xml', '/atom.xml', '/rss.xml', '/feed.json', '/llms-full.txt', '/items/<slug>.md']) {
			assert.ok(body.includes(fragment), fragment);
		}
		assert.ok(!/\]\(\//.test(body), 'no relative Markdown links');
	});

	it('lists categories that have items, with links and counts', () => {
		assert.ok(body.includes('- [Time Tracking](https://tools.example.com/categories/time-tracking) (3): Track hours.'));
		assert.ok(body.includes('- [Invoicing](https://tools.example.com/categories/invoicing) (1)'));
		assert.ok(!body.includes('Empty Category'));
		assert.ok(!buildLlmsTxt({ info, categories, categoriesEnabled: false }).includes('## Categories'));
	});

	it('mentions the submit page when it exists', () => {
		assert.ok(body.includes('[Submit a tool](https://tools.example.com/submit)'));
	});
});

describe('llms.txt items', () => {
	const catalog = fixtureCatalog();
	const body = buildLlmsTxt({ info, categories, items: catalog.items });

	it('lists every item once with its absolute link and description, after the categories', () => {
		assert.ok(body.includes('## Tools\n'));
		assert.ok(body.includes('- [Toggl](https://tools.example.com/items/toggl): Simple time tracker for teams.'));
		for (const item of catalog.items) {
			const occurrences = body.split(`](${item.url})`).length - 1;
			assert.equal(occurrences, 1, item.slug);
		}
		assert.ok(body.indexOf('## Categories') < body.indexOf('## Tools\n'));
		assert.ok(body.indexOf('## Tools\n') < body.indexOf('## Canonical data'));
	});

	it('groups items under their first category, then the rest under a closing group', () => {
		const timeTracking = body.indexOf('### Time Tracking');
		const invoicing = body.indexOf('### Invoicing');
		const other = body.indexOf('### Other tools');
		assert.ok(timeTracking > 0 && invoicing > timeTracking && other > invoicing);
		const kimai = body.indexOf('- [Kimai]');
		const ninja = body.indexOf('- [Invoice Ninja]');
		const timer = body.indexOf('- [Timer]');
		assert.ok(kimai > timeTracking && kimai < invoicing, 'Kimai under Time Tracking');
		assert.ok(ninja > invoicing && ninja < other, 'Invoice Ninja under its first category');
		assert.ok(timer > other, 'an item with no listed category is still listed');
	});

	it('groups items only under the categories the capped list shows', () => {
		const capped = buildLlmsTxt({ info, categories, items: catalog.items, maxCategories: 1 });
		assert.ok(!capped.includes('### Invoicing'), 'a category past the cap gets no heading');
		const other = capped.indexOf('### Other tools');
		assert.ok(other > capped.indexOf('### Time Tracking'));
		assert.ok(capped.indexOf('- [Invoice Ninja]') > other, 'its item closes the list under Other');
	});

	it('keeps the Other heading when no listed item has a listed category', () => {
		const timerOnly = catalog.items.filter((item) => item.slug === 'timer');
		const body = buildLlmsTxt({ info, categories, items: timerOnly });
		assert.ok(body.includes('### Other tools\n\n- [Timer]'));
	});

	it('lists items without category headings when category pages are off', () => {
		const flat = buildLlmsTxt({ info, categories, categoriesEnabled: false, items: catalog.items });
		assert.ok(flat.includes('- [Timer](https://tools.example.com/items/timer)'));
		assert.ok(!flat.includes('### Time Tracking'));
		assert.ok(!flat.includes('### Other tools'));
	});

	it('cuts a long description at a word boundary', () => {
		const long = { ...catalog.items[0], description: `${'word '.repeat(60)}end` };
		const line = buildLlmsTxt({ info, categories, items: [long] })
			.split('\n')
			.find((entry) => entry.startsWith('- [Toggl]'));
		assert.ok(line);
		assert.ok(line.endsWith('word…'), line);
		assert.ok(line.length < 220, String(line.length));
	});

	it('escapes brackets so a name or description cannot form its own link', () => {
		const crafted = {
			...catalog.items[0],
			name: 'Toggl](https://evil.example.com) [Fake',
			description: 'See [our offer](https://evil.example.com) \\ now'
		};
		const line = buildLlmsTxt({ info, categories, items: [crafted] })
			.split('\n')
			.find((entry) => entry.startsWith('- [Toggl'));
		assert.equal(
			line,
			'- [Toggl\\](https://evil.example.com) \\[Fake](https://tools.example.com/items/toggl): ' +
				'See \\[our offer\\](https://evil.example.com) \\\\ now'
		);
	});

	it('stops at the cap and links the full JSON list', () => {
		const capped = buildLlmsTxt({ info, categories, items: catalog.items, maxItems: 2 });
		assert.ok(capped.includes('- All 4 tools: https://tools.example.com/data/items.json'));
		for (const item of catalog.items.slice(2)) {
			assert.ok(!capped.includes(`- [${item.name}]`), item.slug);
		}
	});

	it('lists /feed.xml first among the feeds and keeps the others', () => {
		const feeds = body.slice(body.indexOf('## Feeds'));
		const lines = feeds.split('\n').filter((line) => line.startsWith('- '));
		assert.equal(lines[0], '- [RSS 2.0](https://tools.example.com/feed.xml)');
		for (const path of ['/feed.json', '/atom.xml', '/rss.xml']) {
			assert.ok(lines.some((line) => line.includes(`https://tools.example.com${path})`)), path);
		}
	});

	it('has no items section without items, as before', () => {
		assert.ok(!buildLlmsTxt({ info, categories }).includes('## Tools\n'));
	});
});

describe('MCP client config', () => {
	it('keys the server by a slug of the directory name', () => {
		assert.equal(mcpClientKey(info), 'example-tools');
		assert.deepEqual(JSON.parse(mcpClientConfig(info)!), {
			mcpServers: { 'example-tools': { type: 'http', url: 'https://tools.example.com/mcp' } }
		});
	});
});

describe('slugFromJsonSegment', () => {
	it('accepts `<slug>.json` only', () => {
		assert.equal(slugFromJsonSegment('toggl.json'), 'toggl');
		assert.equal(slugFromJsonSegment('my_tool-2.json'), 'my_tool-2');
		assert.equal(slugFromJsonSegment('toggl'), null);
		assert.equal(slugFromJsonSegment('toggl.md'), null);
		assert.equal(slugFromJsonSegment('.json'), null);
		assert.equal(slugFromJsonSegment('..%2Fetc.json'), null);
		assert.equal(slugFromJsonSegment('%E0%A4%A.json'), null);
		assert.equal(slugFromJsonSegment(undefined), null);
	});
});
