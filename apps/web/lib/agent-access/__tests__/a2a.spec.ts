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
		assert.equal(message.parts[1].data.item.slug, 'toggl');
		assert.equal(message.parts[1].data.json, 'https://tools.example.com/data/items/toggl.json');

		const missing = await rpc(sendV1([{ data: { slug: 'nope' } }]));
		assert.equal(missing.body.result.message.parts[1].data.error, 'not_found');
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

	it('validates the envelope and params', async () => {
		assert.equal((await rpc('{not json')).status, 400);
		assert.equal((await rpc([sendV1([])])).body.error.code, -32600);
		assert.equal((await rpc({ jsonrpc: '1.0', id: 1, method: 'SendMessage' })).body.error.code, -32600);
		assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: {} })).body.error.code, -32602);
		const notification = await handleA2aRequest(post({ jsonrpc: '2.0', method: 'SendMessage', params: {} }), load);
		assert.equal(notification.status, 202);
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
