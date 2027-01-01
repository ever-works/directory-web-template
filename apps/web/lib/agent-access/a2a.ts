/**
 * Framework-free A2A (Agent2Agent, https://a2a-protocol.org) agent for an Ever
 * Works directory (Agent Access Contract v1), shared with the minimal template.
 *
 * - Agent Card at `/.well-known/agent-card.json` (and the earlier
 *   `/.well-known/agent.json`). One card serves both protocol lines: the v1.0
 *   fields (`supportedInterfaces`, one entry per protocol version, 1.0 first)
 *   and the v0.3 top-level `protocolVersion` / `url` / `preferredTransport`.
 * - JSON-RPC 2.0 binding at `/a2a`, stateless: every reply is a direct Message,
 *   never a Task. `SendMessage` (1.0) answers `{ message }` with 1.0 parts;
 *   `message/send` (0.3) answers the Message itself with `kind` discriminators.
 * - `A2A-Version` header (or `?A2A-Version=`): `1.0` and `0.3` are served; an
 *   empty or absent value means 0.3 (spec 3.6.2); another -> -32009. A version
 *   that is named must match the send method (`SendMessage` is 1.0,
 *   `message/send` 0.3), else -32601; with none named, the method decides, so a
 *   1.0 client that leaves the header out still gets the 1.0 shape.
 * - JSON-RPC 2.0 envelope: `"jsonrpc": "2.0"` is required; a request without an
 *   `id` member is a notification (202, no body), `"id": null` is a request.
 * - What the agent does: a text part is a search query (the same ranking as the
 *   MCP `search_items` tool); a data part may name a skill explicitly:
 *   `{ "slug" }` -> get_item, `{ "query", "category", "tag", "limit" }` ->
 *   search_items, `{ "category" | "tag" | "featured", "offset", "limit" }` ->
 *   list_items. The reply holds a Markdown text part and, unless the request's
 *   `acceptedOutputModes` rules JSON out, a JSON data part (the same result
 *   object the MCP tool returns: `ItemDetail` for get_item).
 * - Streaming, tasks and push notifications are not supported: the spec's
 *   UnsupportedOperation (-32004), TaskNotFound (-32001) and
 *   PushNotificationNotSupported (-32003) errors. A message that names a
 *   `taskId` refers to a task this agent cannot have: TaskNotFound.
 */

import type { AgentDataset, DirectoryInfo, ItemDetail } from './types';
import { filterSummaries, sortSummaries } from './search';
import {
	AGENT_SEARCH_MAX_QUERY_LENGTH,
	itemMarkdownSection,
	quotedText,
	renderAgentSearchMarkdown,
	runAgentSearch
} from './agent-search';

/** A2A protocol versions served, newest first (`Major.Minor`, as in the `A2A-Version` header). */
export const A2A_PROTOCOL_VERSIONS = ['1.0', '0.3'] as const;
export type A2aProtocolVersion = (typeof A2A_PROTOCOL_VERSIONS)[number];
/** The v0.3 card's top-level `protocolVersion`. */
export const A2A_V03_CARD_PROTOCOL_VERSION = '0.3.0';
export const A2A_AGENT_VERSION = '1.0.0';

/** Skill ids (part of the public contract; the same names as the MCP tools). */
export const A2A_SKILL_IDS = ['search_items', 'list_items', 'get_item'] as const;
export type A2aSkillId = (typeof A2A_SKILL_IDS)[number];

export const A2A_ERRORS = {
	PARSE_ERROR: -32700,
	INVALID_REQUEST: -32600,
	METHOD_NOT_FOUND: -32601,
	INVALID_PARAMS: -32602,
	INTERNAL_ERROR: -32603,
	TASK_NOT_FOUND: -32001,
	PUSH_NOTIFICATION_NOT_SUPPORTED: -32003,
	UNSUPPORTED_OPERATION: -32004,
	EXTENDED_CARD_NOT_CONFIGURED: -32007,
	VERSION_NOT_SUPPORTED: -32009
} as const;

export const A2A_CORS_HEADERS: Readonly<Record<string, string>> = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'POST, OPTIONS',
	'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, A2A-Version, A2A-Extensions',
	'Access-Control-Max-Age': '86400'
};

const A2A_HEADERS = { ...A2A_CORS_HEADERS, 'Cache-Control': 'no-store' };

/** Characters of an item's Markdown write-up quoted in a get_item text reply (the data part has it all). */
const MAX_ITEM_MARKDOWN = 6000;

// ---------------------------------------------------------------------------
// Agent Card
// ---------------------------------------------------------------------------

export interface A2aSkill {
	id: A2aSkillId;
	name: string;
	description: string;
	tags: string[];
	examples: string[];
	inputModes: string[];
	outputModes: string[];
}

export interface A2aAgentCard {
	name: string;
	description: string;
	version: string;
	/** v1.0: one interface per protocol version, the preferred (1.0) first. */
	supportedInterfaces: Array<{ url: string; protocolBinding: 'JSONRPC'; protocolVersion: A2aProtocolVersion }>;
	/** v0.3 fields, for clients of that protocol line. */
	protocolVersion: string;
	url: string;
	preferredTransport: 'JSONRPC';
	provider: { organization: string; url: string };
	documentationUrl: string;
	capabilities: { streaming: false; pushNotifications: false; extendedAgentCard: false };
	defaultInputModes: string[];
	defaultOutputModes: string[];
	skills: A2aSkill[];
}

const INPUT_MODES = ['text/plain', 'application/json'];
const OUTPUT_MODES = ['text/markdown', 'application/json'];

/** The Agent Card; null when the deployment serves no `/a2a` (then the route answers 404). */
export function buildAgentCard(info: DirectoryInfo): A2aAgentCard | null {
	if (!info.endpoints.a2a) return null;
	const items = info.items_name.toLowerCase();
	const item = info.item_name.toLowerCase();
	const url = info.endpoints.a2a;
	const hosted = Boolean(info.work_si_release);
	return {
		name: info.name,
		description:
			`${info.description} This agent searches and reads the directory (${info.counts.items} ${items}): ` +
			`send a question or keywords as text and get the best-matching ${items} back with their links. ` +
			`Read-only, no account needed.`,
		version: A2A_AGENT_VERSION,
		supportedInterfaces: A2A_PROTOCOL_VERSIONS.map((protocolVersion) => ({
			url,
			protocolBinding: 'JSONRPC' as const,
			protocolVersion
		})),
		protocolVersion: A2A_V03_CARD_PROTOCOL_VERSION,
		url,
		preferredTransport: 'JSONRPC',
		provider: { organization: info.name, url: info.url },
		documentationUrl: info.endpoints.llms,
		capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
		defaultInputModes: [...INPUT_MODES],
		defaultOutputModes: [...OUTPUT_MODES],
		skills: [
			{
				id: 'search_items',
				name: `Search ${items}`,
				description: hosted
					? 'Search published titles and descriptions by keyword.'
					: `Full-text search of ${items} by name, description, category and tag, best match first. ` +
						`Send the query as a text part, or a data part {"query", "category", "tag", "limit"}.`,
				tags: ['search', 'directory', items],
				examples: [`Find open source ${items}`, `Which ${items} are free?`],
				inputModes: [...INPUT_MODES],
				outputModes: [...OUTPUT_MODES]
			},
			{
				id: 'list_items',
				name: `List ${items}`,
				description: hosted
					? 'List published items with an optional offset and limit.'
					: `Browse ${items} of one category or tag, or the featured ones. ` +
						`Send a data part {"category" or "tag" or "featured": true, "offset", "limit"}.`,
				tags: hosted ? ['browse', items] : ['browse', 'category', 'tag'],
				examples: hosted
					? ['{"skill": "list_items", "limit": 25}']
					: ['{"category": "<category id or name>", "limit": 25}'],
				inputModes: ['application/json'],
				outputModes: [...OUTPUT_MODES]
			},
			{
				id: 'get_item',
				name: `Get ${item} details`,
				description: hosted
					? 'Read the published title, description and page link for one slug.'
					: `Full details of one ${item}: description, website, categories, tags, Markdown write-up and ` +
						`related ${items}. Send a data part {"slug": "<slug from a search result>"}.`,
				tags: ['details', item],
				examples: ['{"slug": "<slug>"}'],
				inputModes: ['application/json'],
				outputModes: [...OUTPUT_MODES]
			}
		]
	};
}

// ---------------------------------------------------------------------------
// JSON-RPC plumbing
// ---------------------------------------------------------------------------

type JsonRpcId = string | number | null;

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			'Content-Type': 'application/json',
			...A2A_HEADERS,
			...extraHeaders
		}
	});
}

function rpcResult(id: JsonRpcId, result: unknown): Response {
	return jsonResponse({ jsonrpc: '2.0', id, result });
}

function rpcError(id: JsonRpcId, code: number, message: string, status = 200): Response {
	return jsonResponse({ jsonrpc: '2.0', id, error: { code, message } }, status);
}

function asObject(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/** The `A2A-Version` a request names (header, else the query parameter), trimmed; '' when it names none. */
function namedA2aVersion(request: Request): string {
	let raw = request.headers.get('a2a-version');
	if (raw === null) {
		try {
			raw = new URL(request.url).searchParams.get('A2A-Version');
		} catch {
			raw = null;
		}
	}
	return (raw ?? '').trim();
}

/**
 * The protocol version a request asks for (`A2A-Version` header, else the
 * `A2A-Version` query parameter): `Major.Minor`, a patch is tolerated. Empty
 * or absent means 0.3. Null when the version is not served.
 */
export function requestedA2aVersion(request: Request): A2aProtocolVersion | null {
	return parseA2aVersion(namedA2aVersion(request));
}

function parseA2aVersion(value: string): A2aProtocolVersion | null {
	if (!value) return '0.3';
	const match = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(value);
	if (!match) return null;
	const majorMinor = `${Number(match[1])}.${Number(match[2])}`;
	return (A2A_PROTOCOL_VERSIONS as ReadonlyArray<string>).includes(majorMinor)
		? (majorMinor as A2aProtocolVersion)
		: null;
}

// ---------------------------------------------------------------------------
// Request message -> skill call
// ---------------------------------------------------------------------------

/** Text and structured data of an incoming message (v1.0 or v0.3 parts). */
export interface IncomingMessage {
	text: string;
	data: Record<string, unknown> | null;
	contextId: string | null;
}

export function readIncomingMessage(message: Record<string, unknown>): IncomingMessage {
	const texts: string[] = [];
	let data: Record<string, unknown> | null = null;
	const parts = Array.isArray(message.parts) ? message.parts : [];
	for (const raw of parts) {
		const part = asObject(raw);
		if (typeof part.text === 'string') texts.push(part.text);
		else if (data === null && part.data !== null && typeof part.data === 'object' && !Array.isArray(part.data)) {
			data = part.data as Record<string, unknown>;
		}
	}
	return {
		text: texts.join(' ').replace(/\s+/g, ' ').trim(),
		data,
		contextId: typeof message.contextId === 'string' && message.contextId ? message.contextId : null
	};
}

function stringField(input: Record<string, unknown>, key: string): string | undefined {
	const value = input[key];
	return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function integerField(input: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
	const value = input[key];
	const number = typeof value === 'string' && value.trim() ? Number(value) : value;
	if (typeof number !== 'number' || !Number.isFinite(number)) return fallback;
	return Math.min(max, Math.max(min, Math.floor(number)));
}

/** What the agent answers: Markdown for people and models, plus the structured result. */
export interface A2aReply {
	skill: A2aSkillId | null;
	markdown: string;
	/** The data part: the MCP tool's result object (`ItemDetail` for get_item). */
	data: object;
}

function itemMarkdown(info: DirectoryInfo, item: ItemDetail): string {
	const lines = [itemMarkdownSection(info, item, 1).replace(/^## 1\. /, '# '), ''];
	if (info.work_si_release) return lines.join('\n');
	if (item.related.length > 0) lines.push(`Related: ${item.related.join(', ')}`, '');
	if (item.markdown) {
		const body = item.markdown.trim();
		lines.push(
			body.length > MAX_ITEM_MARKDOWN
				? `${body.slice(0, MAX_ITEM_MARKDOWN)}\n\n… (full write-up: ${item.markdown_url})`
				: body,
			''
		);
	}
	return lines.join('\n');
}

function helpReply(info: DirectoryInfo): A2aReply {
	const items = info.items_name.toLowerCase();
	if (info.work_si_release) {
		const { name, url, counts } = info;
		return {
			skill: null,
			markdown: `# ${name}\n\nSend keywords to search ${counts.items} ${items} or send a data part with a slug from the results to read an item. For example, use \`{"slug": "example-slug"}\`.\n`,
			data: { directory: { name, url, counts } }
		};
	}
	return {
		skill: null,
		markdown:
			`# ${info.name}\n\n${info.description}\n\n` +
			`Send a question or keywords as text to search the ${info.counts.items} ${items}, ` +
			`a data part {"slug": "<slug>"} for one ${info.item_name.toLowerCase()}'s details, or ` +
			`{"category": "<id or name>"} to browse a category. Categories: ${info.endpoints.categories}.\n`,
		data: { directory: info }
	};
}

// Apply the publication identity before either protocol version selects the requested output parts.
export async function answerMessage(incoming: IncomingMessage, dataset: AgentDataset): Promise<A2aReply> {
	const release = dataset.info.work_si_release;
	const reply = await runSkill(incoming, dataset);
	if (!release) return reply;
	// Agent search already renders this line, including on an empty result.
	const markdown =
		reply.skill === 'search_items'
			? reply.markdown
			: `${reply.markdown.trimEnd()}\n\nwork_si_release: ${release}\n`;
	return { ...reply, markdown, data: { ...reply.data, work_si_release: release } };
}

/** Run the skill a message asks for. */
async function runSkill(incoming: IncomingMessage, dataset: AgentDataset): Promise<A2aReply> {
	const info = dataset.info;
	const data = incoming.data ?? {};
	const explicit = stringField(data, 'skill');

	const slug = stringField(data, 'slug');
	if (explicit === 'get_item' || (!explicit && slug)) {
		if (!slug) return { ...helpReply(info), skill: 'get_item' };
		const item = await dataset.getItem(slug);
		if (!item) {
			return {
				skill: 'get_item',
				markdown: `No ${info.item_name.toLowerCase()} with slug "${quotedText(slug)}". Search first to find valid slugs.\n`,
				data: { error: 'not_found', slug }
			};
		}
		// The MCP get_item result itself; its JSON URL is in the Markdown part (`- Details: …`).
		return { skill: 'get_item', markdown: itemMarkdown(info, item), data: item };
	}

	const query = stringField(data, 'query') ?? (incoming.text || undefined);
	const category = stringField(data, 'category');
	const tag = stringField(data, 'tag');

	if (explicit === 'list_items' || (!explicit && !query && (category || tag || data.featured === true))) {
		const offset = integerField(data, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
		const limit = integerField(data, 'limit', 25, 1, 100);
		const filtered = filterSummaries(dataset.items, { category, tag, featured: data.featured === true });
		const sorted = sortSummaries(filtered, 'featured');
		const page = sorted.slice(offset, offset + limit);
		const what = [
			category && `category "${quotedText(category)}"`,
			tag && `tag "${quotedText(tag)}"`,
			data.featured === true && 'featured'
		]
			.filter(Boolean)
			.join(', ');
		const lines = [`# ${info.items_name}${what ? ` (${what})` : ''}`, ''];
		lines.push(
			page.length > 0
				? `${offset + 1}-${offset + page.length} of ${sorted.length}, featured first.`
				: `No ${info.items_name.toLowerCase()} here.`,
			''
		);
		page.forEach((item, index) => lines.push(itemMarkdownSection(info, item, offset + index + 1), ''));
		return {
			skill: 'list_items',
			markdown: lines.join('\n'),
			data: { total: sorted.length, offset, limit, items: page }
		};
	}

	if (!query) return helpReply(info);
	const limit = integerField(data, 'limit', 10, 1, 50);
	// The ranking and the no-token rule of `/.well-known/search`, over the filtered items.
	const result = runAgentSearch(
		{ items: filterSummaries(dataset.items, { category, tag }) },
		query.slice(0, AGENT_SEARCH_MAX_QUERY_LENGTH),
		limit
	);
	return { skill: 'search_items', markdown: renderAgentSearchMarkdown(info, result), data: result };
}

// ---------------------------------------------------------------------------
// Reply message shapes
// ---------------------------------------------------------------------------

function wantsData(configuration: Record<string, unknown>): boolean {
	const accepted = configuration.acceptedOutputModes;
	if (!Array.isArray(accepted) || accepted.length === 0) return true;
	return accepted.some((mode) => mode === 'application/json' || mode === '*/*' || mode === 'application/*');
}

function newMessageId(): string {
	return globalThis.crypto?.randomUUID?.() ?? `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** v1.0 Message (`role: ROLE_AGENT`, parts without a `kind`). */
export function messageV1(reply: A2aReply, contextId: string | null, includeData: boolean): Record<string, unknown> {
	const parts: Array<Record<string, unknown>> = [{ text: reply.markdown, mediaType: 'text/markdown' }];
	if (includeData) parts.push({ data: reply.data, mediaType: 'application/json' });
	return {
		messageId: newMessageId(),
		...(contextId ? { contextId } : {}),
		role: 'ROLE_AGENT',
		parts,
		...(reply.skill ? { metadata: { skill: reply.skill } } : {})
	};
}

/** v0.3 Message (`kind: "message"`, `role: "agent"`, `kind`-tagged parts). */
export function messageV03(reply: A2aReply, contextId: string | null, includeData: boolean): Record<string, unknown> {
	const parts: Array<Record<string, unknown>> = [{ kind: 'text', text: reply.markdown }];
	if (includeData) parts.push({ kind: 'data', data: reply.data });
	return {
		kind: 'message',
		messageId: newMessageId(),
		...(contextId ? { contextId } : {}),
		role: 'agent',
		parts,
		...(reply.skill ? { metadata: { skill: reply.skill } } : {})
	};
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const SEND_V1 = 'SendMessage';
const SEND_V03 = 'message/send';
const STREAMING_METHODS = new Set(['SendStreamingMessage', 'message/stream']);
const TASK_METHODS = new Set([
	'GetTask',
	'CancelTask',
	'SubscribeToTask',
	'tasks/get',
	'tasks/cancel',
	'tasks/resubscribe'
]);
const PUSH_METHODS = new Set([
	'CreateTaskPushNotificationConfig',
	'GetTaskPushNotificationConfig',
	'ListTaskPushNotificationConfigs',
	'DeleteTaskPushNotificationConfig',
	'tasks/pushNotificationConfig/set',
	'tasks/pushNotificationConfig/get',
	'tasks/pushNotificationConfig/list',
	'tasks/pushNotificationConfig/delete'
]);
const EXTENDED_CARD_METHODS = new Set(['GetExtendedAgentCard', 'agent/getAuthenticatedExtendedCard']);

/**
 * Answer one A2A JSON-RPC request.
 *
 * @param loadDataset - Resolves the directory data; called only for a message to answer.
 */
export async function handleA2aRequest(request: Request, loadDataset: () => Promise<AgentDataset>): Promise<Response> {
	if (request.method === 'OPTIONS') {
		return new Response(null, { status: 204, headers: A2A_HEADERS });
	}
	if (request.method !== 'POST') {
		return jsonResponse(
			{
				jsonrpc: '2.0',
				id: null,
				error: {
					code: -32000,
					message:
						'Method not allowed. POST A2A JSON-RPC requests here; the Agent Card is at /.well-known/agent-card.json.'
				}
			},
			405,
			{ Allow: 'POST, OPTIONS' }
		);
	}

	let message: unknown;
	try {
		message = await request.json();
	} catch {
		return rpcError(null, A2A_ERRORS.PARSE_ERROR, 'Parse error: body must be a JSON-RPC 2.0 request', 400);
	}
	if (Array.isArray(message)) {
		return rpcError(null, A2A_ERRORS.INVALID_REQUEST, 'Batch requests are not supported', 400);
	}
	const rpc = asObject(message);
	// JSON-RPC 2.0: "jsonrpc" MUST be exactly "2.0".
	if (message === null || typeof message !== 'object' || rpc.jsonrpc !== '2.0') {
		return rpcError(
			null,
			A2A_ERRORS.INVALID_REQUEST,
			'Invalid request: a JSON-RPC 2.0 object with "jsonrpc": "2.0" is expected',
			400
		);
	}
	if ('id' in rpc && rpc.id !== null && typeof rpc.id !== 'string' && typeof rpc.id !== 'number') {
		return rpcError(
			null,
			A2A_ERRORS.INVALID_REQUEST,
			'Invalid request: "id" must be a string, a number or null',
			400
		);
	}
	// A request is a message with an "id" member, null included; only its absence makes a notification.
	const isRequest = 'id' in rpc;
	const id: JsonRpcId = isRequest ? (rpc.id as JsonRpcId) : null;
	if (typeof rpc.method !== 'string') {
		return rpcError(id, A2A_ERRORS.INVALID_REQUEST, 'Invalid request: missing method', 400);
	}
	// A notification gets no JSON-RPC response.
	if (!isRequest) return new Response(null, { status: 202, headers: A2A_HEADERS });

	const namedVersion = namedA2aVersion(request);
	const version = parseA2aVersion(namedVersion);
	if (version === null) {
		return rpcError(
			id,
			A2A_ERRORS.VERSION_NOT_SUPPORTED,
			`Unsupported A2A-Version. Supported: ${A2A_PROTOCOL_VERSIONS.join(', ')}`
		);
	}

	const method = rpc.method;
	if (STREAMING_METHODS.has(method)) {
		return rpcError(
			id,
			A2A_ERRORS.UNSUPPORTED_OPERATION,
			'Streaming is not supported; use SendMessage (message/send)'
		);
	}
	if (TASK_METHODS.has(method)) {
		return rpcError(id, A2A_ERRORS.TASK_NOT_FOUND, 'Task not found: this agent answers with messages, never tasks');
	}
	if (method === 'ListTasks') {
		return rpcError(id, A2A_ERRORS.UNSUPPORTED_OPERATION, 'This agent keeps no tasks');
	}
	if (PUSH_METHODS.has(method)) {
		return rpcError(id, A2A_ERRORS.PUSH_NOTIFICATION_NOT_SUPPORTED, 'Push notifications are not supported');
	}
	if (EXTENDED_CARD_METHODS.has(method)) {
		return rpcError(id, A2A_ERRORS.EXTENDED_CARD_NOT_CONFIGURED, 'This agent has no extended Agent Card');
	}
	if (method !== SEND_V1 && method !== SEND_V03) {
		return rpcError(id, A2A_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`);
	}
	// Each protocol line has one send method, and the reply shape follows it. A version the request
	// names must be that method's line (1.0 has no message/send, 0.3 no SendMessage); with none named,
	// the method decides.
	const methodVersion: A2aProtocolVersion = method === SEND_V1 ? '1.0' : '0.3';
	if (namedVersion && version !== methodVersion) {
		return rpcError(
			id,
			A2A_ERRORS.METHOD_NOT_FOUND,
			`Method not found in A2A ${version}: ${method}. Use ${version === '1.0' ? SEND_V1 : SEND_V03}.`
		);
	}

	const params = asObject(rpc.params);
	const requestMessage = params.message;
	if (requestMessage === null || typeof requestMessage !== 'object' || Array.isArray(requestMessage)) {
		return rpcError(id, A2A_ERRORS.INVALID_PARAMS, 'Invalid params: "message" is required');
	}
	// This agent keeps no tasks, so a message that continues one names a task that does not exist.
	const taskId = (requestMessage as Record<string, unknown>).taskId;
	if (taskId !== undefined && taskId !== null && typeof taskId !== 'string') {
		return rpcError(id, A2A_ERRORS.INVALID_PARAMS, 'Invalid params: "message.taskId" must be a string');
	}
	if (typeof taskId === 'string' && taskId.trim()) {
		return rpcError(
			id,
			A2A_ERRORS.TASK_NOT_FOUND,
			'Task not found: this agent keeps no tasks; send the message without a taskId'
		);
	}
	const incoming = readIncomingMessage(requestMessage as Record<string, unknown>);
	const includeData = wantsData(asObject(params.configuration));

	try {
		const dataset = await loadDataset();
		const reply = await answerMessage(incoming, dataset);
		// The reply shape follows the method's protocol line.
		return method === SEND_V1
			? rpcResult(id, { message: messageV1(reply, incoming.contextId, includeData) })
			: rpcResult(id, messageV03(reply, incoming.contextId, includeData));
	} catch {
		// Log a fixed signal only. Loader errors can include internal URLs and file paths.
		console.error('[a2a] Directory data unavailable');
		return rpcError(id, A2A_ERRORS.INTERNAL_ERROR, 'Internal error while reading the directory data');
	}
}
