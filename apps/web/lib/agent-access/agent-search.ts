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
 * - `q` (or `query`): the search text, required (the first 500 characters are
 *   used); `limit`: 1-50, default 10. A query with no letter or digit matches nothing.
 * - `GET` / `HEAD` -> 200 `text/markdown`; a missing `q` -> 400 with usage.
 * - `OPTIONS` -> 204 CORS preflight; any other method -> 405.
 * - CORS and `Cache-Control` are those of the Read API (`http.ts`).
 *
 * Hosted projections use no-store on every response. Successful searches name their public release.
 *
 * Framework-free (WHATWG `Request` / `Response`), shared with the minimal template.
 */

import type { AgentDataset, DirectoryEndpoints, DirectoryInfo, ItemSummary } from './types';
import { searchSummaries, tokenize } from './search';
import { AGENT_CACHE_CONTROL, AGENT_CORS_HEADERS, AGENT_ERROR_CACHE_CONTROL, agentPreflight } from './http';

export const AGENT_SEARCH_DEFAULT_LIMIT = 10;
export const AGENT_SEARCH_MAX_LIMIT = 50;
/** Characters of `q` that are searched; the rest is ignored. */
export const AGENT_SEARCH_MAX_QUERY_LENGTH = 500;
export const AGENT_SEARCH_CONTENT_TYPE = 'text/markdown; charset=utf-8';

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
			`Results are returned in Markdown, best match first, with page links. Hosted results name their release. ` +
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

/**
 * Caller text echoed inside a quoted Markdown phrase (`"…"`): one line, with `\`, `[`, `]`, `<`, `>`
 * and `"` escaped, so it can neither form a link or an HTML tag nor close the quotes.
 */
export function quotedText(value: string): string {
	return oneLine(value).replace(/[\\[\]<>"]/g, '\\$&');
}

/** `/data/items/{slug}.json` for one item. */
export function itemJsonUrl(info: Pick<DirectoryInfo, 'endpoints'>, slug: string): string {
	return info.endpoints.item.replace('{slug}', encodeURIComponent(slug));
}

/** The Markdown mirror of an item page. */
export function itemMarkdownUrl(info: Pick<DirectoryInfo, 'url'>, slug: string): string {
	return `${info.url}/items/${encodeURIComponent(slug)}.md`;
}

function publicText(value: string): string {
	return oneLine(value).replace(/[\\<>[\]()*_`!#|]/g, '\\$&');
}

/** One search hit as a Markdown section (`## n. [Name](url)` and its facts). */
export function itemMarkdownSection(
	info: Pick<DirectoryInfo, 'url' | 'endpoints' | 'work_si_release'>,
	item: ItemSummary,
	rank: number
): string {
	if (info.work_si_release) {
		const heading = `## ${rank}. [${publicText(item.name)}](${item.url})`;
		return item.description ? `${heading}\n\n${publicText(item.description)}` : heading;
	}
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

/**
 * Best matches for `query` (every token must match), capped at `limit`. A query with no letter or
 * digit (`-`, `?`) has no token to rank by, so it matches nothing rather than every item unranked.
 */
export function runAgentSearch(dataset: Pick<AgentDataset, 'items'>, query: string, limit: number): AgentSearchResult {
	const hits = tokenize(query).length > 0 ? searchSummaries(dataset.items, query) : [];
	return { query, total: hits.length, items: hits.slice(0, limit) };
}

/** The Markdown answer of `/.well-known/search` (also the text part of an A2A search reply). */
export function renderAgentSearchMarkdown(info: DirectoryInfo, result: AgentSearchResult): string {
	const items = info.items_name.toLowerCase();
	const lines = [`# Search results for: "${quotedText(result.query)}"`, ''];
	const release = info.work_si_release;
	if (release) lines.push('work_si_release: ' + release, '');
	if (result.items.length === 0) {
		lines.push(
			`No ${items} in ${info.name} match every word of this query. Try fewer or broader words` +
				(release ? '.' : `, or browse the categories: ${info.endpoints.categories}.`),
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
	if (!release) {
		lines.push(`More: the JSON Read API, MCP server and A2A agent are described in ${info.endpoints.llms}.`, '');
	}
	return lines.join('\n');
}

function markdownResponse(body: string, status: number, method: string, extra: Record<string, string> = {}): Response {
	return new Response(method === 'HEAD' ? null : body, {
		status,
		headers: {
			'Content-Type': AGENT_SEARCH_CONTENT_TYPE,
			'Cache-Control': status === 200 ? AGENT_CACHE_CONTROL : AGENT_ERROR_CACHE_CONTROL,
			...AGENT_CORS_HEADERS,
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

function releaseHeaders(release: string | undefined, hosted: boolean): Record<string, string> {
	if (hosted && !release) throw new Error('Public release required');
	if (!release) return {};
	return {
		'Cache-Control': 'no-store',
		'X-Work-SI-Release': release,
		'Access-Control-Expose-Headers': 'X-Work-SI-Release'
	};
}

/**
 * Answer one `/.well-known/search` request.
 *
 * @param loadDataset - Resolves the directory data; called only for a GET / HEAD with a query.
 * @param hosted - Require a published dataset and suppress caching even before it loads.
 */
export async function handleAgentSearchRequest(
	request: Request,
	loadDataset: () => Promise<AgentDataset>,
	hosted = false
): Promise<Response> {
	const method = request.method.toUpperCase();
	const policy: Record<string, string> = hosted ? { 'Cache-Control': 'no-store' } : {};
	if (method === 'OPTIONS') {
		const preflight = agentPreflight();
		if (hosted) preflight.headers.set('Cache-Control', 'no-store');
		return preflight;
	}
	if (method !== 'GET' && method !== 'HEAD') {
		return markdownResponse('Method not allowed. Use GET /.well-known/search?q=<query>.\n', 405, method, {
			...policy,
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
			method,
			policy
		);
	}

	try {
		const dataset = await loadDataset();
		const headers = releaseHeaders(dataset.info.work_si_release, hosted);
		const result = runAgentSearch(
			dataset,
			query.slice(0, AGENT_SEARCH_MAX_QUERY_LENGTH),
			searchLimit(params.get('limit'))
		);
		return markdownResponse(renderAgentSearchMarkdown(dataset.info, result), 200, method, headers);
	} catch {
		// Log a fixed signal only. Loader errors can include internal URLs and file paths.
		console.error(
			hosted ? '[agent-search] Hosted publication unavailable' : '[agent-search] Local catalog unavailable'
		);
		return markdownResponse(
			'# Error\n\nThe directory data could not be read. Try again later.\n',
			hosted ? 503 : 500,
			method,
			{
				'Cache-Control': 'no-store'
			}
		);
	}
}
