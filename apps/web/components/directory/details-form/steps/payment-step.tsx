'use client';

import { PricingSection } from '@/components/pricing/pricing-section';
import { PaymentPlan } from '@/lib/constants';

interface PaymentStepProps {
	onSelectPlan?: (planId: string) => void;
	selectedPlan?: string | null;
	onBeforeSignIn?: (plan: PaymentPlan) => void;
	signInCallbackUrl?: string;
}

export function PaymentStep({ onSelectPlan, selectedPlan, onBeforeSignIn, signInCallbackUrl }: PaymentStepProps) {
	// Convert string to PaymentPlan enum if provided
	const initialPlan = selectedPlan as PaymentPlan | null;

	return (
		<PricingSection
			isReview={true}
			onSelectPlan={onSelectPlan}
			initialSelectedPlan={initialPlan}
			onBeforeSignIn={onBeforeSignIn}
			signInCallbackUrl={signInCallbackUrl}
		/>
	);
}
