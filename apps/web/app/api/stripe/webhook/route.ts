import { NextRequest, NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { getOrCreateStripeProvider } from '@/lib/auth';
import { dispatchWebhookEvent } from '@/lib/payment/webhook-dispatch';
import { stripeWebhookResponse } from '@/lib/payment/stripe-webhook-response';

/**
 * Direct Stripe webhook: Stripe signs the event, the provider verifies it, and the shared
 * dispatcher (`lib/payment/webhook-dispatch.ts`) fulfils it, as for the relay route.
 *
 * A failed fulfilment answers 502 so Stripe redelivers the event (T-3031); see
 * `lib/payment/stripe-webhook-response.ts`.
 */
export async function POST(request: NextRequest) {
	try {
		const body = await request.text();
		const headersList = await headers();
		const signature = headersList.get('stripe-signature');

		if (!signature) {
			return NextResponse.json({ error: 'No signature provided' }, { status: 400 });
		}

		// Get or create Stripe provider (singleton)
		const stripeProvider = getOrCreateStripeProvider();
		const webhookResult = await stripeProvider.handleWebhook(body, signature);

		if (!webhookResult.received) {
			return NextResponse.json({ error: 'Webhook not processed' }, { status: 400 });
		}
		const fulfilled = await dispatchWebhookEvent(webhookResult);

		const answer = stripeWebhookResponse(fulfilled);
		return NextResponse.json(answer.body, { status: answer.status });
	} catch (error) {
		console.error('Webhook error:', error);
		return NextResponse.json({ error: 'Webhook processing failed' }, { status: 400 });
	}
}
