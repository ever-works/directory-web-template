/**
 * Discovery documents of Agent Access Contract v1: the MCP server card
 * (`/.well-known/mcp.json`), the RFC 9727 API catalog
 * (`/.well-known/api-catalog`) and `/llms.txt` (https://llmstxt.org). The A2A
 * Agent Card is built in `a2a.ts`, the `agent:*` meta tags in `agent-search.ts`.
 */

import type { CategoryEntry, DirectoryInfo, ItemSummary } from './types';
import { MCP_PROTOCOL_VERSIONS, MCP_SERVER_NAME, MCP_SERVER_VERSION, MCP_TOOL_NAMES } from './mcp';
import { relationKey } from './dataset';
import { A2A_SKILL_IDS } from './a2a';

export const API_CATALOG_CONTENT_TYPE = 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"';

export interface McpServerCard {
	name: string;
	title: string;
	description: string;
	version: string;
	url: string;
	transport: 'streamable-http';
	protocolVersions: string[];
	authentication: 'none';
	tools: string[];
	documentation: string;
	openapi: string;
}

/** `/.well-known/mcp.json`; null when the deployment serves no `/mcp` (then the route answers 404). */
export function buildMcpServerCard(info: DirectoryInfo): McpServerCard | null {
	if (!info.endpoints.mcp) return null;
	return {
		name: MCP_SERVER_NAME,
		title: info.name,
		description: info.description,
		version: MCP_SERVER_VERSION,
		url: info.endpoints.mcp,
		transport: 'streamable-http',
		protocolVersions: [...MCP_PROTOCOL_VERSIONS],
		authentication: 'none',
		tools: [...MCP_TOOL_NAMES],
		documentation: info.endpoints.llms,
		openapi: info.endpoints.openapi
	};
}

/**
 * `/.well-known/api-catalog` (RFC 9727): one linkset entry anchored at the Read
 * API root; `service-meta` points at the MCP server card when there is one.
 */
export function buildApiCatalog(info: DirectoryInfo): { linkset: Array<Record<string, unknown>> } {
	return {
		linkset: [
			{
				anchor: `${info.url}/data/`,
				'service-desc': [{ href: info.endpoints.openapi, type: 'application/openapi+json' }],
				'service-doc': [{ href: info.endpoints.llms, type: 'text/plain' }],
				...(info.endpoints.mcp
					? { 'service-meta': [{ href: info.url + '/.well-known/mcp.json', type: 'application/json' }] }
					: {})
			}
		]
	};
}

/** Key used in the ready-to-paste MCP client configuration. */
export function mcpClientKey(info: DirectoryInfo): string {
	return relationKey(info.name).replace(/[^a-z0-9-]/g, '') || MCP_SERVER_NAME;
}

/**
 * Ready-to-paste `mcpServers` entry (a project `.mcp.json`, Cursor, Windsurf and
 * other clients that take a remote HTTP server in their configuration file).
 * VS Code's `.vscode/mcp.json` uses `servers` instead (llms.txt prints both);
 * Claude (desktop and web) adds the URL as a custom connector: its desktop
 * configuration file only launches local servers.
 */
export function mcpClientConfig(info: DirectoryInfo): string | null {
	if (!info.endpoints.mcp) return null;
	return JSON.stringify({ mcpServers: { [mcpClientKey(info)]: { type: 'http', url: info.endpoints.mcp } } }, null, 2);
}

export interface LlmsTxtInput {
	info: DirectoryInfo;
	categories: ReadonlyArray<CategoryEntry>;
	/** Whether category pages exist (`settings.categories_enabled`). */
	categoriesEnabled?: boolean;
	/** Cap on listed categories so a huge taxonomy does not bloat the index. */
	maxCategories?: number;
	/** Items listed with a link, grouped by their first category. None: no items section. */
	items?: ReadonlyArray<ItemSummary>;
	/** Cap on listed items; past it the section ends with a link to the full JSON list. */
	maxItems?: number;
}

const ITEM_DESCRIPTION_MAX = 160;

function oneLine(value: string): string {
	return value.replace(/\s+/g, ' ').trim();
}

/** One line, cut at a word boundary so the index stays scannable. */
function shortDescription(value: string): string {
	const line = oneLine(value);
	if (line.length <= ITEM_DESCRIPTION_MAX) return line;
	const cut = line.slice(0, ITEM_DESCRIPTION_MAX);
	let end = ITEM_DESCRIPTION_MAX;
	const lastSpace = cut.lastIndexOf(' ');
	if (lastSpace > ITEM_DESCRIPTION_MAX / 2) end = lastSpace;
	const trimmed = cut.slice(0, end).replace(/[\s,;:.]+$/, '');
	return `${trimmed}…`;
}

/**
 * Item names and descriptions come from submissions: backslashes and brackets are escaped so a
 * text cannot close the link label or form a link of its own.
 */
function markdownText(value: string): string {
	return value.replace(/[\\[\]]/g, (character) => `\\${character}`);
}

function itemLine(item: ItemSummary): string {
	const link = `- [${markdownText(oneLine(item.name))}](${item.url})`;
	if (!item.description) return link;
	return `${link}: ${markdownText(shortDescription(item.description))}`;
}

interface ItemGroup {
	/** Category name; null for the closing group of items with no listed category. */
	name: string | null;
	items: ItemSummary[];
}

/**
 * Items grouped under their first category, in the order of `categories`. An item whose first
 * category is not listed goes to a closing group, so every item appears exactly once.
 */
function groupItemsByCategory(items: ReadonlyArray<ItemSummary>, categories: ReadonlyArray<CategoryEntry>): ItemGroup[] {
	const byCategory = new Map<string, ItemSummary[]>();
	for (const category of categories) byCategory.set(category.id, []);
	const ungrouped: ItemSummary[] = [];
	for (const item of items) {
		const group = byCategory.get(item.category_ids[0] ?? '');
		if (group) {
			group.push(item);
		} else {
			ungrouped.push(item);
		}
	}
	const groups: ItemGroup[] = [];
	for (const category of categories) {
		const group = byCategory.get(category.id) ?? [];
		if (group.length > 0) groups.push({ name: category.name, items: group });
	}
	if (ungrouped.length > 0) groups.push({ name: null, items: ungrouped });
	return groups;
}

function itemsSection(
	info: DirectoryInfo,
	items: ReadonlyArray<ItemSummary>,
	categories: ReadonlyArray<CategoryEntry>,
	maxItems: number
): string[] {
	if (items.length === 0) return [];
	const listed = items.slice(0, maxItems);
	const itemsName = info.items_name.toLowerCase();
	const groups = groupItemsByCategory(listed, categories);
	// Headings follow the `## Categories` list: none when it lists no category (or category pages are off).
	const showHeadings = categories.length > 0;
	const lines: string[] = [`## ${info.items_name}`, ''];
	for (const group of groups) {
		if (showHeadings) {
			lines.push(`### ${group.name ?? `Other ${itemsName}`}`, '');
		}
		for (const item of group.items) lines.push(itemLine(item));
		lines.push('');
	}
	if (items.length > listed.length) {
		lines.push(`- All ${items.length} ${itemsName}: ${info.endpoints.items}`, '');
	}
	return lines;
}

/** `/llms.txt`: summary, how to query (Read API, MCP, OpenAPI), categories, items, Markdown mirrors, feeds. */
export function buildLlmsTxt({
	info,
	categories,
	categoriesEnabled = true,
	maxCategories = 200,
	items: itemSummaries = [],
	maxItems = 5000
}: LlmsTxtInput): string {
	const base = info.url;
	const items = info.items_name.toLowerCase();
	const lines: string[] = [`# ${info.name}`, '', `> ${oneLine(info.description)}`, ''];

	lines.push(
		`${info.name} lists ${info.counts.items} ${items}` +
			(info.counts.categories ? ` in ${info.counts.categories} categories` : '') +
			(info.counts.tags ? `, with ${info.counts.tags} tags` : '') +
			`. Everything below is public and read-only; no account or API key is needed.`,
		''
	);

	lines.push(
		'## How to query this directory',
		'',
		`- [Directory info](${base}/data/directory.json): name, description, counts, last update and every endpoint below, as JSON.`,
		`- [All ${items}](${info.endpoints.items}): every ${info.item_name.toLowerCase()} with its URL, website, categories, tags and logo (JSON).`,
		`- One ${info.item_name.toLowerCase()}: \`${info.endpoints.item}\` (JSON with the full Markdown description and related ${items}).`,
		`- [Categories](${info.endpoints.categories}) and [tags](${info.endpoints.tags}) with item counts (JSON).`,
		`- [OpenAPI 3.1 description](${info.endpoints.openapi}) of the Read API${info.endpoints.mcp ? ' and the MCP endpoint' : ''}.`
	);
	if (info.endpoints.search) {
		lines.push(
			`- [Agent search](${info.endpoints.search.replace('{query}', 'open+source')}): \`GET ${info.endpoints.search}\` ` +
				`answers the best-matching ${items} as Markdown (URL-encode the query; optional \`&limit=1-50\`).`
		);
	}
	if (info.endpoints.a2a && info.endpoints.agent_card) {
		lines.push(
			`- [A2A agent](${info.endpoints.agent_card}): Agent2Agent protocol, JSON-RPC at ${info.endpoints.a2a} ` +
				`(\`SendMessage\` with \`A2A-Version: 1.0\`, or 0.3 \`message/send\`; stateless, no tasks). Send a question ` +
				`as a text part; the reply is a Markdown text part plus the JSON result. Skills: ` +
				`${A2A_SKILL_IDS.map((id) => `\`${id}\``).join(', ')}.`
		);
	}
	if (info.endpoints.mcp) {
		const tools = MCP_TOOL_NAMES.map((name) => `\`${name}\``).join(', ');
		lines.push(
			`- [MCP server](${info.endpoints.mcp}): Model Context Protocol, Streamable HTTP transport (stateless, JSON responses). Tools: ${tools}. Server card: ${base}/.well-known/mcp.json.`,
			'',
			'### Connect an MCP client',
			'',
			'The `mcpServers` format (a project `.mcp.json`, Cursor `.cursor/mcp.json`, Windsurf and other clients that take a remote HTTP server in their configuration file):',
			'',
			'```json',
			mcpClientConfig(info) ?? '',
			'```',
			'',
			`- VS Code (\`.vscode/mcp.json\` uses \`servers\`, not \`mcpServers\`): \`${JSON.stringify({ servers: { [mcpClientKey(info)]: { type: 'http', url: info.endpoints.mcp } } })}\``,
			`- Claude Code: \`claude mcp add --transport http ${mcpClientKey(info)} ${info.endpoints.mcp}\``,
			`- Claude (desktop and web): Settings > Connectors > Add custom connector, URL \`${info.endpoints.mcp}\` (the desktop configuration file only launches local servers).`
		);
	}
	lines.push('');

	const listed = categoriesEnabled ? categories.filter((category) => category.count > 0).slice(0, maxCategories) : [];
	if (listed.length > 0) {
		lines.push('## Categories', '');
		for (const category of listed) {
			const description = category.description ? `: ${oneLine(category.description)}` : '';
			lines.push(`- [${category.name}](${category.url}) (${category.count})${description}`);
		}
		if (categories.length > listed.length && categoriesEnabled) {
			lines.push(`- All categories: ${info.endpoints.categories}`);
		}
		lines.push('');
	}

	// Items are grouped under the categories listed above only, so a category past the cap gets no heading.
	lines.push(...itemsSection(info, itemSummaries, listed, maxItems));

	lines.push(
		'## Canonical data',
		'',
		`- [Full long-form Markdown dump](${info.endpoints.llms_full}): every category, tag, ${info.item_name.toLowerCase()} and comparison as Markdown for one-shot ingestion.`,
		`- [Legacy items index](${base}/items.json): the earlier JSON shape, kept for existing integrations.`,
		`- [Sitemap](${info.endpoints.sitemap})`,
		'',
		'## Markdown mirrors',
		'',
		'Every public page also serves a clean Markdown twin at the same path with `.md` appended:',
		'',
		`- ${base}/items/<slug>.md`,
		`- ${base}/categories/<id>.md`,
		`- ${base}/tags/<id>.md`,
		`- ${base}/collections/<slug>.md`,
		`- ${base}/comparisons/<slug>.md`,
		`- ${base}/pages/<slug>.md`,
		`- ${base}/about.md, ${base}/help.md, ${base}/faq.md, ${base}/pricing.md, ${base}/privacy-policy.md, ${base}/terms-of-service.md, ${base}/cookies.md`,
		'',
		'Each HTML page advertises its mirror via `<link rel="alternate" type="text/markdown" href="…">`.',
		'',
		'## Feeds',
		'',
		`- [RSS 2.0](${base}/feed.xml)`,
		`- [JSON Feed 1.1](${base}/feed.json)`,
		`- [Atom](${base}/atom.xml)`,
		`- [RSS 2.0, earlier URL](${base}/rss.xml)`,
		''
	);

	if (info.submit_url) {
		lines.push('## Contribute', '', `- [Submit a ${info.item_name.toLowerCase()}](${info.submit_url})`, '');
	}

	lines.push(
		'## About',
		'',
		`This site was generated by the [Ever Works](https://ever.works) platform. Agents that want to build their own directory can use the zero-friction onboarding endpoint at \`https://api.ever.works/api/register-work\` — see https://docs.ever.works/agent-services/zero-friction-onboarding for details.`,
		''
	);

	return lines.join('\n');
}
