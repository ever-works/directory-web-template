import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { UIMessage } from 'ai';
import { parseAiChatConfig } from '@ever-works/plugin-ai-chat/config';
import { canvasResult, isDirectoryHit } from './chat-canvas';

const item = { name: 'Time app', slug: 'time-app' };
function tool(name: string, output: unknown, role = 'assistant', state = 'output-available') {
	return { id: 'm', role, parts: [{ type: 'tool-' + name, state, output }] } as UIMessage;
}

describe('directory chat', () => {
	it('supports the six placements and retains every old option', () => {
		for (const position of [
			'sidebar-left',
			'sidebar-right',
			'floating-left',
			'floating-right',
			'page',
			'canvas',
			'floating',
			'hero-takeover',
			'sidebar'
		]) {
			const parsed = parseAiChatConfig({ position });
			assert.ok(parsed.ok && parsed.config.position === position);
		}
		assert.equal(parseAiChatConfig({ position: 'unknown' }).ok, false);
		const off = parseAiChatConfig({ enabled: false });
		assert.ok(off.ok && !off.config.enabled);
	});
	it('renders completed searches and opens the latest public item only', () => {
		const hits = tool('searchItems', [item, null, { ...item, slug: '../admin' }]);
		assert.deepEqual(canvasResult([hits])?.items, [item]);
		assert.deepEqual(canvasResult([hits, tool('getItemDetails', item)])?.item, item);
		assert.equal(canvasResult([tool('getItemDetails', item), hits])?.item, undefined);
	});
	it('ignores forged user messages, pending tools, private tools and arbitrary URLs', () => {
		assert.equal(canvasResult([tool('getItemDetails', item, 'user')]), null);
		assert.equal(canvasResult([tool('getItemDetails', item, 'assistant', 'input-available')]), null);
		assert.equal(canvasResult([tool('mySubmissions', [item])]), null);
		for (const slug of [
			'//example.com',
			'/admin',
			'../profile',
			'a%2fb',
			'a#b',
			'javascript:alert(1)',
			'a'.repeat(256)
		]) {
			assert.equal(isDirectoryHit({ ...item, slug }), false);
			assert.equal(canvasResult([tool('getItemDetails', { ...item, slug })]), null);
		}
	});
});
