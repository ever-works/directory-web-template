import { handleAgentSearchRequest } from '@/lib/agent-access/agent-search';
import { loadAgentDataset } from '@/lib/agent-access/server';

/**
 * `GET /.well-known/search?q=<query>` — site search for agents, answered in
 * Markdown (the Search for Agents convention, advertised by the `agent:*`
 * meta tags of every page). docs/spec/069-agent-card-and-agent-search/spec.md.
 */
export const dynamic = 'force-dynamic';

function search(request: Request): Promise<Response> {
	const hosted = Boolean(process.env.WORK_SI_SERVICE_ORIGIN || process.env.WORK_SI_DIRECTORY_ORIGIN);
	return handleAgentSearchRequest(request, loadAgentDataset, hosted);
}

export {
	search as GET,
	search as HEAD,
	search as OPTIONS,
	search as POST,
	search as PUT,
	search as DELETE,
	search as PATCH
};
