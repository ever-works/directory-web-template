/**
 * `/.well-known/search` — site search for agents (Agent Access Contract v1).
 *
 * Follows the convention of Cloudflare's "Search for Agents"
 * (https://developers.cloudflare.com/ai-search/how-to/search-for-agents/):
 * `GET /.well-known/search?q=<query>` answers retrieved content as Markdown
 * (not a generated answer), and every HTML page advertises the endpoint with
 * `<meta name="agent:instructions|agent:endpoint|agent:method|agent:documentation">`.
 * Here the results come from the directory's own ranking (`searchSummaries`,
 * the same as the MCP `search_items` tool), so no external index is needed.
 *
 * - `q` (or `query`): the search text, required; `limit`: 1-50, default 10.
 * - `GET` / `HEAD` -> 200 `text/markdown`; a missing `q` -> 400 with usage.
 * - `OPTIONS` -> 204 CORS preflight; any other method -> 405.
 *
 * Framework-free (WHATWG `Request` / `Response`), shared with the minimal template.
 */

import type { AgentDataset, DirectoryEndpoints, DirectoryInfo, ItemSummary } from './types';
import { searchSummaries } from './search';

export const AGENT_SEARCH_DEFAULT_LIMIT = 10;
export const AGENT_SEARCH_MAX_LIMIT = 50;
export const AGENT_SEARCH_CONTENT_TYPE = 'text/markdown; charset=utf-8';

const SEARCH_CORS_HEADERS: Readonly<Record<string, string>> = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
	'Access-Control-Allow-Headers': 'Content-Type, Accept'
};

/** The four `<meta name="agent:*">` tags every HTML page carries, or null when the deployment serves no search. */
export interface AgentSearchMeta {
	instructions: string;
	endpoint: string;
	method: 'GET';
	documentation: string;
}

/** What the `agent:*` meta tags need (a page layout has it without loading the whole dataset). */
export interface AgentSearchMetaInput {
	name: string;
	items_name: string;
	endpoints: Pick<DirectoryEndpoints, 'search' | 'llms'>;
}

/** `agent:*` meta values for the directory; `endpoint` keeps a literal `{query}` placeholder. */
export function buildAgentSearchMeta(info: AgentSearchMetaInput): AgentSearchMeta | null {
	if (!info.endpoints.search) return null;
	const items = info.items_name.toLowerCase();
	return {
		instructions:
			`Use this search API to find ${items} in ${info.name} with keywords or a natural-language query: ` +
			`GET the endpoint with the URL-encoded query in place of {query} (optional &limit=1-${AGENT_SEARCH_MAX_LIMIT}). ` +
			`Results are returned in Markdown, best match first, each with its page, website and JSON links. ` +
			`The JSON Read API, the MCP server and the A2A agent are described in ${info.endpoints.llms}.`,
		endpoint: info.endpoints.search,
		method: 'GET',
		documentation: info.endpoints.llms
	};
}

/** Link text safe inside `[...]`. */
function linkText(value: string): string {
	return value
		.replace(/[[\]\\]/g, '\\$&')
		.replace(/\s+/g, ' ')
		.trim();
}

function oneLine(value: string): string {
	return value.replace(/\s+/g, ' ').trim();
}

/** `/data/items/{slug}.json` for one item. */
export function itemJsonUrl(info: Pick<DirectoryInfo, 'endpoints'>, slug: string): string {
	return info.endpoints.item.replace('{slug}', encodeURIComponent(slug));
}

/** The Markdown mirror of an item page. */
export function itemMarkdownUrl(info: Pick<DirectoryInfo, 'url'>, slug: string): string {
	return `${info.url}/items/${encodeURIComponent(slug)}.md`;
}

/** One search hit as a Markdown section (`## n. [Name](url)` and its facts). */
export function itemMarkdownSection(
	info: Pick<DirectoryInfo, 'url' | 'endpoints'>,
	item: ItemSummary,
	rank: number
): string {
	const lines = [`## ${rank}. [${linkText(item.name)}](${item.url})`, ''];
	if (item.description) lines.push(oneLine(item.description), '');
	if (item.website) lines.push(`- Website: ${item.website}`);
	if (item.categories.length > 0) lines.push(`- Categories: ${item.categories.join(', ')}`);
	if (item.tags.length > 0) lines.push(`- Tags: ${item.tags.join(', ')}`);
	if (item.featured) lines.push('- Featured');
	lines.push(`- Details: ${itemMarkdownUrl(info, item.slug)} (Markdown), ${itemJsonUrl(info, item.slug)} (JSON)`);
	return lines.join('\n');
}

export interface AgentSearchResult {
	query: string;
	total: number;
	items: ItemSummary[];
}

/** Best matches for `query` (every token must match), capped at `limit`. */
export function runAgentSearch(dataset: Pick<AgentDataset, 'items'>, query: string, limit: number): AgentSearchResult {
	const hits = searchSummaries(dataset.items, query);
	return { query, total: hits.length, items: hits.slice(0, limit) };
}

/** The Markdown answer of `/.well-known/search` (also the text part of an A2A search reply). */
export function renderAgentSearchMarkdown(info: DirectoryInfo, result: AgentSearchResult): string {
	const items = info.items_name.toLowerCase();
	const lines = [`# Search results for: "${oneLine(result.query).replace(/"/g, '\\"')}"`, ''];
	if (result.items.length === 0) {
		lines.push(
			`No ${items} in ${info.name} match every word of this query. Try fewer or broader words, ` +
				`or browse the categories: ${info.endpoints.categories}.`,
			''
		);
		return lines.join('\n');
	}
	const shown =
		result.total > result.items.length
			? `The ${result.items.length} best of ${result.total} matching ${items}`
			: `${result.total} matching ${result.total === 1 ? info.item_name.toLowerCase() : items}`;
	lines.push(`${shown} in [${linkText(info.name)}](${info.url}), best match first.`, '');
	result.items.forEach((item, index) => lines.push(itemMarkdownSection(info, item, index + 1), ''));
	lines.push(`More: the JSON Read API, MCP server and A2A agent are described in ${info.endpoints.llms}.`, '');
	return lines.join('\n');
}

function markdownResponse(body: string, status: number, method: string, extra: Record<string, string> = {}): Response {
	return new Response(method === 'HEAD' ? null : body, {
		status,
		headers: {
			'Content-Type': AGENT_SEARCH_CONTENT_TYPE,
			'Cache-Control': status === 200 ? 'public, max-age=300, s-maxage=900' : 'public, max-age=60, s-maxage=60',
			...SEARCH_CORS_HEADERS,
			...extra
		}
	});
}

/** The `limit` query parameter clamped to [1, AGENT_SEARCH_MAX_LIMIT]; the default when absent or not a number. */
export function searchLimit(raw: string | null): number {
	const value = raw === null || raw.trim() === '' ? NaN : Number(raw);
	if (!Number.isFinite(value)) return AGENT_SEARCH_DEFAULT_LIMIT;
	return Math.min(AGENT_SEARCH_MAX_LIMIT, Math.max(1, Math.floor(value)));
}

/**
 * Answer one `/.well-known/search` request.
 *
 * @param loadDataset - Resolves the directory data; called only for a GET / HEAD with a query.
 */
export async function handleAgentSearchRequest(
	request: Request,
	loadDataset: () => Promise<AgentDataset>
): Promise<Response> {
	const method = request.method.toUpperCase();
	if (method === 'OPTIONS') {
		return new Response(null, {
			status: 204,
			headers: { ...SEARCH_CORS_HEADERS, 'Access-Control-Max-Age': '86400' }
		});
	}
	if (method !== 'GET' && method !== 'HEAD') {
		return markdownResponse('Method not allowed. Use GET /.well-known/search?q=<query>.\n', 405, method, {
			Allow: 'GET, HEAD, OPTIONS'
		});
	}

	const params = new URL(request.url).searchParams;
	const query = (params.get('q') ?? params.get('query') ?? '').trim();
	if (!query) {
		return markdownResponse(
			'# Missing query\n\nPass the search text in `q`, e.g. `/.well-known/search?q=open+source`. ' +
				`Optional: \`limit\` (1-${AGENT_SEARCH_MAX_LIMIT}, default ${AGENT_SEARCH_DEFAULT_LIMIT}).\n`,
			400,
			method
		);
	}

	try {
		const dataset = await loadDataset();
		const result = runAgentSearch(dataset, query.slice(0, 500), searchLimit(params.get('limit')));
		return markdownResponse(renderAgentSearchMarkdown(dataset.info, result), 200, method);
	} catch (error) {
		// The detail stays in the server log: it can name filesystem paths.
		console.error('[agent-search] request failed:', error);
		return markdownResponse('# Error\n\nThe directory data could not be read. Try again later.\n', 500, method, {
			'Cache-Control': 'no-store'
		});
	}
}
