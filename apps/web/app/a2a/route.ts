import { handleA2aRequest } from '@/lib/agent-access/a2a';
import { loadAgentDataset } from '@/lib/agent-access/server';

/**
 * `/a2a` — stateless A2A agent (JSON-RPC 2.0 binding, protocol 1.0 and 0.3)
 * over the directory content: `SendMessage` / `message/send` answer a direct
 * Message (search, browse, item details). No auth, no database, no tasks.
 * The Agent Card is `/.well-known/agent-card.json`. See
 * docs/spec/069-agent-card-and-agent-search/spec.md and lib/agent-access/a2a.ts.
 *
 * `proxy.ts` excludes `/a2a` from its matcher, so the i18n middleware never
 * rewrites it to `/<locale>/a2a`.
 */
export const dynamic = 'force-dynamic';

export function POST(request: Request): Promise<Response> {
	return handleA2aRequest(request, loadAgentDataset);
}

export function GET(request: Request): Promise<Response> {
	return handleA2aRequest(request, loadAgentDataset);
}

export function OPTIONS(request: Request): Promise<Response> {
	return handleA2aRequest(request, loadAgentDataset);
}
