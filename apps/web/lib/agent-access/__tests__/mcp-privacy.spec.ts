import assert from 'node:assert/strict';
import { it } from 'node:test';
import { handleMcpRequest } from '../mcp';
import { fixtureDataset } from './fixtures';

function search(query: string) {
	const params = { name: 'search_items', arguments: { query } };
	return new Request('https://tools.example.com/mcp', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params })
	});
}

it('reports a data loading failure as -32603 with one fixed log message', async (t) => {
	const log = t.mock.method(console, 'error', () => undefined);
	try {
		const offline = () => Promise.reject(new Error('synthetic-provider-path'));
		const response = await handleMcpRequest(search('synthetic-query'), offline);
		assert.equal(response.headers.get('cache-control'), 'no-store');
		assert.deepEqual(await response.json(), {
			jsonrpc: '2.0',
			id: 1,
			error: { code: -32603, message: 'Internal error while reading the directory data' }
		});

		const invalid = await handleMcpRequest(search(''), () => Promise.resolve(fixtureDataset()));
		assert.equal((await invalid.json()).result.isError, true);
		assert.deepEqual(
			log.mock.calls.map((call) => call.arguments),
			[['[mcp] Directory data unavailable']]
		);
	} finally {
		log.mock.restore();
	}
});
