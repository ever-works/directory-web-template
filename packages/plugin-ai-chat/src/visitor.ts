import { askHosted, type PublicPins } from './release';
import type { ChatTransport, UIMessage, UIMessageChunk } from 'ai';

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isText(value: unknown, limit: number): value is string {
	return typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
}

/** Never turn a service-provided URL into a navigation target. Only item slugs cross the boundary. */
function itemSlug(value: unknown): string | undefined {
	if (typeof value !== 'string') return;
	return /^\/items?\/([a-zA-Z0-9_-]{1,251})\/?$/.exec(value)?.[1];
}

export interface VisitorCard {
	name: string;
	tagline?: string;
	slug?: string;
}

export function readVisitorCanvas(value: unknown) {
	if (!isRecord(value)) return;
	if (value.type === 'page') {
		const slug = itemSlug(value.path);
		if (slug) return { item: { slug, name: slug }, items: [] };
	}
	if (value.type !== 'list' || !isText(value.title, 200) || !Array.isArray(value.items)) return;
	const items: VisitorCard[] = [];
	for (const row of value.items.slice(0, 20)) {
		if (!isRecord(row) || !isText(row.title, 200)) continue;
		const card: VisitorCard = { name: row.title };
		if (isText(row.description, 2000)) card.tagline = row.description;
		const slug = itemSlug(row.path);
		if (slug) card.slug = slug;
		items.push(card);
	}
	return { title: value.title, items };
}

/** A visitor conversation belongs to this mounted transport. Nothing is persisted or resumed. */
export function createVisitorTransport(
	endpoint: string,
	locale: string,
	pins?: PublicPins,
	invalidate?: () => void
): ChatTransport<UIMessage> & { resetPreview: (expected: string) => void } {
	let release: string | undefined;
	let cursor: string | undefined;
	let generation = 0;
	return {
		resetPreview(expected) {
			if (expected !== release) return;
			generation++;
			cursor = release = undefined;
			invalidate?.();
		},
		async sendMessages({ messages, trigger, abortSignal }) {
			const started = generation;
			const latest = messages.at(-1);
			const part = latest?.parts.at(-1);
			if (trigger !== 'submit-message' || latest?.role !== 'user' || part?.type !== 'text' || !part.text.trim()) {
				throw new Error('Expected a visitor question');
			}

			const hosted = pins
				? await askHosted(
						pins,
						part.text.trim(),
						locale,
						{ work_si_release: release, cursor },
						() => {
							if (started !== generation) return;
							cursor = release = undefined;
							invalidate?.();
						},
						abortSignal
					)
				: undefined;
			let reply: unknown = hosted;
			if (!hosted) {
				const response = await fetch(endpoint, {
					method: 'POST',
					credentials: 'omit',
					redirect: 'error',
					referrerPolicy: 'no-referrer',
					cache: 'no-store',
					headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
					body: JSON.stringify({ question: part.text.trim(), locale, cursor }),
					signal: abortSignal
				});
				if (!response.ok) throw new Error('Visitor chat request failed');
				reply = await response.json();
			}
			if (!isRecord(reply) || !isText(reply.answer, 32_000)) throw new Error('Invalid visitor chat answer');
			abortSignal?.throwIfAborted();
			if (started !== generation) throw new Error('Directory preview changed');
			cursor = isText(reply.cursor, 4096) ? reply.cursor : undefined;
			release = hosted?.work_si_release;
			const answer = reply.answer;
			const canvas = readVisitorCanvas(reply.canvas);
			return new ReadableStream<UIMessageChunk>({
				start(controller) {
					controller.enqueue({ type: 'start' });
					controller.enqueue({
						type: 'data-visitor',
						data: {
							answer,
							canvas,
							...(hosted && { sources: hosted.sources, claims: hosted.claims, release })
						}
					});
					controller.enqueue({ type: 'finish' });
					controller.close();
				}
			});
		},
		async reconnectToStream() {
			return null;
		}
	};
}
