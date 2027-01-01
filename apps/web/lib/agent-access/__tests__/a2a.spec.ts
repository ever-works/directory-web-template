import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildAgentCard, handleA2aRequest, requestedA2aVersion } from '../a2a';
import { buildCatalog } from '../dataset';
import { fixtureCatalog, fixtureDataset, fixtureInput } from './fixtures';

/**
 * A2A agent (Spec 069): the Agent Card and the stateless JSON-RPC endpoint.
 *
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const { info } = fixtureCatalog();
const load = async () => fixtureDataset();

function post(body: unknown, headers: Record<string, string> = {}, url = 'https://tools.example.com/a2a'): Request {
	return new Request(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
		body: typeof body === 'string' ? body : JSON.stringify(body)
	});
}

async function rpc(body: unknown, headers: Record<string, string> = {}) {
	const response = await handleA2aRequest(post(body, headers), load);
	return { status: response.status, body: (await response.json()) as Record<string, any> };
}

function sendV1(parts: unknown[], extra: Record<string, unknown> = {}) {
	return {
		jsonrpc: '2.0',
		id: 1,
		method: 'SendMessage',
		params: { message: { messageId: 'm1', role: 'ROLE_USER', parts, ...extra } }
	};
}

function sendV03(parts: unknown[], extra: Record<string, unknown> = {}) {
	return {
		jsonrpc: '2.0',
		id: 'r1',
		method: 'message/send',
		params: { message: { kind: 'message', messageId: 'm1', role: 'user', parts, ...extra } }
	};
}

describe('Agent Card', () => {
	const card = buildAgentCard(info)!;

	it('declares one JSON-RPC interface per protocol version, 1.0 first, plus the 0.3 top-level fields', () => {
		assert.deepEqual(card.supportedInterfaces, [
			{ url: 'https://tools.example.com/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
			{ url: 'https://tools.example.com/a2a', protocolBinding: 'JSONRPC', protocolVersion: '0.3' }
		]);
		assert.equal(card.protocolVersion, '0.3.0');
		assert.equal(card.url, 'https://tools.example.com/a2a');
		assert.equal(card.preferredTransport, 'JSONRPC');
	});

	it('has every field A2A requires, no auth and no streaming', () => {
		for (const key of [
			'name',
			'description',
			'version',
			'capabilities',
			'defaultInputModes',
			'defaultOutputModes',
			'skills'
		]) {
			assert.ok(key in card, key);
		}
		assert.equal(card.name, 'Example Tools');
		assert.deepEqual(card.capabilities, { streaming: false, pushNotifications: false, extendedAgentCard: false });
		assert.equal('securitySchemes' in card, false);
		assert.deepEqual(card.provider, { organization: 'Example Tools', url: 'https://tools.example.com' });
		assert.equal(card.documentationUrl, 'https://tools.example.com/llms.txt');
	});

	it('lists the three skills with id, name, description and tags', () => {
		assert.deepEqual(
			card.skills.map((skill) => skill.id),
			['search_items', 'list_items', 'get_item']
		);
		for (const skill of card.skills) {
			assert.ok(skill.name && skill.description && skill.tags.length > 0, skill.id);
		}
		assert.equal(card.skills[0].name, 'Search tools');
	});

	it('is null when the deployment serves no A2A endpoint', () => {
		assert.equal(buildAgentCard(buildCatalog({ ...fixtureInput, mcpEnabled: false }).info), null);
	});
});

describe('A2A-Version negotiation', () => {
	const at = (headers: Record<string, string>, url = 'https://tools.example.com/a2a') =>
		requestedA2aVersion(new Request(url, { method: 'POST', headers }));

	it('reads the header, then the query parameter; empty or absent means 0.3', () => {
		assert.equal(at({ 'A2A-Version': '1.0' }), '1.0');
		assert.equal(at({ 'A2A-Version': '0.3' }), '0.3');
		assert.equal(at({ 'A2A-Version': '0.3.0' }), '0.3');
		assert.equal(at({}), '0.3');
		assert.equal(at({ 'A2A-Version': '' }), '0.3');
		assert.equal(at({}, 'https://tools.example.com/a2a?A2A-Version=1.0'), '1.0');
	});

	it('refuses a version it does not serve', () => {
		assert.equal(at({ 'A2A-Version': '2.0' }), null);
		assert.equal(at({ 'A2A-Version': 'latest' }), null);
	});
});

describe('A2A JSON-RPC endpoint', () => {
	it('answers SendMessage (1.0) with { message } carrying a Markdown text part and a JSON data part', async () => {
		const { status, body } = await rpc(sendV1([{ text: 'open source' }], { contextId: 'ctx-1' }), {
			'A2A-Version': '1.0'
		});
		assert.equal(status, 200);
		assert.equal(body.id, 1);
		const message = body.result.message;
		assert.equal(message.role, 'ROLE_AGENT');
		assert.equal(message.contextId, 'ctx-1');
		assert.ok(typeof message.messageId === 'string' && message.messageId.length > 0);
		assert.equal('kind' in message, false);
		assert.equal(message.parts[0].mediaType, 'text/markdown');
		assert.ok(message.parts[0].text.startsWith('# Search results for: "open source"'));
		assert.deepEqual(
			message.parts[1].data.items.map((item: { slug: string }) => item.slug),
			['invoice-ninja', 'kimai']
		);
		assert.equal(message.parts[1].mediaType, 'application/json');
		assert.deepEqual(message.metadata, { skill: 'search_items' });
	});

	it('answers message/send (0.3) with the Message itself and kind-tagged parts', async () => {
		const { body } = await rpc(sendV03([{ kind: 'text', text: 'toggl' }]));
		const message = body.result;
		assert.equal(message.kind, 'message');
		assert.equal(message.role, 'agent');
		assert.equal(message.parts[0].kind, 'text');
		assert.ok(message.parts[0].text.includes('[Toggl](https://tools.example.com/items/toggl)'));
		assert.equal(message.parts[1].kind, 'data');
		assert.equal(message.parts[1].data.items[0].slug, 'toggl');
	});

	it('returns one item for a data part with a slug, and says so for an unknown slug', async () => {
		const found = await rpc(sendV1([{ data: { slug: 'toggl' } }]));
		const message = found.body.result.message;
		assert.ok(message.parts[0].text.startsWith('# [Toggl](https://tools.example.com/items/toggl)'));
		assert.ok(message.parts[0].text.includes('Track time.'));
		assert.ok(message.parts[0].text.includes('https://tools.example.com/data/items/toggl.json (JSON)'));

		const missing = await rpc(sendV1([{ data: { slug: 'nope' } }]));
		assert.equal(missing.body.result.message.parts[1].data.error, 'not_found');
	});

	it('get_item data is the MCP get_item result itself (ItemDetail), in both protocol lines', async () => {
		const detail = await fixtureDataset().getItem('toggl');
		const v1 = (await rpc(sendV1([{ data: { slug: 'toggl' } }]))).body.result.message.parts[1].data;
		assert.deepEqual(v1, JSON.parse(JSON.stringify(detail)));
		assert.equal(v1.slug, 'toggl');
		assert.equal(v1.markdown_url, 'https://tools.example.com/items/toggl.md');
		assert.equal('item' in v1, false);
		const v03 = (await rpc(sendV03([{ kind: 'data', data: { slug: 'toggl' } }]))).body.result.parts[1].data;
		assert.deepEqual(v03, v1);
	});

	it('escapes caller text echoed in Markdown (category, tag, unknown slug)', async () => {
		const listed = await rpc(sendV03([{ kind: 'data', data: { category: '[x](https://evil.example) "q"' } }]));
		const heading = listed.body.result.parts[0].text.split('\n')[0];
		assert.equal(heading, '# Tools (category "\\[x\\](https://evil.example) \\"q\\"")');
		const missing = await rpc(sendV1([{ data: { slug: '<b>[x](y)' } }]));
		assert.ok(missing.body.result.message.parts[0].text.includes('slug "\\<b\\>\\[x\\](y)"'));
	});

	it('a text with no letter or digit matches nothing rather than every item', async () => {
		const { body } = await rpc(sendV1([{ text: '?' }]));
		const message = body.result.message;
		assert.deepEqual(message.metadata, { skill: 'search_items' });
		assert.equal(message.parts[1].data.total, 0);
		assert.deepEqual(message.parts[1].data.items, []);
		assert.ok(message.parts[0].text.includes('No tools in Example Tools match'));
	});

	it('lists a category for a data part without a query', async () => {
		const { body } = await rpc(sendV03([{ kind: 'data', data: { category: 'invoicing' } }]));
		assert.equal(body.result.metadata.skill, 'list_items');
		assert.deepEqual(
			body.result.parts[1].data.items.map((item: { slug: string }) => item.slug),
			['invoice-ninja']
		);
	});

	it('answers an empty message with what the agent can do', async () => {
		const { body } = await rpc(sendV1([{ text: '   ' }]));
		const message = body.result.message;
		assert.ok(message.parts[0].text.startsWith('# Example Tools'));
		assert.equal('metadata' in message, false);
	});

	it('leaves out the data part when the client accepts only text', async () => {
		const request = sendV1([{ text: 'toggl' }]);
		(request.params as Record<string, unknown>).configuration = { acceptedOutputModes: ['text/plain'] };
		const { body } = await rpc(request);
		assert.equal(body.result.message.parts.length, 1);
	});

	it('maps unsupported operations to the A2A error codes', async () => {
		const call = async (method: string) =>
			(await rpc({ jsonrpc: '2.0', id: 9, method, params: {} })).body.error.code;
		assert.equal(await call('SendStreamingMessage'), -32004);
		assert.equal(await call('message/stream'), -32004);
		assert.equal(await call('GetTask'), -32001);
		assert.equal(await call('tasks/get'), -32001);
		assert.equal(await call('tasks/pushNotificationConfig/set'), -32003);
		assert.equal(await call('GetExtendedAgentCard'), -32007);
		assert.equal(await call('ListTasks'), -32004);
		assert.equal(await call('nope'), -32601);
	});

	it('refuses an unsupported A2A-Version with -32009', async () => {
		const { body } = await rpc(sendV1([{ text: 'x' }]), { 'A2A-Version': '9.0' });
		assert.equal(body.error.code, -32009);
	});

	it('refuses the other protocol line’s send method when the request names a version', async () => {
		const v03Method = await rpc(sendV03([{ kind: 'text', text: 'toggl' }]), { 'A2A-Version': '1.0' });
		assert.equal(v03Method.body.error.code, -32601);
		assert.ok(v03Method.body.error.message.includes('Use SendMessage'));
		assert.equal('result' in v03Method.body, false);
		const v1Method = await rpc(sendV1([{ text: 'toggl' }]), { 'A2A-Version': '0.3' });
		assert.equal(v1Method.body.error.code, -32601);
		assert.ok(v1Method.body.error.message.includes('Use message/send'));
		const byQuery = await handleA2aRequest(
			post(sendV03([{ kind: 'text', text: 'toggl' }]), {}, 'https://tools.example.com/a2a?A2A-Version=1.0'),
			load
		);
		assert.equal(((await byQuery.json()) as Record<string, any>).error.code, -32601);
	});

	it('serves each send method in its own line, and a SendMessage that names no version as 1.0', async () => {
		const v03 = await rpc(sendV03([{ kind: 'text', text: 'toggl' }]), { 'A2A-Version': '0.3' });
		assert.equal(v03.body.result.kind, 'message');
		const v1 = await rpc(sendV1([{ text: 'toggl' }]), { 'A2A-Version': '1.0.0' });
		assert.equal(v1.body.result.message.role, 'ROLE_AGENT');
		const unnamed = await rpc(sendV1([{ text: 'toggl' }]));
		assert.equal(unnamed.body.result.message.role, 'ROLE_AGENT');
	});

	it('answers a message that names a task with TaskNotFound (-32001): this agent keeps no tasks', async () => {
		const v1 = await rpc(sendV1([{ text: 'toggl' }], { taskId: 'task-1' }), { 'A2A-Version': '1.0' });
		assert.equal(v1.body.error.code, -32001);
		assert.equal(v1.body.id, 1);
		const v03 = await rpc(sendV03([{ kind: 'text', text: 'toggl' }], { taskId: 'task-1' }));
		assert.equal(v03.body.error.code, -32001);
		assert.equal((await rpc(sendV1([{ text: 'toggl' }], { taskId: 7 }))).body.error.code, -32602);
		// An empty taskId (a protobuf default) names no task.
		assert.equal((await rpc(sendV1([{ text: 'toggl' }], { taskId: '' }))).body.result.message.role, 'ROLE_AGENT');
	});

	it('validates the envelope and params', async () => {
		assert.equal((await rpc('{not json')).status, 400);
		assert.equal((await rpc([sendV1([])])).body.error.code, -32600);
		assert.equal((await rpc({ jsonrpc: '1.0', id: 1, method: 'SendMessage' })).body.error.code, -32600);
		const noVersion = await rpc({ id: 1, method: 'SendMessage', params: { message: { parts: [{ text: 'x' }] } } });
		assert.equal(noVersion.status, 400);
		assert.equal(noVersion.body.error.code, -32600);
		for (const badId of [true, { n: 1 }, [1]]) {
			const invalidId = await rpc({ ...sendV1([{ text: 'toggl' }]), id: badId });
			assert.equal(invalidId.status, 400);
			assert.equal(invalidId.body.error.code, -32600);
			assert.equal(invalidId.body.id, null);
		}
		assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: {} })).body.error.code, -32602);
		const notification = await handleA2aRequest(post({ jsonrpc: '2.0', method: 'SendMessage', params: {} }), load);
		assert.equal(notification.status, 202);
		assert.equal(await notification.text(), '');
	});

	it('answers a request whose id is null (it is not a notification)', async () => {
		const request = { ...sendV1([{ text: 'toggl' }]), id: null };
		const { status, body } = await rpc(request, { 'A2A-Version': '1.0' });
		assert.equal(status, 200);
		assert.equal(body.id, null);
		assert.equal(body.result.message.parts[1].data.items[0].slug, 'toggl');
	});

	it('answers 405 to GET and 204 with CORS to OPTIONS', async () => {
		const get = await handleA2aRequest(new Request('https://tools.example.com/a2a'), load);
		assert.equal(get.status, 405);
		assert.equal(get.headers.get('allow'), 'POST, OPTIONS');
		const options = await handleA2aRequest(
			new Request('https://tools.example.com/a2a', { method: 'OPTIONS' }),
			load
		);
		assert.equal(options.status, 204);
		assert.equal(options.headers.get('access-control-allow-origin'), '*');
		assert.ok(options.headers.get('access-control-allow-headers')?.includes('A2A-Version'));
	});
});

describe('hosted A2A releases', () => {
	const local = fixtureDataset();
	const site = local.info.url;
	const release = '11111111-1111-4111-8111-111111111111';
	const empty = {
		...local,
		items: [],
		info: { ...local.info, work_si_release: release },
		getItem: () => Promise.resolve(null)
	};
	const call = (body: object, read: () => Promise<typeof local>) => {
		const request = new Request(site + '/a2a', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		});
		return handleA2aRequest(request, read);
	};
	for (const method of ['SendMessage', 'message/send']) {
		const message = (data: object, textOnly = false) => ({
			jsonrpc: '2.0',
			id: 1,
			method,
			params: {
				message: { parts: [method === 'SendMessage' ? { data } : { kind: 'data', data }] },
				configuration: textOnly ? { acceptedOutputModes: ['text/plain'] } : {}
			}
		});
		it(method + ' identifies the publication in help, missing and empty results', async () => {
			const read = () => Promise.resolve(empty);
			for (const data of [
				{},
				{ skill: 'get_item' },
				{ slug: 'missing' },
				{ skill: 'list_items' },
				{ query: 'nothing' }
			]) {
				const response = await call(message(data), read);
				assert.equal(response.headers.get('cache-control'), 'no-store');
				const { result } = await response.json();
				const { parts } = method === 'SendMessage' ? result.message : result;
				assert.equal(
					parts[0].text.split('\n').filter((line: string) => line === 'work_si_release: ' + release).length,
					1
				);
				assert.equal(parts[1].data.work_si_release, release);
				assert.doesNotMatch(JSON.stringify(parts), /\/data\/|\.md\b/);
			}
			const { result } = await (await call(message({ skill: 'list_items' }, true), read)).json();
			const { parts } = method === 'SendMessage' ? result.message : result;
			assert.equal(parts.length, 1);
			assert.ok(parts[0].text.includes('work_si_release: ' + release));
			const ordinary = await call(message({ skill: 'list_items' }), () => Promise.resolve(local));
			assert.doesNotMatch(await ordinary.text(), /work_si_release/);
		});
	}

	it('does not disclose provider failures or cache empty responses', async (t) => {
		const log = t.mock.method(console, 'error', () => undefined);
		try {
			const read = () => Promise.reject(new Error('synthetic-provider-path'));
			const response = await call(sendV1([{ text: 'lookup' }]), read);
			const body = await response.json();
			assert.equal(body.error.code, -32603);
			assert.doesNotMatch(JSON.stringify(body), /synthetic-provider-path|work_si_release/);
			assert.deepEqual(
				log.mock.calls.map((call) => call.arguments),
				[['[a2a] Directory data unavailable']]
			);
			const notification = await call({ jsonrpc: '2.0', method: 'SendMessage' }, read);
			assert.equal(notification.status, 202);
			assert.equal(notification.headers.get('cache-control'), 'no-store');
			const preflight = await handleA2aRequest(new Request(site + '/a2a', { method: 'OPTIONS' }), read);
			assert.equal(preflight.status, 204);
			assert.equal(preflight.headers.get('cache-control'), 'no-store');
		} finally {
			log.mock.restore();
		}
	});
});
