import { PaymentFlow } from '../constants/payment';

/**
 * The `?flow=` value of the pricing page address, when it names a payment flow. A submission's
 * "Pay now" link opens `/pricing?plan=…&flow=pay_at_start`, so the plan card starts the checkout
 * instead of going back to `/submit` (spec 064).
 */
export function parsePaymentFlowParam(value: string | null): PaymentFlow | null {
	const flows: string[] = Object.values(PaymentFlow);
	if (value && flows.includes(value)) {
		return value as PaymentFlow;
	}
	return null;
}
