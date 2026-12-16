import type { UIMessage } from 'ai';
import type { VisitorCard } from '@ever-works/plugin-ai-chat/visitor';
import { isItemSlug, MAX_SERVABLE_ITEM_SLUG_LENGTH } from './item-slug';

export interface DirectoryHit {
	slug: string;
	name: string;
	tagline?: string;
}

export function isDirectoryHit(value: unknown): value is DirectoryHit {
	if (!value || typeof value !== 'object') return false;
	const row = value as Record<string, unknown>;
	return (
		typeof row.slug === 'string' &&
		row.slug.length <= MAX_SERVABLE_ITEM_SLUG_LENGTH &&
		isItemSlug(row.slug) &&
		typeof row.name === 'string'
	);
}

interface CanvasResult {
	release?: string;
	id: string;
	title?: string;
	item?: DirectoryHit;
	items: VisitorCard[];
}

/** Only completed public directory tools and validated visitor replies can select a page. */
export function canvasResult(messages: UIMessage[]): CanvasResult | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== 'assistant') continue;
		for (let j = message.parts.length - 1; j >= 0; j--) {
			const part = message.parts[j];
			const id = message.id + '-' + j;
			if (part.type === 'data-visitor') {
				const canvas = (part.data as { canvas?: Omit<CanvasResult, 'id'> } | null)?.canvas;
				const release = (part.data as { release?: string } | null)?.release;
				if (!canvas && release) return null;
				if (canvas?.item && isDirectoryHit(canvas.item))
					return { id, ...(release && { release }), item: canvas.item, items: [canvas.item] };
				if (Array.isArray(canvas?.items) && canvas.items.length) {
					const items = canvas.items.filter(
						(card) =>
							card && typeof card.name === 'string' && (card.slug === undefined || isDirectoryHit(card))
					);
					return {
						id,
						...(release && { release }),
						title: typeof canvas.title === 'string' ? canvas.title : undefined,
						items
					};
				}
			}
			if (!('state' in part) || part.state !== 'output-available' || !('output' in part)) continue;
			const name = part.type === 'dynamic-tool' ? part.toolName : part.type.replace(/^tool-/, '');
			if (name === 'getItemDetails' && isDirectoryHit(part.output)) {
				return { id, item: part.output, items: [part.output] };
			}
			if (name === 'searchItems' && Array.isArray(part.output)) {
				return { id, items: part.output.filter(isDirectoryHit).slice(0, 20) };
			}
		}
	}
	return null;
}
