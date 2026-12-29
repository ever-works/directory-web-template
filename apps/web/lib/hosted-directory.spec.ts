import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createVisitorTransport } from '@ever-works/plugin-ai-chat/visitor';
import { handleMcpRequest } from './agent-access/mcp';
import {
	askHosted,
	fetchManifest,
	readManifest,
	readHostedReply,
	releaseSettings
} from '@ever-works/plugin-ai-chat/release';
import { releaseDataset, hostedSummary, releaseText } from '@ever-works/plugin-ai-chat/discovery';

const service = 'https://service.example';
const origin = 'https://directory.example';
const pins = { service, origin };
const record = {
	slug: 'calendar',
	title: 'Calendar',
	description: 'Plan a week.',
	path: '/item/calendar',
	digest: 'e22b4d72eba5ab18be8c580a8f6b72cc54c7633b5cf592816c4769bdb5db77fd'
};
const manifest = { origin, work_si_release: '07fa2e34-a3a1-4f89-875e-4e8f22984309', sources: [record] };
const other = { ...manifest, work_si_release: 'b6f3a5a9-4269-40d3-bc42-715b2cfd115f' };
const claim = { source: record.slug, path: record.path, digest: record.digest };
const reply = { answer: 'Try Calendar.', work_si_release: manifest.work_si_release, claims: [claim], cursor: 'next' };

function manifestRequestId(input: RequestInfo | URL) {
	const url = String(input);
	const id = new URL(url).searchParams.get('request_id');
	assert.ok(id);
	assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	assert.equal(url, service + '/api/work-si/manifest?request_id=' + id);
	return id;
}

function serveManifest(input: RequestInfo | URL, release = manifest) {
	return Response.json({ ...release, request_id: manifestRequestId(input) });
}

describe('public release boundaries', () => {
	it('requires the exact echo and discards it before publishing the release', async () => {
		const previous = globalThis.fetch;
		try {
			globalThis.fetch = async (input) => serveManifest(input);
			assert.deepEqual(await fetchManifest(pins), manifest);
			for (const request_id of [undefined, null, 2, '', 'not-a-uuid', other.work_si_release]) {
				globalThis.fetch = async () => Response.json({ ...manifest, request_id });
				await assert.rejects(fetchManifest(pins), /unavailable/);
			}
			const unavailable = await hostedSummary(pins, false);
			assert.equal(unavailable.status, 503);
			assert.ok(!(await unavailable.text()).includes(record.title));
		} finally {
			globalThis.fetch = previous;
		}
	});

	it('rejects an intact earlier manifest before or after a question on the same release', async () => {
		const previous = globalThis.fetch;
		const ids = new Set<string>();
		const bodies: unknown[] = [];
		let saved: string | undefined;
		let replayAt = 0;
		let resets = 0;
		const transport = createVisitorTransport(service + '/api/work-si/ask', 'en', pins, () => resets++);
		const send = () =>
			transport.sendMessages({
				chatId: 'visitor',
				trigger: 'submit-message',
				messageId: undefined,
				abortSignal: undefined,
				messages: [{ role: 'user', id: 'question', parts: [{ type: 'text', text: 'Calendar?' }] }]
			});
		try {
			globalThis.fetch = async (input, init) => {
				if (init?.method === 'POST') {
					bodies.push(JSON.parse(String(init.body)));
					return Response.json(reply);
				}
				const request_id = manifestRequestId(input);
				assert.ok(!ids.has(request_id));
				ids.add(request_id);
				saved ??= JSON.stringify({ ...manifest, request_id });
				if (ids.size === replayAt) return new Response(saved);
				return Response.json({ ...manifest, request_id });
			};
			await send();
			replayAt = ids.size + 1;
			await assert.rejects(send(), /unavailable/);
			assert.equal(bodies.length, 1);
			await send();
			replayAt = ids.size + 2;
			await assert.rejects(send(), /unavailable/);
			assert.equal(resets, 2);
			await send();
			const question = { question: 'Calendar?', locale: 'en' };
			assert.deepEqual(bodies, [question, question, { ...question, cursor: 'next' }, question]);
			assert.equal(ids.size, 9);
		} finally {
			globalThis.fetch = previous;
		}
	});

	it('refuses the whole release when a later row has a mismatched public digest', async () => {
		const original = globalThis.fetch;
		const second = {
			slug: 'next',
			title: 'Calendar',
			description: 'Plan 🌍 now.',
			path: '/item/next',
			digest: 'de6a435f87fa81082748cb8b20d37d43e440ba380a8bc426632740d9dae20325'
		};
		try {
			const serve = (row: typeof second) => {
				globalThis.fetch = async (input) => serveManifest(input, { ...manifest, sources: [record, row] });
			};
			serve(second);
			assert.deepEqual((await fetchManifest(pins)).sources, [record, second]);
			for (const change of [{ title: 'Old' }, { description: 'Old' }, { slug: 'old', path: '/item/old' }]) {
				serve({ ...second, ...change });
				await assert.rejects(fetchManifest(pins), /digest/);
			}
		} finally {
			globalThis.fetch = original;
		}
	});

	it('keeps bounded public description spans across JSON round trips and accepts older claims', () => {
		const source = { ...record, description: 'Plan 🌍 now.' };
		const published = { ...manifest, sources: [source] };
		const span = { field: 'description', start: 5, end: 7 };
		const quoted = { ...reply, claims: [{ ...claim, span: { ...span, metadata: 'ignored' } }] };
		const result = readHostedReply(quoted, published);
		assert.deepEqual(result.claims, [{ ...claim, span }]);
		assert.deepEqual(readHostedReply(JSON.parse(JSON.stringify(result)), published).claims, result.claims);
		assert.deepEqual(readHostedReply(reply, published).claims, [claim]);
		const entire = { field: 'description', start: 0, end: source.description.length };
		const whole = { ...reply, claims: [{ ...claim, span: entire }] };
		assert.deepEqual(readHostedReply(whole, published).claims, whole.claims);
	});

	it('rejects invalid offsets on any cited row, including a split UTF-16 pair', () => {
		const row = { ...record, slug: 'next', path: '/item/next', description: '🌍x', digest: 'e'.repeat(64) };
		const published = { ...manifest, sources: [record, row] };
		const cited = { source: row.slug, path: row.path, digest: row.digest };
		const valid = { field: 'description', start: 0, end: 2 };
		for (const span of [
			null,
			[],
			{},
			{ ...valid, field: 'title' },
			{ ...valid, start: -1 },
			{ ...valid, start: 1 },
			{ ...valid, end: 1 },
			{ ...valid, start: 2 },
			{ ...valid, start: 3 },
			{ ...valid, end: 4 },
			{ ...valid, end: 2.5 },
			{ ...valid, start: '0' }
		]) {
			const invalid = { ...reply, claims: [claim, { ...cited, span }] };
			assert.throws(() => readHostedReply(invalid, published), /span/);
		}
		const selected = [{ ...cited, span: valid }, claim];
		assert.deepEqual(readHostedReply({ ...reply, claims: selected }, published).claims, selected);
	});

	it('requires independently pinned origins and rejects duplicates and unsafe paths', () => {
		assert.equal(releaseSettings(), undefined);
		assert.deepEqual(releaseSettings(service, origin), pins);
		for (const bad of [
			undefined,
			'/ask',
			'https://user@domain',
			service + '/',
			'http://example.org',
			service + '?x'
		]) {
			assert.throws(() => releaseSettings(bad, origin));
		}
		for (const value of [
			{ origin: service },
			{ work_si_release: 'wrong' },
			{ sources: [record, record] },
			{ sources: [{ ...record, digest: 'x' }] },
			{ sources: [{ ...record, path: '/items/calendar' }] },
			{ sources: [{ ...record, slug: '..', path: '/item/..' }] }
		])
			assert.throws(() => readManifest({ ...manifest, ...value }, origin));
	});

	it('rejects unknown claims and rebuilds previews from the cited public rows only', () => {
		const canvas = {
			type: 'list',
			title: 'untrusted',
			items: [{ path: record.path, title: 'forged' }, { path: '//outside.example' }]
		};
		const answer = readHostedReply({ ...reply, canvas }, manifest);
		assert.deepEqual(answer.sources, [{ slug: record.slug, title: record.title }]);
		assert.deepEqual(answer.canvas, {
			type: 'list',
			title: 'Directory matches',
			items: [{ title: record.title, description: record.description, path: record.path }]
		});
		assert.equal(
			readHostedReply({ ...reply, canvas: { type: 'page', path: '/item/foreign' } }, manifest).canvas,
			undefined
		);
		assert.throws(() => readHostedReply({ ...reply, claims: [], canvas }, manifest));
		assert.equal(
			readHostedReply(
				{
					...reply,
					answer: 'The published directory does not have enough evidence to answer this question.',
					claims: [],
					canvas
				},
				manifest
			).canvas,
			undefined
		);
		assert.throws(() => readHostedReply(answer, other));
		for (const bad of [{ source: 'other' }, { digest: '0'.repeat(64) }, { path: '//outside.example' }]) {
			assert.throws(() => readHostedReply({ ...reply, claims: [{ ...claim, ...bad }] }, manifest));
		}
	});

	it('passes only the verified citation fields to the visitor stream', async () => {
		const previous = globalThis.fetch;
		const span = { field: 'description', start: 0, end: 4 };
		const quoted = { ...reply, claims: [{ ...claim, span, internal: 'omitted' }] };
		const transport = createVisitorTransport(service + '/api/work-si/ask', 'en', pins);
		try {
			globalThis.fetch = async (input, init) =>
				init?.method === 'POST' ? Response.json(quoted) : serveManifest(input);
			const stream = await transport.sendMessages({
				chatId: 'visitor',
				trigger: 'submit-message',
				messageId: undefined,
				abortSignal: undefined,
				messages: [{ role: 'user', id: 'question', parts: [{ type: 'text', text: 'Calendar?' }] }]
			});
			const reader = stream.getReader();
			assert.equal((await reader.read()).value?.type, 'start');
			const part = (await reader.read()).value;
			assert.deepEqual(part, {
				type: 'data-visitor',
				data: {
					answer: reply.answer,
					canvas: undefined,
					sources: [{ slug: record.slug, title: record.title }],
					claims: [{ ...claim, span }],
					release: manifest.work_si_release
				}
			});
			assert.equal((await reader.read()).value?.type, 'finish');
			assert.equal((await reader.read()).done, true);
		} finally {
			globalThis.fetch = previous;
		}
	});

	it('drops both history and the cursor after a failed preview even when the same release returns', async () => {
		const prior = globalThis.fetch;
		const bodies: { cursor?: string }[] = [];
		let cleared = 0;
		const transport = createVisitorTransport(service + '/api/work-si/ask', 'en', pins, () => cleared++);
		const send = () =>
			transport.sendMessages({
				chatId: 'visitor',
				trigger: 'submit-message',
				messageId: undefined,
				abortSignal: undefined,
				messages: [{ role: 'user', id: 'question', parts: [{ type: 'text', text: 'Calendar?' }] }]
			});
		try {
			globalThis.fetch = async (input, init) => {
				if (init?.method !== 'POST') return serveManifest(input);
				bodies.push(JSON.parse(String(init.body)));
				return Response.json(reply);
			};
			await send();
			transport.resetPreview(other.work_si_release);
			await send();
			transport.resetPreview(manifest.work_si_release);
			await send();
			assert.equal(cleared, 1);
			assert.deepEqual(
				bodies.map((body) => body.cursor),
				[undefined, 'next', undefined]
			);
		} finally {
			globalThis.fetch = prior;
		}
	});

	it('does not resume stale cursors or accept responses that raced a replacement', async () => {
		const old = globalThis.fetch;
		const bodies: unknown[] = [];
		const queue = [manifest, manifest, manifest, manifest, manifest, other];
		globalThis.fetch = async (url, init) => {
			assert.equal(init?.credentials, 'omit');
			assert.equal(init?.cache, 'no-store');
			assert.equal(init?.redirect, 'error');
			assert.equal(init?.referrerPolicy, 'no-referrer');
			if (init?.body) {
				assert.equal(url, service + '/api/work-si/ask');
				bodies.push(JSON.parse(String(init.body)));
				return Response.json(reply);
			}
			assert.equal(new Headers(init?.headers).get('Origin'), origin);
			const next = queue.shift();
			assert.ok(next);
			return serveManifest(url, next);
		};
		try {
			let cleared = 0;
			const clear = () => {
				cleared++;
			};
			const first = await askHosted(pins, 'A', 'en', { ...other, cursor: 'stale' }, clear);
			assert.equal(cleared, 1);
			await askHosted(pins, 'B', 'en', first, clear);
			assert.deepEqual(bodies, [
				{ question: 'A', locale: 'en' },
				{ question: 'B', locale: 'en', cursor: 'next' }
			]);
			await assert.rejects(askHosted(pins, 'C', 'en', first, clear), /changed/);
			assert.equal(cleared, 2);
		} finally {
			globalThis.fetch = old;
		}
	});

	it('exposes the same release through summaries and tool records, with no enrichment or cached fallback', async () => {
		const safe = readManifest({ ...manifest, sources: [{ ...record, privateNote: 'DO_NOT_PUBLISH' }] }, origin);
		const dataset = releaseDataset(safe);
		assert.equal(dataset.info.endpoints.items, origin + '/data/items.json');
		assert.equal(dataset.info.endpoints.item, origin + '/data/items/{slug}.json');
		assert.equal(dataset.info.endpoints.openapi, origin + '/data/openapi.json');
		assert.equal(dataset.info.endpoints.search, origin + '/.well-known/search?q={query}');
		assert.equal(dataset.info.endpoints.agent_card, origin + '/.well-known/agent-card.json');
		assert.equal(dataset.info.endpoints.a2a, origin + '/a2a');
		const disabled = releaseDataset(safe, false).info.endpoints;
		for (const key of ['mcp', 'search', 'agent_card', 'a2a'] as const) assert.equal(disabled[key], null);
		assert.equal(dataset.info.endpoints.categories, origin + '/data/categories.json');
		assert.equal(dataset.info.endpoints.tags, origin + '/data/tags.json');
		assert.equal(dataset.info.work_si_release, manifest.work_si_release);
		assert.equal(await dataset.getItem('unlisted'), null);
		const detail = await dataset.getItem(record.slug);
		assert.equal(detail?.markdown, null);
		assert.equal(detail?.url, origin + '/items/calendar');
		assert.equal(detail?.digest, record.digest);
		const tools = await handleMcpRequest(
			new Request(origin + '/mcp', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: 1,
					method: 'tools/call',
					params: { name: 'list_items', arguments: {} }
				})
			}),
			async () => dataset
		);
		const rpc = await tools.json();
		assert.equal(rpc.result.structuredContent.work_si_release, manifest.work_si_release);
		assert.equal(rpc.result.structuredContent.items[0].digest, record.digest);
		const response = releaseText(safe, true);
		assert.equal(response.headers.get('Cache-Control'), 'no-store');
		assert.equal(response.headers.get('X-Work-SI-Release'), manifest.work_si_release);
		const body = await response.text();
		assert.ok(body.includes(origin + '/items/calendar') && body.includes(record.description));
		assert.ok(!JSON.stringify({ dataset, body }).includes('DO_NOT_PUBLISH'));
		const original = globalThis.fetch;
		globalThis.fetch = async () => new Response(null, { status: 404 });
		try {
			const unavailable = await hostedSummary(pins, false);
			assert.equal(unavailable.status, 503);
			assert.ok(!(await unavailable.text()).includes('Calendar'));
			const fallback = await hostedSummary(pins, true, true);
			assert.ok(!(await fallback.text()).includes('Calendar'));
		} finally {
			globalThis.fetch = original;
		}
	});
});
