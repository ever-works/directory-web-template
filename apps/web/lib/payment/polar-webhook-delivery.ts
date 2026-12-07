import type { WebhookResult } from './types/payment-types';

/**
 * The part of `PolarProvider` one webhook delivery needs. `handleWebhook` runs the signature, timestamp
 * and webhook-id checks, and records the webhook-id as in flight; the other two settle that record.
 */
export interface PolarWebhookReceiver {
	handleWebhook(
		payload: unknown,
		signature: string,
		rawBody?: string,
		timestamp?: string,
		webhookId?: string
	): Promise<WebhookResult>;
	completeWebhookId(webhookId: string): void;
	releaseWebhookId(webhookId: string): void;
}

/** One signed delivery, as the route received it. */
export interface PolarWebhookDelivery {
	/** The parsed body. */
	payload: unknown;
	/** The body exactly as received: the signature covers these bytes. */
	rawBody: string;
	/** The full `webhook-signature` header, including its `v1,` prefix. */
	signature: string;
	timestamp?: string;
	webhookId?: string;
}

/**
 * Verifies one signed Polar delivery and runs its handler, so that its webhook-id is done only after
 * the handler succeeded (T-3032).
 *
 * - The provider refuses a delivery whose webhook-id is in flight (a parallel delivery) or done (a
 *   replay). A refused delivery never reaches `dispatch` and never settles the other delivery's record.
 * - When `dispatch` succeeds, the webhook-id is done and stays refused.
 * - When `dispatch` throws, the webhook-id is released and the error is rethrown, so the route answers
 *   an error and Polar's retry, which carries the same webhook-id, is processed instead of being refused
 *   as a replay for 11 minutes.
 *
 * The signature and timestamp checks are the provider's own and are unchanged. The record is in memory
 * and per process, so it is a burst deduplicator: the handlers stay the durable idempotency boundary.
 */
export async function processPolarWebhookDelivery(
	provider: PolarWebhookReceiver,
	delivery: PolarWebhookDelivery,
	dispatch: (result: WebhookResult) => Promise<void>
): Promise<WebhookResult> {
	const { webhookId } = delivery;
	const result = await provider.handleWebhook(
		delivery.payload,
		delivery.signature,
		delivery.rawBody,
		delivery.timestamp,
		webhookId
	);

	if (!result.received) {
		if (webhookId) provider.releaseWebhookId(webhookId);
		return result;
	}

	try {
		await dispatch(result);
	} catch (error) {
		if (webhookId) provider.releaseWebhookId(webhookId);
		throw error;
	}

	if (webhookId) provider.completeWebhookId(webhookId);
	return result;
}
