import { loadAgentDataset } from '@/lib/agent-access/server';
import { buildAgentCard } from '@/lib/agent-access/a2a';
import { agentJson, agentNotFound, agentPreflight } from '@/lib/agent-access/http';

/**
 * `GET /.well-known/agent.json` — the A2A Agent Card at its earlier well-known path
 * (A2A before 0.3), same body as `/.well-known/agent-card.json`.
 * docs/spec/069-agent-card-and-agent-search/spec.md.
 */
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
	const dataset = await loadAgentDataset();
	const card = buildAgentCard(dataset.info);
	return card ? agentJson(card) : agentNotFound('This directory serves no A2A endpoint.');
}

export function OPTIONS(): Response {
	return agentPreflight();
}
