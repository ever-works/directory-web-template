import type { UIMessage } from 'ai';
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

/** Only completed, public directory tools can supply content or select a page. */
export function canvasResult(messages: UIMessage[]) {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== 'assistant') continue;
		for (let j = message.parts.length - 1; j >= 0; j--) {
			const part = message.parts[j];
			if (!('state' in part) || part.state !== 'output-available' || !('output' in part)) continue;
			const name = part.type === 'dynamic-tool' ? part.toolName : part.type.replace(/^tool-/, '');
			const id = message.id + '-' + j;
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
