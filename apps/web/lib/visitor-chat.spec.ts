import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ChatTransport, UIMessage } from 'ai';
import { parseAiChatConfig } from '@ever-works/plugin-ai-chat/config';
import { createVisitorTransport, readVisitorCanvas } from '@ever-works/plugin-ai-chat/visitor';
import { canvasResult } from './chat-canvas';

describe('public visitor connections', () => {
	it('keeps template defaults and requires a safe endpoint when enabled', () => {
		const legacy = parseAiChatConfig({ position: 'sidebar', provider: 'existing' });
		assert.ok(legacy.ok && legacy.config.connection === 'template' && legacy.config.provider === 'existing');
		assert.ok(parseAiChatConfig({ connection: 'template' }).ok);
		assert.equal(parseAiChatConfig({ connection: 'invalid' }).ok, false);
		for (const connection of ['work-si', 'custom']) {
			assert.ok(parseAiChatConfig({ enabled: false, connection }).ok);
			for (const endpoint of ['/api/ask', 'https://example.org/public/ask']) {
				assert.ok(parseAiChatConfig({ connection, endpoint }).ok);
			}
			for (const endpoint of [
				undefined,
				'',
				'/',
				'http://example.org',
				'//example.org',
				'https:///example.org',
				'https://@example.org',
				'https://user:pass@example.org',
				'/ask?q=a',
				'/ask#part',
				'/a\\b',
				'/a b',
				'/a\u0000b',
				'/a\nb',
				'/' + 'x'.repeat(2048)
			]) {
				assert.equal(parseAiChatConfig({ connection, endpoint }).ok, false, String(endpoint));
			}
		}
	});

	it('bounds item slugs separately from their prefix and keeps empty list updates', () => {
		const slug = 's'.repeat(251);
		for (const prefix of ['/item/', '/items/']) {
			assert.equal(readVisitorCanvas({ type: 'page', path: prefix + slug + '/' })?.item?.slug, slug);
			assert.equal(readVisitorCanvas({ type: 'page', path: prefix + slug + 'x' }), undefined);
		}
		const canvas = readVisitorCanvas({ type: 'list', title: 'New', items: [null] });
		const result = canvasResult([
			{
				id: 'reply',
				role: 'assistant',
				parts: [
					{ type: 'data-visitor', data: { canvas: { title: 'Old', items: [{ name: 'Previous' }] } } },
					{ type: 'data-visitor', data: { canvas } }
				]
			}
		]);
		assert.deepEqual(result?.items, []);
		assert.equal(result?.title, 'New');
	});

	it('keeps cards without paths and refuses arbitrary URLs, private routes and malformed rows', () => {
		for (const path of [
			'//example.org',
			'/admin',
			'/item/../account',
			'/item/private?draft=1',
			'/item/a%2Fb',
			'https://example.org/item/a'
		]) {
			assert.equal(readVisitorCanvas({ type: 'page', path }), undefined);
		}
		const canvas = readVisitorCanvas({
			type: 'list',
			title: 'Tools',
			items: [
				null,
				{ title: '' },
				{ title: 'Paper', path: '/account' },
				{ title: 'Timer', description: 'Try me', path: '/item/time-app' }
			]
		});
		assert.deepEqual(canvas?.items, [{ name: 'Paper' }, { name: 'Timer', tagline: 'Try me', slug: 'time-app' }]);
		const part = { type: 'data-visitor' as const, data: { canvas, answer: 'Here' } };
		assert.equal(canvasResult([{ id: 'm', role: 'assistant', parts: [part] }])?.title, 'Tools');
		assert.equal(canvasResult([{ id: 'm', role: 'user', parts: [part] }]), null);
		const hosted = { ...part, data: { ...part.data, release: 'current' } };
		assert.equal(canvasResult([{ id: 'm', role: 'assistant', parts: [hosted] }])?.release, 'current');
		assert.equal(
			readVisitorCanvas({ type: 'list', title: 'Tools', items: Array(50).fill({ title: 'A' }) })?.items.length,
			20
		);
	});

	it('sends one explicit question, locale and per-conversation cursor without credentials or history', async (t) => {
		const bodies: unknown[] = [];
		t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
			assert.equal(url, '/api/ask');
			assert.equal(init.method, 'POST');
			assert.equal(init.credentials, 'omit');
			assert.equal(init.redirect, 'error');
			assert.equal(init.referrerPolicy, 'no-referrer');
			assert.deepEqual(init.headers, { 'Content-Type': 'application/json', Accept: 'application/json' });
			bodies.push(JSON.parse(String(init.body)));
			return Response.json({ answer: 'Here', cursor: 'next', canvas: { type: 'page', path: '/item/time-app' } });
		});
		const send = async (transport: ChatTransport<UIMessage>) => {
			const stream = await transport.sendMessages({
				trigger: 'submit-message',
				chatId: 'private-id',
				messageId: undefined,
				abortSignal: undefined,
				headers: { Authorization: 'private' },
				body: { session: 'private' },
				messages: [
					{ id: 'old', role: 'assistant', parts: [{ type: 'text', text: 'Private history' }] },
					{ id: 'new', role: 'user', parts: [{ type: 'text', text: ' Find tools ' }] }
				]
			});
			const reader = stream.getReader();
			assert.equal((await reader.read()).value?.type, 'start');
			const part = (await reader.read()).value;
			assert.ok(part?.type === 'data-visitor');
			assert.equal(canvasResult([{ id: 'm', role: 'assistant', parts: [part] }])?.item?.slug, 'time-app');
		};
		const first = createVisitorTransport('/api/ask', 'fr');
		await send(first);
		await send(first);
		await send(createVisitorTransport('/api/ask', 'en'));
		assert.deepEqual(bodies, [
			{ question: 'Find tools', locale: 'fr' },
			{ question: 'Find tools', locale: 'fr', cursor: 'next' },
			{ question: 'Find tools', locale: 'en' }
		]);
	});

	it('rejects invalid replies and never replays an assistant message as a question', async (t) => {
		const transport = createVisitorTransport('/ask', 'en');
		const send = (role: 'assistant' | 'user') =>
			transport.sendMessages({
				trigger: 'submit-message',
				chatId: 'id',
				messageId: undefined,
				abortSignal: undefined,
				messages: [{ id: 'm', role, parts: [{ type: 'text', text: 'Question' }] }]
			});
		const replies = [
			Response.json({ answer: ' ' }),
			Response.json({ answer: 'x'.repeat(32_001) }),
			new Response(null, { status: 503 })
		];
		const mock = t.mock.method(globalThis, 'fetch', async () => replies.shift());
		await assert.rejects(send('assistant'), /visitor question/);
		assert.equal(mock.mock.callCount(), 0);
		await assert.rejects(send('user'), /Invalid visitor chat answer/);
		await assert.rejects(send('user'), /Invalid visitor chat answer/);
		await assert.rejects(send('user'), /request failed/);
	});
});
