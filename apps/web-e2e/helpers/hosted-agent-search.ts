import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, type APIRequestContext, type APIResponse } from '@playwright/test';

export const hostedProject = 'hosted-agent-search';
export const directoryPort = 39101;
export const directoryOrigin = `http://127.0.0.1:${directoryPort}`;
const manifestPort = 39102;
export const serviceOrigin = `http://127.0.0.1:${manifestPort}`;

const first = '11111111-1111-4111-8111-111111111111';
const second = '22222222-2222-4222-8222-222222222222';
const item = {
	slug: 'clock',
	title: 'Public Clock',
	description: 'Schedule synthetic reminders.',
	path: '/item/clock',
	digest: 'b83e70088f28ed7ac5897d2da18fd82c8a97be66e150fe239d3fa2d13faf91c0'
};

function noStore(response: APIResponse, status: number) {
	expect(response.status()).toBe(status);
	expect(response.headers()['cache-control']).toContain('no-store');
	expect(response.headers()['cache-control']).not.toContain('public');
}

const readApi = [
	'/data/items.json',
	'/data/items/clock.json',
	'/data/categories.json',
	'/data/tags.json',
	'/.well-known/api-catalog'
];

async function checkReadApi(request: APIRequestContext, release: string) {
	for (const path of readApi) {
		const response = await request.get(path);
		const missing = path === '/data/items/clock.json' && release === second;
		noStore(response, missing ? 404 : 200);
		expect(response.headers()['x-work-si-release']).toBe(release);
		expect(response.headers()['access-control-expose-headers']).toContain('X-Work-SI-Release');
		const text = await response.text();
		if (release === first && path.startsWith('/data/items')) {
			expect(text).toContain(item.title);
			expect(text).toContain(item.description);
		} else {
			expect(text).not.toContain(item.title);
		}
	}
}

async function checkHostedItem(request: APIRequestContext) {
	async function send(data: Record<string, string>) {
		const response = await request.post('/a2a', {
			data: {
				jsonrpc: '2.0',
				id: 1,
				method: 'SendMessage',
				params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ data }] } }
			}
		});
		noStore(response, 200);
		const { result } = await response.json();
		return result.message.parts;
	}
	const help = await send({ skill: 'get_item' });
	expect(help[0].text).toContain('`{"slug": "example-slug"}`');
	const found = await send({ slug: item.slug });
	expect(found[1].data).toMatchObject({ slug: item.slug, name: item.title, work_si_release: first });
}

async function checkDiscovery(request: APIRequestContext) {
	const directory = await request.get('/data/directory.json');
	noStore(directory, 200);
	expect(await directory.json()).toMatchObject({
		work_si_release: first,
		endpoints: {
			a2a: directoryOrigin + '/a2a',
			agent_card: directoryOrigin + '/.well-known/agent-card.json',
			search: directoryOrigin + '/.well-known/search?q={query}'
		}
	});
	for (const path of ['/.well-known/agent-card.json', '/.well-known/agent.json']) {
		const card = await request.get(path);
		noStore(card, 200);
		expect(card.headers()['x-work-si-release']).toBe(first);
		const body = await card.json();
		expect(body.url).toBe(directoryOrigin + '/a2a');
		expect(JSON.stringify(body.skills)).not.toContain('Markdown write-up');
	}
	const openapi = await request.get('/data/openapi.json');
	noStore(openapi, 200);
	const { paths } = await openapi.json();
	expect(paths['/.well-known/search'].get.operationId).toBe('agentSearch');
	expect(paths['/a2a'].post).toBeDefined();
}

/** Exercise the real Next routes. Only the operator's public manifest service is simulated. */
export async function verifyHostedSearch(request: APIRequestContext) {
	let release: string | null = first;
	let manifestHits = 0;
	const server = createServer((req, res) => {
		if (req.url === '/api/work-si/manifest') manifestHits++;
		const valid =
			req.method === 'GET' &&
			req.url === '/api/work-si/manifest' &&
			req.headers.origin === directoryOrigin &&
			!req.headers.cookie &&
			!req.headers.authorization;
		if (!valid || !release) {
			res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
			return;
		}
		res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
		res.end(
			JSON.stringify({
				work_si_release: release,
				origin: directoryOrigin,
				sources: release === first ? [item] : []
			})
		);
	});
	server.listen(manifestPort, '127.0.0.1');
	await once(server, 'listening');
	try {
		const query = '/.well-known/search?q=clock';
		noStore(await request.get('/.well-known/search'), 400);
		expect(manifestHits).toBe(0);
		const published = await request.get(query);
		expect(manifestHits).toBeGreaterThan(0);
		noStore(published, 200);
		expect(published.headers()['x-work-si-release']).toBe(first);
		const text = await published.text();
		expect(text).toContain('work_si_release: ' + first);
		expect(text).toContain(`[Public Clock](${directoryOrigin}/items/clock)`);
		expect(text).not.toContain('/data/');
		await checkDiscovery(request);
		await checkHostedItem(request);
		await checkReadApi(request, first);

		release = second;
		await checkReadApi(request, second);
		const head = await request.head(query);
		noStore(head, 200);
		expect(head.headers()['x-work-si-release']).toBe(second);
		expect(await head.text()).toBe('');
		const empty = await request.get(query);
		noStore(empty, 200);
		expect(empty.headers()['x-work-si-release']).toBe(second);
		expect(await empty.text()).toContain('work_si_release: ' + second);
		expect(await empty.text()).not.toContain('Public Clock');

		release = null;
		for (const path of [
			query,
			...readApi,
			'/.well-known/agent-card.json',
			'/.well-known/agent.json',
			'/data/directory.json',
			'/data/openapi.json'
		]) {
			const withdrawn = await request.get(path);
			noStore(withdrawn, 503);
			expect(withdrawn.headers()['x-work-si-release']).toBeUndefined();
			expect(await withdrawn.text()).not.toContain('Public Clock');
			if (path === query) {
				expect(withdrawn.headers()['content-type']).toContain('text/markdown');
				expect(await withdrawn.text()).toContain('# Error\n\nThe directory data could not be read.');
			}
		}
	} finally {
		const closed = once(server, 'close');
		server.close();
		server.closeAllConnections();
		await closed;
	}
}
