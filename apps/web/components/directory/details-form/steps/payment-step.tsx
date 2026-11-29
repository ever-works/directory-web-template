'use client';

import { PricingSection } from '@/components/pricing/pricing-section';
import { PaymentFlow, PaymentPlan } from '@/lib/constants';

interface PaymentStepProps {
	onSelectPlan?: (planId: string) => void;
	selectedPlan?: string | null;
	onSelectFlow?: (flow: PaymentFlow) => void;
}

export function PaymentStep({ onSelectPlan, selectedPlan, onSelectFlow }: PaymentStepProps) {
	// Convert string to PaymentPlan enum if provided
	const initialPlan = selectedPlan as PaymentPlan | null;

	return (
		<PricingSection
			isReview={true}
			onSelectPlan={onSelectPlan}
			initialSelectedPlan={initialPlan}
			onSelectFlow={onSelectFlow}
		/>
	);
}
