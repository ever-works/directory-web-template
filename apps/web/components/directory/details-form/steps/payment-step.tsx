'use client';

import { PricingSection } from '@/components/pricing/pricing-section';
import { PaymentFlow, PaymentPlan } from '@/lib/constants';
import { parsePaymentFlowParam } from '@/lib/payment/payment-flow-param';

interface PaymentStepProps {
	onSelectPlan?: (planId: string) => void;
	selectedPlan?: string | null;
	onSelectFlow?: (flow: PaymentFlow) => void;
	/** The flow the wizard form already holds, so a return to this step keeps it. */
	selectedFlow?: string;
}

export function PaymentStep({ onSelectPlan, selectedPlan, onSelectFlow, selectedFlow }: PaymentStepProps) {
	// Convert string to PaymentPlan enum if provided
	const initialPlan = selectedPlan as PaymentPlan | null;
	const initialFlow = parsePaymentFlowParam(selectedFlow ?? null);

	return (
		<PricingSection
			isReview={true}
			onSelectPlan={onSelectPlan}
			initialSelectedPlan={initialPlan}
			onSelectFlow={onSelectFlow}
			initialFlow={initialFlow}
		/>
	);
}
