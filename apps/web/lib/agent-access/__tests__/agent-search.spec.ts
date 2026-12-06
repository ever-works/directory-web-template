import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildAgentSearchMeta, handleAgentSearchRequest, searchLimit } from '../agent-search';
import { buildLlmsTxt } from '../discovery';
import { buildCatalog } from '../dataset';
import { fixtureCatalog, fixtureDataset, fixtureInput } from './fixtures';

/**
 * Agent search (Spec 069): `/.well-known/search` and the `agent:*` meta tags.
 *
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const { info, categories } = fixtureCatalog();
const load = async () => fixtureDataset();
const search = (query: string, init: RequestInit = {}) =>
	handleAgentSearchRequest(new Request(`https://tools.example.com/.well-known/search${query}`, init), load);

describe('agent:* meta tags', () => {
	it('point at /.well-known/search with a {query} placeholder and GET', () => {
		const meta = buildAgentSearchMeta(info)!;
		assert.equal(meta.endpoint, 'https://tools.example.com/.well-known/search?q={query}');
		assert.equal(meta.method, 'GET');
		assert.equal(meta.documentation, 'https://tools.example.com/llms.txt');
		assert.ok(meta.instructions.startsWith('Use this search API to find tools in Example Tools'));
		assert.ok(meta.instructions.includes('Results are returned in Markdown'));
	});

	it('are absent when the deployment serves no search', () => {
		assert.equal(buildAgentSearchMeta(buildCatalog({ ...fixtureInput, mcpEnabled: false }).info), null);
	});
});

describe('/.well-known/search', () => {
	it('answers Markdown, best match first, with page, website and JSON links', async () => {
		const response = await search('?q=open%20source');
		assert.equal(response.status, 200);
		assert.equal(response.headers.get('content-type'), 'text/markdown; charset=utf-8');
		assert.equal(response.headers.get('access-control-allow-origin'), '*');
		const body = await response.text();
		assert.ok(body.startsWith('# Search results for: "open source"\n'));
		assert.ok(body.includes('2 matching tools in [Example Tools](https://tools.example.com), best match first.'));
		// Equal scores: ties sort by name.
		assert.ok(body.includes('## 1. [Invoice Ninja](https://tools.example.com/items/invoice-ninja)'));
		assert.ok(body.includes('## 2. [Kimai](https://tools.example.com/items/kimai)'));
		assert.ok(body.includes('- Website: https://www.kimai.org'));
		assert.ok(
			body.includes(
				'- Details: https://tools.example.com/items/kimai.md (Markdown), https://tools.example.com/data/items/kimai.json (JSON)'
			)
		);
	});

	it('accepts `query` as an alias and honours `limit`', async () => {
		const body = await (await search('?query=time&limit=1')).text();
		assert.ok(body.includes('The 1 best of'));
		assert.ok(!body.includes('## 2.'));
	});

	it('says so when nothing matches', async () => {
		const body = await (await search('?q=zzzz')).text();
		assert.ok(body.includes('No tools in Example Tools match'));
	});

	it('answers 400 without a query, 405 to POST, 204 to OPTIONS and an empty body to HEAD', async () => {
		assert.equal((await search('')).status, 400);
		assert.equal((await search('?q=%20')).status, 400);
		const postResponse = await search('?q=x', { method: 'POST' });
		assert.equal(postResponse.status, 405);
		assert.equal(postResponse.headers.get('allow'), 'GET, HEAD, OPTIONS');
		assert.equal((await search('?q=x', { method: 'OPTIONS' })).status, 204);
		const head = await search('?q=toggl', { method: 'HEAD' });
		assert.equal(head.status, 200);
		assert.equal(await head.text(), '');
	});

	it('clamps limit to 1-50, default 10', () => {
		assert.equal(searchLimit(null), 10);
		assert.equal(searchLimit('abc'), 10);
		assert.equal(searchLimit('0'), 1);
		assert.equal(searchLimit('500'), 50);
		assert.equal(searchLimit('7.9'), 7);
	});
});

describe('llms.txt lists the agent search and the A2A agent', () => {
	const body = buildLlmsTxt({ info, categories });

	it('names both endpoints', () => {
		assert.ok(body.includes('`GET https://tools.example.com/.well-known/search?q={query}`'));
		assert.ok(body.includes('- [A2A agent](https://tools.example.com/.well-known/agent-card.json)'));
		assert.ok(body.includes('JSON-RPC at https://tools.example.com/a2a'));
	});

	it('leaves them out without a server runtime', () => {
		const plain = buildLlmsTxt({ info: buildCatalog({ ...fixtureInput, mcpEnabled: false }).info, categories });
		assert.ok(!plain.includes('A2A agent'));
		assert.ok(!plain.includes('/.well-known/search'));
	});
});
