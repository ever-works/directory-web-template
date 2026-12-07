import { handleAgentSearchRequest } from '@/lib/agent-access/agent-search';
import { loadAgentDataset } from '@/lib/agent-access/server';

/**
 * `GET /.well-known/search?q=<query>` — site search for agents, answered in
 * Markdown (the Search for Agents convention, advertised by the `agent:*`
 * meta tags of every page). docs/spec/069-agent-card-and-agent-search/spec.md.
 */
export const dynamic = 'force-dynamic';

export function GET(request: Request): Promise<Response> {
	return handleAgentSearchRequest(request, loadAgentDataset);
}

export function HEAD(request: Request): Promise<Response> {
	return handleAgentSearchRequest(request, loadAgentDataset);
}

export function OPTIONS(request: Request): Promise<Response> {
	return handleAgentSearchRequest(request, loadAgentDataset);
}
